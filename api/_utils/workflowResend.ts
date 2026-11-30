/**
 * workflowResend.ts — one resend email per evaluator, not one per request.
 *
 * All Submissions → "Not answered" lets HR tick several requests and resend
 * them. It used to send one email per ticked row, so an HOD with a class of
 * trainees got the same reminder five times over. Rows going to the same set
 * of people now go as ONE email listing them all, linking to "Waiting for me".
 *
 * Only signed-in steps are bundled, for the same reason as the daily summary
 * (`workflowDigest.ts`): a public step's link carries a key only its own
 * email holds. Everything this file declines (a public step, a test run, a
 * step the reviewer page would refuse, a lone row for its person) is sent by
 * the browser's ordinary single resend, exactly as before.
 */
import { joinEmailList, parseValidEmailList, readLayerDeliveryRecipients, isLayerEmail } from "./layerRecipients.js";
import { queueEntryForViewer, type QueueForm, type ReviewQueueEntry } from "./reviewQueue.js";
import { isTestRow } from "./testRun.js";
import { digestRecipientKey, REVIEW_QUEUE_PATH } from "./workflowDigest.js";
import type { WorkflowEmailLog, WorkflowEmailMessage } from "./workflowEmail.js";
import { FOLLOW_UP_FLAG_NOTE, renderWorkflowEmail, WORKFLOW_EMAIL_STATUS } from "./workflowEmailTemplate.js";
import { calendarDaysBetween, layerCount } from "./workflowReminder.js";

/** Lines printed in one resend email; the Waiting for me page holds the rest. */
const MAX_LISTED = 25;

export interface ResendStep {
  layer: number;
  /** Who the request email goes to, read back off the row. */
  recipients: string[];
  step: ReviewQueueEntry;
  /** Days since the step's request email first went out. */
  daysWaiting: number;
  totalLayers: number;
}

function parseLog(raw: unknown): WorkflowEmailLog {
  if (typeof raw !== "string" || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as WorkflowEmailLog : {};
  } catch {
    return {};
  }
}

/**
 * The open, signed-in step this row's resend could join a bundled email
 * with, or null when it must go on its own. Pure.
 *
 * Eligibility is the Waiting for me page's own (`queueEntryForViewer` for the
 * step's primary person), so a bundled email never lists a step its button
 * would not open.
 */
export function bundlableResendStep(
  form: QueueForm,
  item: { id: string; fields: Record<string, unknown> },
  now = new Date(),
): ResendStep | null {
  const fields = item.fields;
  if (isTestRow(fields)) return null;
  const layer = Number(fields.CurrentLayer || fields.CurrentApprovalLayer || 0);
  if (!layer) return null;
  const primary = parseValidEmailList(fields[`L${layer}_Email`])[0] || "";
  if (!isLayerEmail(primary)) return null;
  const step = queueEntryForViewer(form, item, primary, now);
  if (!step || step.layerNumber !== layer) return null;

  const sentAt = Date.parse(String(parseLog(fields.WorkflowEmailLog)[String(layer)]?.sentAt || ""));
  const recipients = readLayerDeliveryRecipients(fields, layer);
  const actors = parseValidEmailList(fields[`L${layer}_Emails`]);
  return {
    layer,
    recipients: recipients.length ? recipients : actors.length ? actors : [primary],
    step,
    daysWaiting: Number.isFinite(sentAt) ? Math.max(0, calendarDaysBetween(new Date(sentAt), now)) : 0,
    totalLayers: Math.max(layerCount(form, String(fields.SelectedBranch || "")), layer),
  };
}

/** Grouped by who receives them, in the order first seen. */
export function groupByRecipients<T extends { recipients: string[] }>(steps: T[]): T[][] {
  const groups = new Map<string, T[]>();
  for (const step of steps) {
    const key = digestRecipientKey(joinEmailList(step.recipients));
    const group = groups.get(key);
    if (group) group.push(step);
    else groups.set(key, [step]);
  }
  return Array.from(groups.values());
}

export interface ResendLine {
  formTitle: string;
  itemId: string;
  applicantName: string;
  trainingTitle?: string;
  referenceNo: string;
  daysWaiting: number;
  layerType: "approval" | "evaluation";
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** The one email a person gets when HR resends several of their requests at once. */
export function buildResendSummaryEmail(params: {
  recipient: string | string[];
  lines: ResendLine[];
  baseUrl: string;
  /** The person's name, when the directory knows it. */
  greetingName?: string;
}): WorkflowEmailMessage {
  const { lines } = params;
  const count = lines.length;
  const evaluations = lines.filter((line) => line.layerType === "evaluation").length;
  const noun = evaluations === count
    ? plural(count, "evaluation", "evaluations")
    : evaluations === 0
      ? plural(count, "approval", "approvals")
      : plural(count, "request", "requests");
  const waitingFor = evaluations === count ? "evaluation" : evaluations === 0 ? "approval" : "decision";
  const listed = lines.slice(0, MAX_LISTED).map((line, index) => {
    const parts = [line.formTitle];
    if (line.trainingTitle?.trim()) parts.push(line.trainingTitle.trim());
    parts.push(line.referenceNo ? `Ref ${line.referenceNo}` : `#${line.itemId}`);
    if (line.daysWaiting > 0) parts.push(`waiting ${plural(line.daysWaiting, "day", "days")}`);
    return {
      label: `${index + 1}. ${line.applicantName || `Submission #${line.itemId}`}`,
      value: parts.join(" · "),
    };
  });
  if (count > MAX_LISTED) {
    listed.push({ label: "And more", value: `${count - MAX_LISTED} more on the Waiting for me page` });
  }

  return {
    to: params.recipient,
    subject: `Resend & reminder: ${noun} still waiting for you`,
    body: renderWorkflowEmail({
      preheader: `${noun} are still waiting for your ${waitingFor}. Finish them in one go.`,
      eyebrow: "Resend · Reminder",
      status: WORKFLOW_EMAIL_STATUS.actionRequired,
      heading: `You have ${noun} still to finish`,
      greetingName: params.greetingName,
      intro: `These are still waiting for your ${waitingFor}. We have put them in one email so you can finish them in one go, about 3 minutes each.`,
      details: listed,
      actionUrl: `${params.baseUrl.replace(/\/$/, "")}${REVIEW_QUEUE_PATH}`,
      actionLabel: "Finish them all",
      flagNote: FOLLOW_UP_FLAG_NOTE,
      portalIdentity: true,
      note: "Already done some? Thank you. This email cannot update itself, but your Waiting for me list only shows what is still open.",
    }),
    followUp: true,
  };
}
