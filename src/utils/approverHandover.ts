/**
 * approverHandover.ts — who takes over when an approver leaves the directory.
 *
 * Removing somebody also removes the record of who is above them, so the
 * people below them have to be handed on in the same action; afterwards there
 * is nothing left to work it out from. Switching somebody off needs no such
 * move, because routing passes them by (`passSwitchedOff` in
 * resolveAssignee.ts), but the admin should still be told who takes over.
 *
 * Pure: works off rows already loaded, and writes nothing.
 */
import { dependentsOf } from "./approvalDirectory";
import { traceApprovalChain } from "./approvalDirectoryHealth";
import { directoryEmailKey, type ApprovalDirectoryRow } from "./approvalDirectorySchema";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface ApproverHandover {
  /** Everybody whose approver is this person. */
  people: ApprovalDirectoryRow[];
  /** The first person above them who is not switched off, or null. */
  successor: { email: string; name: string } | null;
}

type RowsByEmail = Map<string, ApprovalDirectoryRow>;

/** An active row wins over a switched-off duplicate, as it does when routing. */
function indexByEmail(rows: ApprovalDirectoryRow[]): RowsByEmail {
  const byEmail: RowsByEmail = new Map();
  for (const row of rows) {
    const key = directoryEmailKey(row.personEmail);
    const held = byEmail.get(key);
    if (key && (!held || (!held.isActive && row.isActive))) byEmail.set(key, row);
  }
  return byEmail;
}

function nameOf(row: ApprovalDirectoryRow): string {
  return row.personName || row.personEmail;
}

/** Whoever routing would reach above `person`; an unconfirmed approver is a guess and is not followed. */
function successorAbove(byEmail: RowsByEmail, person: ApprovalDirectoryRow): ApproverHandover["successor"] {
  const seen = new Set([directoryEmailKey(person.personEmail)]);
  let current = person;
  for (;;) {
    const email = current.confirmed ? current.approverEmail.trim() : "";
    const key = directoryEmailKey(email);
    if (!EMAIL_RE.test(email) || seen.has(key)) return null;
    seen.add(key);
    const next = byEmail.get(key);
    if (!next) return { email: key, name: email };
    if (next.isActive) return { email: key, name: nameOf(next) };
    current = next;
  }
}

export function handoverOf(rows: ApprovalDirectoryRow[], person: ApprovalDirectoryRow): ApproverHandover {
  const others = rows.filter((row) => row.id !== person.id);
  const key = directoryEmailKey(person.personEmail);
  // A duplicate row for the same address still answers for the people below.
  const stillListed = others.some((row) => directoryEmailKey(row.personEmail) === key);
  return {
    people: stillListed ? [] : dependentsOf(rows, person.personEmail, person.id),
    successor: successorAbove(indexByEmail(others), person),
  };
}

/**
 * The approver each person below should be given. Whoever takes over cannot
 * approve themselves, so they go to the top of the line.
 */
export function handoverMoves(handover: ApproverHandover, email: string): { id: number; approverEmail: string }[] {
  const key = directoryEmailKey(email);
  return handover.people.flatMap((row) => (row.id === undefined
    ? []
    : [{ id: row.id, approverEmail: directoryEmailKey(row.personEmail) === key ? "" : key }]));
}

/** Why `email` cannot take over from `person`, or "" when it can. */
export function handoverProblem(rows: ApprovalDirectoryRow[], person: ApprovalDirectoryRow, email: string): string {
  const key = directoryEmailKey(email);
  if (!key) return "Choose who approves them from now on.";
  if (!EMAIL_RE.test(key)) return "That is not a valid email address.";
  if (key === directoryEmailKey(person.personEmail)) return `${nameOf(person)} is the person being removed.`;
  const others = rows.filter((row) => row.id !== person.id);
  const chosen = indexByEmail(others).get(key);
  if (chosen && !chosen.isActive) return `${nameOf(chosen)} is switched off. Choose somebody active.`;

  const moves = new Map(handoverMoves(handoverOf(rows, person), key).map((move) => [move.id, move.approverEmail]));
  const after = others.map((row) => {
    const moved = row.id === undefined ? undefined : moves.get(row.id);
    return moved === undefined ? row : { ...row, approverEmail: moved };
  });
  const loops = (list: ApprovalDirectoryRow[], row: ApprovalDirectoryRow) =>
    traceApprovalChain(list, row.personEmail).stoppedBecause === "loop";
  // A loop that is already there is a separate problem and must not stop this.
  const looped = after.find((row) => row.id !== undefined && moves.has(row.id) && loops(after, row) && !loops(rows, row));
  return looped ? `That would make the approval line loop back to ${nameOf(looped)}. Choose somebody else.` : "";
}

/** What switching `person` off means for the people below them; "" when there are none. */
export function switchOffNotice(rows: ApprovalDirectoryRow[], person: ApprovalDirectoryRow): string {
  const { people, successor } = handoverOf(rows, person);
  if (people.length === 0) return "";
  const count = `${people.length} ${people.length === 1 ? "person reports" : "people report"} to ${nameOf(person)}.`;
  const waits = "will wait for HR, unless the form has a backup approver.";
  if (!successor) return `${count} There is no confirmed approver above ${nameOf(person)}, so their requests ${waits}`;
  const themselves = people.some((row) => directoryEmailKey(row.personEmail) === successor.email);
  return `${count} Their requests will go to ${successor.name}.${themselves ? ` ${successor.name}'s own requests ${waits}` : ""}`;
}

/**
 * A short warning to show beside each row's approver, or "". Curried so a
 * table indexes the directory once rather than once per row.
 */
export function approverStatus(rows: ApprovalDirectoryRow[]): (row: ApprovalDirectoryRow) => string {
  const byEmail = indexByEmail(rows);
  return (row) => {
    const key = directoryEmailKey(row.approverEmail);
    if (!key) return "";
    const approver = byEmail.get(key);
    if (!approver) return "Not in the directory";
    if (approver.isActive) return "";
    const successor = successorAbove(byEmail, approver);
    return successor && successor.email !== directoryEmailKey(row.personEmail)
      ? `Switched off, goes to ${successor.name}`
      : "Switched off, nobody above them";
  };
}
