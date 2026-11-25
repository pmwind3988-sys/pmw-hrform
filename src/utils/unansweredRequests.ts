import { calendarDaysBetween, getWorkflowEmailStatus } from "./workflowEmailLog";

/**
 * Days after a request email with no decision before All Submissions lists the
 * step under "Not answered". Longer than OVERDUE_AFTER_DAYS on purpose: by
 * now the day-3 and day-7 reminders have both gone, so only HR can move it.
 */
export const UNANSWERED_AFTER_DAYS = 10;

export interface UnansweredSource {
  formTitle: string;
  itemId: number;
  submittedBy: string;
  submittedAt: string;
  /** The submission as a whole is still open (not approved, rejected or cancelled). */
  isOpen: boolean;
  isTest: boolean;
  currentLayer: number;
  currentLayerStatus: string;
  logRaw: unknown;
}

export interface UnansweredRequest {
  key: string;
  formTitle: string;
  itemId: number;
  submittedBy: string;
  submittedAt: string;
  layer: number;
  recipient: string;
  sentAt: string;
  daysWaiting: number;
  reminders: number;
}

const DECIDED_OR_PARKED = /approved|rejected|completed|confirmed|evaluated|manual|needs routing/i;

/**
 * Every open step whose request email went out at least `minDays` days ago
 * and still has no decision, longest-waiting first. Steps never emailed,
 * parked for routing or on paper, decided, and test runs are left out.
 */
export function compileUnansweredRequests(
  rows: UnansweredSource[],
  now = new Date(),
  minDays = UNANSWERED_AFTER_DAYS,
): UnansweredRequest[] {
  const out: UnansweredRequest[] = [];
  for (const row of rows) {
    if (!row.isOpen || row.isTest || !row.currentLayer) continue;
    if (DECIDED_OR_PARKED.test(row.currentLayerStatus || "")) continue;
    const delivery = getWorkflowEmailStatus(row.logRaw, row.currentLayer);
    if (delivery.status !== "sent") continue;
    const sentAt = delivery.sentAt || delivery.lastAttemptAt;
    const sent = new Date(sentAt);
    if (!Number.isFinite(sent.getTime())) continue;
    const daysWaiting = calendarDaysBetween(sent, now);
    if (daysWaiting < minDays) continue;
    out.push({
      key: `${row.formTitle}::${row.itemId}`,
      formTitle: row.formTitle,
      itemId: row.itemId,
      submittedBy: row.submittedBy,
      submittedAt: row.submittedAt,
      layer: row.currentLayer,
      recipient: delivery.recipient,
      sentAt,
      daysWaiting,
      reminders: delivery.reminders ?? 0,
    });
  }
  return out.sort((a, b) => b.daysWaiting - a.daysWaiting || a.formTitle.localeCompare(b.formTitle) || a.itemId - b.itemId);
}
