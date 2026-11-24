import { validateApiKey, setCorsHeaders } from "./_utils/auth.js";
import { getGraphToken, queryMasterFormBySlug, queryWebFormVersion, getListColumnChoices, getListColumnValues, getListScopedRows } from "./_utils/graphClient.js";
import { companyChoices, departmentScopedRows, isManagedCompanyElement, isOrgDepartmentElement, resolveScopedChoices, type OrgChoice } from "./_utils/orgDirectory.js";
import { loadCompaniesGraph, loadDepartmentsGraph } from "./_utils/orgDirectoryGraph.js";
import { forEachSurveyElement } from "./_utils/surveyWalk.js";
import { redactLayerConfigForPublic } from "./_utils/publicLayerConfig.js";
import { logError } from "./_utils/logger.js";
import { loadInstanceByToken, publicInstanceView } from "./_utils/formInstance.js";
import { isSuperuserOnlyForm } from "./_utils/superuserOnlyForms.js";
import { isFormBuilderSuperuser } from "./_utils/hrFormsOwner.js";
import { verifyTestTicket } from "./_utils/testRun.js";

// Minimal Vercel request/response types
interface ApiRequest {
  query: Record<string, string | string[]>;
  method: string;
  headers: Record<string, string | string[] | undefined>;
}

interface ApiResponse {
  status(code: number): ApiResponse;
  json(data: Record<string, unknown>): void;
  setHeader(name: string, value: string): void;
  end(): void;
}

const DEFAULT_PUBLISH_KEY = "production";

function slugify(value: string): string {
  return value
    .toLowerCase()
    .trim()
    .replace(/[^a-zA-Z0-9_\s-]/g, "")
    .replace(/[\s]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

function normalizePublishKey(value?: string): string {
  return slugify(value || DEFAULT_PUBLISH_KEY) || DEFAULT_PUBLISH_KEY;
}

function readBearerToken(header: string | string[] | undefined): string {
  const value = Array.isArray(header) ? header[0] : header;
  const match = /^Bearer\s+(.+)$/i.exec(String(value || "").trim());
  return match ? match[1].trim() : "";
}

function isExpired(value: unknown): boolean {
  return typeof value === "string" && value.trim() !== "" && Date.parse(value) <= Date.now();
}

/**
 * Walk survey JSON elements and resolve SharePoint-sourced choices via Graph API.
 * Mutates `surveyJson` in place — populates `choices` arrays from `spChoicesSource`
 * and `spFilteredListSource` references.
 * Returns a diagnostic summary of what was resolved.
 */
async function enrichSurveyJson(
  token: string,
  surveyJson: Record<string, unknown>
): Promise<{ spSources: number; choicesFetched: number; errors: string[] }> {
  const errors: string[] = [];
  let spSources = 0;
  let choicesFetched = 0;
  const pending: Promise<void>[] = [];

  // The official company list, read once however many managed selectors a form
  // carries. A failed read leaves the field's baked fallback choices in place.
  let companyChoicesPromise: Promise<OrgChoice[]> | null = null;
  const loadCompanyChoicesOnce = (): Promise<OrgChoice[]> => {
    if (!companyChoicesPromise) {
      companyChoicesPromise = loadCompaniesGraph(token)
        .then(companyChoices)
        .catch((e: unknown) => {
          errors.push(`companies: ${e instanceof Error ? e.message : String(e)}`);
          return [];
        });
    }
    return companyChoicesPromise;
  };

  /*
    Every question, whatever it is nested inside — see `forEachSurveyElement`.
    This used to recurse into panels alone, so a Company dropdown inside a
    column layout came back with no choices for a public submitter while a
    signed-in colleague, whose browser did its own loading, saw it populated.
  */
  {
    const collect = (el: Record<string, unknown>): void => {
      // The managed Company selector always follows the official company list,
      // so a company added or retired in Admin reaches every live form without
      // a republish.
      if (isManagedCompanyElement(el)) {
        spSources++;
        pending.push(
          loadCompanyChoicesOnce().then((choices) => {
            if (choices.length > 0) {
              el.choices = choices;
              choicesFetched++;
            }
          })
        );
      }

      // Main field spChoicesSource
      const src = el.spChoicesSource as
        | { list?: string; column?: string }
        | undefined;
      if (src?.list && src?.column) {
        spSources++;
        pending.push(
          getListColumnChoices(token, src.list, src.column)
            .then((choices) => {
              if (choices.length > 0) {
                el.choices = choices;
                choicesFetched++;
              }
            })
            .catch((e: unknown) => {
              errors.push(`spChoicesSource ${src.list}.${src.column}: ${e instanceof Error ? e.message : String(e)}`);
            })
        );
      }

      // Main field spFilteredListSource
      const fls = el.spFilteredListSource as
        | {
            list?: string;
            valueColumn?: string;
            labelColumn?: string;
            filterColumn?: string;
            filterValue?: string;
            includeBlankFilter?: boolean;
            scopeField?: string;
          }
        | undefined;
      if (fls?.list && fls?.valueColumn && fls.scopeField && fls.filterColumn) {
        /*
          A list that narrows as another answer is given, for somebody with no
          SharePoint token of their own.

          The narrowing itself cannot happen here — nobody has answered
          anything yet — so every row is sent with the scope it belongs to and
          the browser shortens the list as a company is picked. `choices` is
          also filled with the unnarrowed set, so the form is never empty
          before a company is chosen.
        */
        const scopeField = fls.scopeField;
        spSources++;
        pending.push(
          getListScopedRows(token, fls.list, fls.valueColumn, fls.filterColumn, fls.labelColumn)
            .then((rows) => {
              if (rows.length === 0) return;
              el.scopedChoices = { scopeField, rows };
              el.choices = resolveScopedChoices(rows, "");
              choicesFetched++;
            })
            .catch((e: unknown) => {
              errors.push(`scoped ${fls.list}.${fls.valueColumn}: ${e instanceof Error ? e.message : String(e)}`);
            })
        );
      } else if (fls?.list && fls?.valueColumn) {
        spSources++;
        pending.push(
          getListColumnValues(
            token,
            fls.list,
            fls.valueColumn,
            fls.filterColumn,
            fls.filterValue,
            fls.labelColumn
          )
            .then((choices) => {
              if (choices.length > 0) {
                el.choices = choices;
                choicesFetched++;
              }
            })
            .catch((e: unknown) => {
              errors.push(`spFilteredListSource ${fls.list}.${fls.valueColumn}: ${e instanceof Error ? e.message : String(e)}`);
            })
        );
      }

      // Matrix column choicesSource / filteredListSource
      if (
        (el.type === "matrixdynamic" || el.type === "dynamicmatrix") &&
        Array.isArray(el.columns)
      ) {
        const cols = el.columns as Record<string, unknown>[];
        for (const col of cols) {
          const colSrc = col.choicesSource as
            | { list?: string; column?: string }
            | undefined;
          if (colSrc?.list && colSrc?.column) {
            spSources++;
            pending.push(
              getListColumnChoices(token, colSrc.list, colSrc.column)
                .then((choices) => {
                  if (choices.length > 0) { col.choices = choices; choicesFetched++; }
                })
                .catch((e: unknown) => {
                  errors.push(`matrix.choicesSource ${colSrc.list}.${colSrc.column}: ${e instanceof Error ? e.message : String(e)}`);
                })
            );
          }
          const colFls = col.filteredListSource as
            | {
                list?: string;
                valueColumn?: string;
                labelColumn?: string;
                filterColumn?: string;
                filterValue?: string;
              }
            | undefined;
          if (colFls?.list && colFls?.valueColumn) {
            spSources++;
            pending.push(
              getListColumnValues(
                token,
                colFls.list,
                colFls.valueColumn,
                colFls.filterColumn,
                colFls.filterValue,
                colFls.labelColumn
              )
                .then((choices) => {
                  if (choices.length > 0) { col.choices = choices; choicesFetched++; }
                })
                .catch((e: unknown) => {
                  errors.push(`matrix.filteredListSource ${colFls.list}.${colFls.valueColumn}: ${e instanceof Error ? e.message : String(e)}`);
                })
            );
          }
        }
      }
    };

    forEachSurveyElement(surveyJson, collect);
  }

  await Promise.all(pending);

  /*
    On a form with a Company selector, every department question follows the
    Organisation settings (Admin -> Organisation), narrowed by the company
    picked - whatever list the form itself was built with. Otherwise one form
    offers a company's department and another does not. Runs after the other
    sources so it wins; a failed read leaves the form's own list in place.
  */
  let companyField = "";
  const departmentEls: Record<string, unknown>[] = [];
  forEachSurveyElement(surveyJson, (el) => {
    if (!companyField && isManagedCompanyElement(el) && typeof el.name === "string") companyField = el.name;
    else if (isOrgDepartmentElement(el)) departmentEls.push(el);
  });
  if (companyField && departmentEls.length > 0) {
    spSources++;
    try {
      const rows = departmentScopedRows(await loadDepartmentsGraph(token));
      if (rows.length > 0) {
        for (const el of departmentEls) {
          el.scopedChoices = { scopeField: companyField, rows };
          el.choices = resolveScopedChoices(rows, "");
          delete el.spChoicesSource;
          delete el.spFilteredListSource;
        }
        choicesFetched++;
      }
    } catch (e: unknown) {
      errors.push(`departments: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  return { spSources, choicesFetched, errors };
}

export default async function handler(req: ApiRequest, res: ApiResponse) {
  setCorsHeaders(res);

  if (req.method === "OPTIONS") return res.status(200).end();

  const auth = validateApiKey(req.headers as Record<string, string | string[] | undefined>);
  if (!auth.valid) return res.status(401).json({ error: auth.reason });
  if (req.method !== "GET") return res.status(405).json({ error: "Method not allowed" });

  const slug = req.query.slug as string;
  const pinVersion = req.query.version as string | undefined;
  const requestedPublishKey = (req.query.publish || req.query.batch) as string | undefined;
  const instanceToken = (req.query.instance as string | undefined) || "";
  if (!slug) return res.status(400).json({ error: "Missing slug parameter" });

  // Errors must never reach the edge cache: a single transient Graph failure would
  // otherwise be replayed to every visitor on this link for up to 5 more minutes.
  // The success path re-sets this header just before responding.
  res.setHeader("Cache-Control", "no-store");

  try {
    const token = await getGraphToken();

    // 1. Get form config from Master Form
    const formConfig = (await queryMasterFormBySlug(token, slug))?.fields;

    if (!formConfig) {
      return res.status(404).json({ error: `Form "${slug}" not found.` });
    }
    if (formConfig.IsPublished !== true) {
      return res.status(403).json({ error: "Form is not published." });
    }

    /*
      A test-only form is served to a Form Builder Superuser, or to a page
      carrying a test ticket a superuser signed for this form — nobody else.
      Anyone else gets the same answer as a form that does not exist, so its
      existence is not confirmed either. The answer now depends on who asked,
      so it must never reach the shared edge cache.
    */
    if (isSuperuserOnlyForm(formConfig.Title)) {
      res.setHeader("Cache-Control", "private, no-store");
      const ticket = verifyTestTicket(req.query.testTicket, String(formConfig.Slug || slug));
      const bearer = readBearerToken(req.headers.authorization);
      if (!ticket && !(bearer && await isFormBuilderSuperuser(bearer))) {
        return res.status(404).json({ error: `Form "${slug}" not found.` });
      }
    }

    // 2. Get version data from Web Form Versions
    const targetVersion = pinVersion || (formConfig.CurrentVersion as string) || "1.0";
    const targetPublishKey = normalizePublishKey(requestedPublishKey || (formConfig.CurrentPublishKey as string | undefined));
    const row = (await queryWebFormVersion(token, String(formConfig.Title || ""), targetVersion, targetPublishKey))?.fields;

    if (!row && (pinVersion || requestedPublishKey)) {
      return res.status(404).json({ error: `Published form ${targetVersion}/${targetPublishKey} not found.` });
    }
    if (row?.PublishStatus === "off") {
      return res.status(403).json({ error: "This published form profile is turned off." });
    }
    if (isExpired(row?.PublishExpiresAt)) {
      return res.status(403).json({ error: "This published form profile has expired." });
    }

    let surveyJson: unknown = null;
    let meta: Record<string, unknown> = {};
    let versionLayerConfig: unknown = null;
    let publishLabel = String(formConfig.CurrentPublishLabel || "Production");
    if (row?.SurveyJSON) {
      try {
        const parsed = JSON.parse(row.SurveyJSON as string) as {
          surveyJson?: unknown;
          meta?: Record<string, unknown>;
          layerConfig?: unknown;
          publishLabel?: string;
        };
        surveyJson = parsed.surveyJson || null;
        meta = parsed.meta || {};
        versionLayerConfig = parsed.layerConfig || null;
        publishLabel = parsed.publishLabel || publishLabel;
      } catch {
        // Invalid JSON, leave as defaults
      }
    }

    // Without survey content the client has nothing to render or submit, so fail
    // loudly here rather than returning a 200 the form page cannot use.
    if (!surveyJson) {
      return res.status(404).json({
        error: `No published content found for ${targetVersion}/${targetPublishKey}. Please republish the form.`,
      });
    }

    // Enrich surveyJson with SP-sourced choices (using system credential)
    const enrichment = surveyJson && typeof surveyJson === "object" && (surveyJson as Record<string, unknown>).pages
      ? await enrichSurveyJson(token, surveyJson as Record<string, unknown>)
      : { spSources: 0, choicesFetched: 0, errors: ["No surveyJson.pages found"] };

    /*
      An instance's state must be current. The shared cache is keyed on the URL
      so an instance link never reads a plain form's cached body, but a 60s
      window would still let a just-closed event keep accepting scans.
    */
    const instance = instanceToken ? await loadInstanceByToken(token, instanceToken) : null;
    if (instanceToken) res.setHeader("Cache-Control", "no-store");
    else if (isSuperuserOnlyForm(formConfig.Title)) res.setHeader("Cache-Control", "private, no-store");
    else res.setHeader("Cache-Control", "s-maxage=60, stale-while-revalidate=300");

    return res.status(200).json({
      /*
        `null` distinguishes a token that matched nothing from one that was
        never asked about, so the page can say "no such link" rather than
        silently serving the general form to someone holding a bad QR.
      */
      ...(instanceToken ? { instance: instance ? publicInstanceView(instance) : null } : {}),
      formConfig: {
        ...formConfig,
        CurrentVersion: targetVersion,
        CurrentPublishKey: targetPublishKey,
        CurrentPublishLabel: publishLabel,
        // Served with the approval tokens and approver mailboxes removed: this
        // endpoint answers to the API key that ships in the browser bundle, so
        // its response is public. See _utils/publicLayerConfig.ts.
        LayerConfig: redactLayerConfigForPublic(versionLayerConfig ?? formConfig.LayerConfig),
      },
      surveyJson,
      meta,
      _enrichment: enrichment,
    });
  } catch (err) {
    logError("api:form-config", "Failed to load form configuration", err);
    return res.status(500).json({ error: "Internal server error. Please try again." });
  }
}
