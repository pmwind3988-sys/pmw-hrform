/**
 * approvalDirectory.ts — reads the `Approval Directory` list over Graph.
 *
 * The client-side equivalent is `src/utils/approvalDirectory.ts`, which goes
 * over SharePoint REST. Only the transport differs; both feed the same
 * `lookupPerson` / `lookupRoleHolder` ports on the shared resolver, and the
 * column names come from the mirrored schema module so the two cannot disagree.
 *
 * Every lookup answers `null` rather than throwing when a person or role is
 * missing. That is deliberate: a directory gap parks one submission for an
 * admin to resolve, and must never be the reason a submission is lost.
 *
 * `strict: true` turns that off for callers that would act on "nobody is
 * listed" by taking someone off a step (the pre-send routing check): there a
 * read that failed must look like a failure, never like an empty directory.
 */
import { queryListItems, graphFieldEquals, getListColumns } from "./graphClient.js";
import {
  APPROVAL_DIRECTORY_LIST,
  directoryEmailKey,
  directoryIsUsable,
  mapDirectoryColumns,
  toApprovalDirectoryRow,
  type ApprovalDirectoryRow,
  type DirectoryColumnMap,
} from "./approvalDirectorySchema.js";
import { logWarn } from "./logger.js";
import { parseValidEmailList } from "./layerRecipients.js";
import {
  findSubjectRow,
  optionsFromSubmittedData,
  subjectFieldMapping,
} from "./directoryHarvest.js";

/**
 * One request per distinct address, cached for the life of the invocation.
 * Walking a chain re-reads the same rows (a hop's target becomes the next hop's
 * subject), and a submission with several chain layers walks overlapping paths.
 */
/**
 * Whether a row is an answer routing may act on.
 *
 * An unconfirmed row is a guess a form made and nobody has checked — a
 * question put to an admin, not an answer. Treating it as one would route
 * somebody's appraisal to an address that was invented from their name.
 * Skipping it makes the layer park instead, which is the whole point of
 * marking it unconfirmed in the first place.
 *
 * A directory without the `Confirmed` column reads every row as confirmed, so
 * a hand-kept list routes exactly as it always has.
 */
function isRoutableRow(row: ApprovalDirectoryRow): boolean {
  return row.isActive && row.confirmed;
}

/** Most rows read when looking for the employee on a form; a directory is a few hundred. */
const SUBJECT_SCAN_LIMIT = 999;

export function createApprovalDirectoryReader(
  token: string,
  /** The form's `LayerConfig`, so the employee's questions can be told apart. */
  options: {
    layerConfig?: unknown;
    /**
     * Throw on a failed read (columns, person, role, scan) and on a directory
     * too incomplete to answer, instead of answering null / []. A failure is
     * not remembered, so the next call reads again.
     */
    strict?: boolean;
  } = {},
) {
  const strict = options.strict === true;
  const people = new Map<string, ApprovalDirectoryRow | null>();
  /** Rows `lookupPerson` read and left out because the person is switched off. */
  const switchedOff = new Map<string, ApprovalDirectoryRow>();
  let routableRows: Promise<ApprovalDirectoryRow[]> | null = null;
  let columnsPromise: Promise<DirectoryColumnMap | null> | null = null;

  /**
   * The list's real columns. Resolved once rather than assumed: a SharePoint
   * column's internal name rarely equals what somebody typed, and filtering on
   * a name that does not exist fails the request — one mismatched column would
   * otherwise make a correct directory look completely empty.
   *
   * null when the list is absent or too incomplete to answer anything, which is
   * the normal state before the directory is set up.
   */
  function columns(): Promise<DirectoryColumnMap | null> {
    columnsPromise ??= getListColumns(token, APPROVAL_DIRECTORY_LIST)
      .then((available) => mapDirectoryColumns(available.map((column) => ({
        key: column.name,
        aliases: [column.name, column.displayName].filter(Boolean),
      }))))
      .then((map) => {
        if (directoryIsUsable(map)) return map;
        if (strict) throw new Error("The Approval Directory is missing the columns routing needs.");
        return null;
      })
      .catch((error) => {
        logWarn("api:approval-directory", "Could not read directory columns", {
          errorMessage: error instanceof Error ? error.message : String(error),
        });
        if (strict) {
          columnsPromise = null;
          throw error;
        }
        return null;
      });
    return columnsPromise;
  }

  async function lookupPerson(email: string): Promise<ApprovalDirectoryRow | null> {
    const key = directoryEmailKey(email);
    if (!key) return null;

    const cached = people.get(key);
    if (cached !== undefined) return cached;

    const map = await columns();
    let row: ApprovalDirectoryRow | null = null;
    if (map?.personEmail) {
      try {
        const matches = await queryListItems(token, APPROVAL_DIRECTORY_LIST, {
          filter: graphFieldEquals(map.personEmail, key),
          top: 2,
          preferNonIndexed: true,
        });
        const rows = matches.map((match) => toApprovalDirectoryRow(match.fields, map));
        const off = rows.find((candidate) => !candidate.isActive);
        if (off) switchedOff.set(key, off);
        row = rows.find(isRoutableRow) ?? null;
      } catch (error) {
        // Treat a failure as "nobody is listed" so chain layers park with a
        // useful message instead of failing the submission outright.
        logWarn("api:approval-directory", "Person lookup failed", {
          errorMessage: error instanceof Error ? error.message : String(error),
        });
        if (strict) throw error;
      }
    }

    people.set(key, row);
    return row;
  }

  /**
   * Somebody switched off, so routing can pass them by and use whoever is above
   * them. An unconfirmed row's approver is a guess, so it is not handed on.
   */
  async function lookupSwitchedOff(email: string): Promise<ApprovalDirectoryRow | null> {
    if (await lookupPerson(email)) return null;
    const row = switchedOff.get(directoryEmailKey(email));
    if (!row) return null;
    return row.confirmed ? row : { ...row, approverEmail: "" };
  }

  async function lookupRoleHolder(
    department: string,
    role: string,
  ): Promise<{ email: string; name: string } | null> {
    const wantedDepartment = department.trim();
    const wantedRole = role.trim();
    if (!wantedDepartment || !wantedRole) return null;

    const map = await columns();
    // Role lookup needs the two columns describing the post, which are optional
    // for chain routing and so may genuinely be absent.
    if (!map?.department || !map.position) return null;

    try {
      const matches = await queryListItems(token, APPROVAL_DIRECTORY_LIST, {
        filter: [
          graphFieldEquals(map.department, wantedDepartment),
          graphFieldEquals(map.position, wantedRole),
        ].join(" and "),
        top: 2,
        preferNonIndexed: true,
      });
      const holder = matches
        .map((match) => toApprovalDirectoryRow(match.fields, map))
        .find((candidate) => isRoutableRow(candidate) && candidate.personEmail);
      return holder ? { email: holder.personEmail, name: holder.personName } : null;
    } catch (error) {
      logWarn("api:approval-directory", "Role holder lookup failed", {
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      if (strict) throw error;
      return null;
    }
  }

  /** Every row routing may act on, read once per invocation. */
  function allRoutableRows(): Promise<ApprovalDirectoryRow[]> {
    routableRows ??= columns().then(async (map) => {
      if (!map) return [];
      try {
        const items = await queryListItems(token, APPROVAL_DIRECTORY_LIST, { top: SUBJECT_SCAN_LIMIT });
        return items.map((item) => toApprovalDirectoryRow(item.fields, map)).filter(isRoutableRow);
      } catch (error) {
        logWarn("api:approval-directory", "Directory scan failed", {
          errorMessage: error instanceof Error ? error.message : String(error),
        });
        if (strict) throw error;
        return [];
      }
    }).catch((error: unknown) => {
      // Only reached in strict mode: forget the failure so a later call reads again.
      routableRows = null;
      throw error;
    });
    return routableRows;
  }

  /**
   * The employee a submission is about, found from its answers. Answers null
   * rather than throwing, like every lookup here (unless strict). `layerConfig`
   * overrides the reader's own, for a reader shared across forms.
   */
  async function lookupSubject(
    data: Record<string, unknown>,
    layerConfig: unknown = options.layerConfig,
  ): Promise<ApprovalDirectoryRow | null> {
    const mapping = subjectFieldMapping(layerConfig, optionsFromSubmittedData(data));
    return findSubjectRow(await allRoutableRows(), data, mapping) ?? null;
  }

  const toPerson = (row: ApprovalDirectoryRow) => ({
    email: row.personEmail,
    name: row.personName,
    department: row.department,
    position: row.position,
    approverEmail: row.approverEmail,
    delegateEmails: parseValidEmailList(row.delegateEmails ?? ""),
  });

  return {
    lookupPerson: async (email: string) => {
      const row = await lookupPerson(email);
      return row ? toPerson(row) : null;
    },
    lookupSwitchedOff: async (email: string) => {
      const row = await lookupSwitchedOff(email);
      return row ? toPerson(row) : null;
    },
    lookupSubject: async (data: Record<string, unknown>, layerConfig?: unknown) => {
      const row = await lookupSubject(data, layerConfig ?? options.layerConfig);
      return row ? toPerson(row) : null;
    },
    lookupRoleHolder,
    /** Every active, confirmed row (`[]` when the directory is not set up, unless strict). */
    routableRows: allRoutableRows,
  };
}
