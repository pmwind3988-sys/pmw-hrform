import { setCorsHeaders, validateApiKey } from "./_utils/auth.js";
import { lookupSubmitterName, resolveApplicantName, resolveTrainingTitle } from "./_utils/applicantName.js";
import {
  getGraphToken,
  queryAllListItems,
  queryListItemById,
  updateListItemFields,
} from "./_utils/graphClient.js";
import { isFormBuilderSuperuser } from "./_utils/hrFormsOwner.js";
import { sharePointTokenFrom } from "./_utils/testRunReviewer.js";
import { logError, logWarn } from "./_utils/logger.js";
import {
  buildWorkflowActionEmail,
  deliverWorkflowEmail,
  getApplicationBaseUrl,
  getDueWorkflowEmailSchedules,
  parseWorkflowEmailSchedule,
  persistWorkflowEmailAttempt,
  sendGraphEmail,
  setWorkflowEmailSchedule,
  type WorkflowEmailScheduleEntry,
} from "./_utils/workflowEmail.js";
import {
  buildWorkflowDigestEmail,
  groupDigestCandidates,
  isSignedInReviewLink,
  type DigestCandidate,
} from "./_utils/workflowDigest.js";
import { REFERENCE_NO_FIELD } from "./_utils/referenceNumber.js";
import { joinEmailList, parseValidEmailList } from "./_utils/layerRecipients.js";
import { createPreSendCheckCache, type PreSendCheckCache } from "./_utils/preSendRoutingCheck.js";
import { decideBeforeSend } from "./_utils/preSendGate.js";
import { isManualPaperStatus, isNeedsRoutingStatus } from "./_utils/layerParkStatus.js";
import type { RoutingCheckTrigger } from "./_utils/workflowAssignmentData.js";
import { createApprovalDirectoryReader } from "./_utils/approvalDirectory.js";
import { standInEmailNote } from "./_utils/resolveAssignee.js";
import { isTestRow, readTestRunRedirect, redirectTestMessage, withTestRunStandInFor } from "./_utils/testRun.js";
import { withWorkflowRoutePrefix } from "./_utils/workflowLink.js";
import { parseLayerConfig, type QueueForm } from "./_utils/reviewQueue.js";
import { buildResendSummaryEmail, bundlableResendStep, groupByRecipients, type ResendStep } from "./_utils/workflowResend.js";
import {
  buildWorkflowReminderEmail,
  recordReminder,
  reminderDueFor,
  reminderScheduleEntry,
  type ReminderDue,
} from "./_utils/workflowReminder.js";

/**
 * How long one run may spend scanning before it stops and says so.
 *
 * A run killed by the platform timeout mid-scan leaves no record of how far it
 * got, so the same forms are scanned first every day and the ones behind them
 * are never reached at all. Stopping deliberately, with a count of what is
 * left, at least makes that visible. Kept under the function's maxDuration.
 */
const SCAN_BUDGET_MS = 40_000;

/**
 * When the run stops sending bundled summaries. The scan above defers them to
 * after it finishes, so they get what is left of the function's 60 seconds.
 * Anything not reached is still "scheduled" — nothing was claimed — and goes
 * out on tomorrow's run.
 */
const DELIVERY_BUDGET_MS = 55_000;

function scheduledRecipients(recipient: string): string | string[] {
  const parsed = parseValidEmailList(recipient);
  if (parsed.length === 0) return recipient;
  return parsed.length === 1 ? parsed[0] : parsed;
}

/**
 * What the routing check says about one "please act" email.
 *
 * - `send` with `recipients`: the check confirmed or corrected the step; send to
 *   these people, with `fields` as the row now stands.
 * - `send` without: proceed exactly as before the check existed (form not
 *   switched on, a test run, or a step the check could not judge).
 * - `hold`: send nothing. A scheduled entry stays "scheduled", so the next run
 *   checks it again.
 *
 * The mapping itself is shared with the instant sends (`preSendGate.ts`); what
 * is the run's own is that everything it sends is an action email, so a step
 * the check could not judge is still held when it is parked, on paper, or has
 * nobody to send to.
 */
type CronPreSendDecision =
  | { action: "send"; recipients?: string[]; fields?: Record<string, unknown>; corrected: boolean }
  | { action: "hold"; reason: string };

async function preSendDecision(
  token: string,
  cache: PreSendCheckCache,
  params: { formTitle: string; itemId: string; layer: number; trigger: RoutingCheckTrigger },
  fields: Record<string, unknown>,
  callerRecipient: string,
): Promise<CronPreSendDecision> {
  const decision = await decideBeforeSend(token, cache, params, fields, "api:workflow-email-cron");
  if (decision.action === "hold") return { action: "hold", reason: decision.reason };
  if (decision.action === "send") {
    return { action: "send", recipients: decision.recipients, fields: decision.fields, corrected: decision.corrected };
  }
  if (decision.notCheckable) {
    const status = String(decision.notCheckable.fields[`L${params.layer}_Status`] ?? "");
    if (isNeedsRoutingStatus(status) || isManualPaperStatus(status)) {
      return { action: "hold", reason: "The step is waiting for routing or is handled on paper." };
    }
    if (parseValidEmailList(callerRecipient).length === 0) {
      return { action: "hold", reason: "The step has nobody to send to." };
    }
  }
  return { action: "send", corrected: false };
}

/** A line of a daily summary: a due email, or a reminder for a step already emailed. */
type SummaryCandidate = DigestCandidate & { fields: Record<string, unknown>; reminderDue?: ReminderDue };

interface ApiRequest {
  method: string;
  headers: Record<string, string | string[] | undefined>;
  body?: unknown;
}

interface ApiResponse {
  status(code: number): ApiResponse;
  json(data: Record<string, unknown>): void;
  setHeader(name: string, value: string): void;
  end(): void;
}

function isAuthorized(req: ApiRequest): boolean {
  const cronSecret = process.env.CRON_SECRET;
  const authorization = req.headers.authorization;
  const authValue = Array.isArray(authorization) ? authorization[0] : authorization;
  if (cronSecret && authValue === `Bearer ${cronSecret}`) return true;
  return validateApiKey(req.headers).valid;
}

export default async function handler(req: ApiRequest, res: ApiResponse) {
  setCorsHeaders(res);
  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "GET" && req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }
  if (!isAuthorized(req)) return res.status(401).json({ error: "Unauthorized" });
  if (req.method === "POST" && isRecord(req.body) && req.body.action === "send-selected") {
    return handleSendSelected(req, res);
  }
  if (req.method === "POST" && isRecord(req.body) && req.body.action === "resend-unanswered") {
    return handleResendUnanswered(req, res);
  }

  const startedAt = Date.now();
  try {
    const token = await getGraphToken();
    // Paged, not `queryListItems(..., { top: 500 })`: that reads one page, so a
    // response list past its first 500 rows had its scheduled notifications
    // silently skipped forever.
    const forms = await queryAllListItems(token, "Master Form");
    let sent = 0;
    let failed = 0;
    let examined = 0;
    let remainingForms = 0;
    let reminded = 0;
    let held = 0;
    const baseUrl = getApplicationBaseUrl();
    const digestCandidates: SummaryCandidate[] = [];
    // One set of directory and workflow reads for every check in this run.
    const routingCache = createPreSendCheckCache(token);

    for (const [index, form] of forms.entries()) {
      if (Date.now() - startedAt > SCAN_BUDGET_MS) {
        remainingForms = forms.length - index;
        break;
      }
      const formTitle = typeof form.fields.Title === "string" ? form.fields.Title.trim() : "";
      if (!formTitle) continue;
      const formSlug = typeof form.fields.Slug === "string" ? form.fields.Slug.trim() : "";
      const layerConfig = parseLayerConfig(form.fields.LayerConfig);
      const queueForm: QueueForm | null = formSlug && layerConfig
        ? { title: formTitle, slug: formSlug, layerConfig }
        : null;
      let items;
      try {
        items = await queryAllListItems(token, formTitle);
      } catch {
        continue;
      }

      for (const item of items) {
        if (Date.now() - startedAt > SCAN_BUDGET_MS) {
          remainingForms = forms.length - index;
          break;
        }
        const dueEntries = getDueWorkflowEmailSchedules(item.fields.WorkflowEmailSchedule);
        // The row as the routing check last left it.
        let fields = item.fields;
        for (const dueEntry of dueEntries) {
          let entry = dueEntry;
          examined++;
          const currentLayer = Number(item.fields.CurrentLayer || item.fields.CurrentApprovalLayer || 0);
          if (currentLayer && currentLayer !== entry.layer) continue;

          const testRun = readTestRunRedirect(item.fields);
          if (isTestRow(item.fields) && !testRun) {
            // The row was flagged for a rehearsal, but by delivery time —
            // possibly months after the ticket that started it expired — its
            // redirect address is gone or corrupt. The alternative, falling
            // back to `entry.recipient`, would silently mail a real approver
            // from a run the builder believes is a rehearsal. Marked "failed"
            // (not left "scheduled") so the existing attempts cap eventually
            // stops retrying it, the same as any other delivery that cannot
            // succeed.
            failed++;
            logWarn("api:workflow-email-cron", "Test run has no usable redirect address; refusing to deliver rather than mailing a real approver", {
              formTitle,
              itemId: item.id,
              layer: entry.layer,
            });
            const skippedSchedule = setWorkflowEmailSchedule(
              parseWorkflowEmailSchedule(item.fields.WorkflowEmailSchedule),
              {
                ...entry,
                status: "failed",
                updatedAt: new Date().toISOString(),
                attempts: (entry.attempts ?? 0) + 1,
              },
            );
            await updateListItemFields(token, formTitle, item.id, {
              WorkflowEmailSchedule: JSON.stringify(skippedSchedule),
            });
            continue;
          }

          // Before it is grouped: a corrected step is grouped by its new people.
          const decision = await preSendDecision(
            token,
            routingCache,
            { formTitle, itemId: String(item.id), layer: entry.layer, trigger: "daily-run" },
            fields,
            entry.recipient,
          );
          if (decision.action === "hold") {
            held++;
            continue;
          }
          if (decision.recipients) {
            entry = { ...entry, recipient: decision.recipients.join(", ") };
            fields = decision.fields ?? fields;
          }

          // A signed-in step for a real reviewer waits until the scan is done,
          // so several due for one person can go out as one summary.
          if (!testRun && isSignedInReviewLink(entry.reviewLink)) {
            digestCandidates.push({
              formTitle,
              itemId: String(item.id),
              entry,
              referenceNo: String(fields[REFERENCE_NO_FIELD] || ""),
              applicantName: resolveApplicantName(fields),
              trainingTitle: resolveTrainingTitle(fields),
              fields,
            });
            continue;
          }

          if (await claimAndDeliver(token, formTitle, { id: item.id, fields }, entry, testRun)) sent++;
          else failed++;
        }

        // A step whose email went out days ago and is still untouched. Not
        // when that step's own email is due this run - that is the nudge.
        const reminder = queueForm
          ? reminderDueFor(queueForm, { id: String(item.id), fields: item.fields })
          : null;
        if (!reminder || dueEntries.some((entry) => entry.layer === reminder.layer)) continue;
        const submittedBy = String(item.fields.SubmittedBy || "");
        if (isTestRow(item.fields)) {
          // A rehearsal's reminder goes to its tester alone, never bundled.
          const testRun = readTestRunRedirect(item.fields);
          if (!testRun) continue;
          if (await claimAndRemind(token, formTitle, String(item.id), reminder, submittedBy, baseUrl, testRun)) reminded++;
          else failed++;
          continue;
        }
        const decision = await preSendDecision(
          token,
          routingCache,
          { formTitle, itemId: String(item.id), layer: reminder.layer, trigger: "reminder" },
          fields,
          joinEmailList(reminder.recipients),
        );
        if (decision.action === "hold") {
          held++;
          continue;
        }
        if (decision.corrected && decision.recipients) {
          // The step now belongs to people who never had the request email.
          // They get the request itself, the way a due entry is sent, not a
          // reminder of something they were never asked; that send restarts
          // the step's reminder clock for them.
          const request = { ...reminderScheduleEntry(reminder, baseUrl, submittedBy), recipient: decision.recipients.join(", ") };
          const requestFields = decision.fields ?? fields;
          if (isSignedInReviewLink(request.reviewLink)) {
            digestCandidates.push({
              formTitle,
              itemId: String(item.id),
              entry: request,
              referenceNo: String(requestFields[REFERENCE_NO_FIELD] || ""),
              applicantName: resolveApplicantName(requestFields),
              trainingTitle: resolveTrainingTitle(requestFields),
              fields: requestFields,
            });
          } else if (await claimAndDeliver(token, formTitle, { id: item.id, fields: requestFields }, request, undefined)) sent++;
          else failed++;
          continue;
        }
        const due = decision.recipients ? { ...reminder, recipients: decision.recipients } : reminder;
        digestCandidates.push({
          formTitle,
          itemId: String(item.id),
          entry: reminderScheduleEntry(due, baseUrl, submittedBy),
          referenceNo: due.step.referenceNo,
          applicantName: due.step.applicantName,
          trainingTitle: resolveTrainingTitle(fields),
          reminder: { number: due.number, daysWaiting: due.daysWaiting },
          reminderDue: due,
          fields,
        });
      }
    }

    let digests = 0;
    let deferred = 0;
    for (const group of groupDigestCandidates(digestCandidates)) {
      if (Date.now() - startedAt > DELIVERY_BUDGET_MS) {
        deferred += group.length;
        continue;
      }
      if (group.length === 1) {
        const [only] = group;
        if (only.reminderDue) {
          if (await claimAndRemind(token, only.formTitle, only.itemId, only.reminderDue, only.entry.submittedBy, baseUrl, undefined)) reminded++;
          else failed++;
          continue;
        }
        if (await claimAndDeliver(token, only.formTitle, { id: only.itemId, fields: only.fields }, only.entry, undefined)) sent++;
        else failed++;
        continue;
      }
      const remindersInGroup = group.filter((candidate) => candidate.reminderDue).length;
      if (await claimAndDeliverDigest(token, group)) {
        digests++;
        sent += group.length - remindersInGroup;
        reminded += remindersInGroup;
      } else {
        failed += group.length;
      }
    }

    return res.status(200).json({ ok: true, examined, sent, failed, reminded, held, digests, deferred, remainingForms });
  } catch (error) {
    logError("api:workflow-email-cron", "Scheduled workflow email run failed", error);
    return res.status(500).json({ error: "Internal server error. Please try again." });
  }
}

type ScheduledItem = { id: string; fields: Record<string, unknown> };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Most items one "send selected now" may cover — a page of the schedule, not the whole list. */
const MAX_SELECTED = 50;

/**
 * "Send selected now" from the email schedule on All Submissions.
 *
 * The admin picks individual scheduled or held emails and sends them without
 * waiting for the morning run. They are grouped exactly as the run would group
 * them: several signed-in steps for one person become one summary, anything
 * else goes as its own email. Restricted to Form Builder superusers, proved by
 * their SharePoint token, the same gate as All Submissions itself.
 */
async function handleSendSelected(req: ApiRequest, res: ApiResponse) {
  const spToken = sharePointTokenFrom(req.headers);
  if (!spToken || !(await isFormBuilderSuperuser(spToken).catch(() => false))) {
    return res.status(403).json({ error: "Only Form Builder superusers can send scheduled emails." });
  }
  const body = req.body as Record<string, unknown>;
  const requested = Array.isArray(body.items) ? body.items.filter(isRecord) : [];
  const items = requested
    .map((item) => ({
      formTitle: typeof item.formTitle === "string" ? item.formTitle.trim() : "",
      itemId: /^\d+$/.test(String(item.itemId ?? "")) ? String(item.itemId) : "",
      layer: Number(item.layer),
    }))
    .filter((item) => item.formTitle && item.itemId && Number.isInteger(item.layer) && item.layer > 0);
  if (items.length === 0) return res.status(400).json({ error: "Choose at least one scheduled email." });
  if (items.length > MAX_SELECTED) return res.status(400).json({ error: `Send at most ${MAX_SELECTED} at a time.` });

  try {
    const token = await getGraphToken();
    const candidates: (DigestCandidate & { fields: Record<string, unknown> })[] = [];
    const singles: { formTitle: string; item: ScheduledItem; entry: WorkflowEmailScheduleEntry; testRun: ReturnType<typeof readTestRunRedirect> }[] = [];
    const skipped: string[] = [];
    const routingCache = createPreSendCheckCache(token);

    for (const wanted of items) {
      const row = await queryListItemById(token, wanted.formTitle, wanted.itemId).catch(() => null);
      const fields = row?.fields || {};
      const entry = parseWorkflowEmailSchedule(fields.WorkflowEmailSchedule)[String(wanted.layer)];
      const currentLayer = Number(fields.CurrentLayer || fields.CurrentApprovalLayer || 0);
      const label = `${wanted.formTitle} #${wanted.itemId}`;
      if (!row || !entry) { skipped.push(`${label}: no scheduled email`); continue; }
      if (entry.status === "sent") { skipped.push(`${label}: already sent`); continue; }
      if (currentLayer && currentLayer !== entry.layer) { skipped.push(`${label}: no longer at that step`); continue; }
      const testRun = readTestRunRedirect(fields);
      if (isTestRow(fields) && !testRun) { skipped.push(`${label}: test run with no tester address`); continue; }
      const decision = await preSendDecision(
        token,
        routingCache,
        { formTitle: wanted.formTitle, itemId: wanted.itemId, layer: entry.layer, trigger: "send-selected" },
        fields,
        entry.recipient,
      );
      if (decision.action === "hold") { skipped.push(`${label}: on hold - ${decision.reason}`); continue; }
      const sendEntry = decision.recipients ? { ...entry, recipient: decision.recipients.join(", ") } : entry;
      const sendFields = decision.fields ?? fields;
      if (!testRun && isSignedInReviewLink(sendEntry.reviewLink)) {
        candidates.push({
          formTitle: wanted.formTitle,
          itemId: wanted.itemId,
          entry: sendEntry,
          referenceNo: String(sendFields[REFERENCE_NO_FIELD] || ""),
          applicantName: resolveApplicantName(sendFields),
          trainingTitle: resolveTrainingTitle(sendFields),
          fields: sendFields,
        });
      } else {
        singles.push({ formTitle: wanted.formTitle, item: { id: wanted.itemId, fields: sendFields }, entry: sendEntry, testRun });
      }
    }

    let sent = 0;
    let failed = 0;
    let summaries = 0;
    for (const single of singles) {
      if (await claimAndDeliver(token, single.formTitle, single.item, single.entry, single.testRun)) sent++;
      else failed++;
    }
    for (const group of groupDigestCandidates(candidates)) {
      if (group.length === 1) {
        const [only] = group;
        if (await claimAndDeliver(token, only.formTitle, { id: only.itemId, fields: only.fields }, only.entry, undefined)) sent++;
        else failed++;
      } else if (await claimAndDeliverDigest(token, group)) {
        summaries++;
        sent += group.length;
      } else {
        failed += group.length;
      }
    }
    return res.status(200).json({ ok: true, sent, failed, summaries, skipped });
  } catch (error) {
    logError("api:workflow-email-cron", "Send selected scheduled emails failed", error);
    return res.status(500).json({ error: "Could not send the selected emails. Please try again." });
  }
}

/**
 * All Submissions → Not answered → Resend, for several ticked rows. Rows whose
 * signed-in step goes to the same people are sent as ONE email listing them
 * all; every other row comes back in `alone` for the browser's ordinary single
 * resend, so its behaviour (link reissue, paper steps, typed addresses) is
 * unchanged. Each bundled row gets its own delivery log line, as a fresh send
 * of that step, so its reminder clock and Overdue chip restart as they would
 * after a single resend. Superuser only, like Send selected now.
 */
async function handleResendUnanswered(req: ApiRequest, res: ApiResponse) {
  const spToken = sharePointTokenFrom(req.headers);
  if (!spToken || !(await isFormBuilderSuperuser(spToken).catch(() => false))) {
    return res.status(403).json({ error: "Only Form Builder superusers can resend requests." });
  }
  const body = req.body as Record<string, unknown>;
  const requested = Array.isArray(body.items) ? body.items.filter(isRecord) : [];
  const items = requested
    .map((item) => ({
      formTitle: typeof item.formTitle === "string" ? item.formTitle.trim() : "",
      itemId: /^\d+$/.test(String(item.itemId ?? "")) ? String(item.itemId) : "",
    }))
    .filter((item) => item.formTitle && item.itemId);
  if (items.length === 0) return res.status(400).json({ error: "Choose at least one request to resend." });
  if (items.length > MAX_SELECTED) return res.status(400).json({ error: `Resend at most ${MAX_SELECTED} at a time.` });

  try {
    const token = await getGraphToken();
    const forms = await queryAllListItems(token, "Master Form");
    const queueForms = new Map<string, QueueForm | null>();
    const queueFormFor = (title: string): QueueForm | null => {
      if (!queueForms.has(title)) {
        const form = forms.find((row) => String(row.fields.Title || "").trim() === title);
        const slug = typeof form?.fields.Slug === "string" ? form.fields.Slug.trim() : "";
        const layerConfig = form ? parseLayerConfig(form.fields.LayerConfig) : null;
        queueForms.set(title, slug && layerConfig ? { title, slug, layerConfig } : null);
      }
      return queueForms.get(title) ?? null;
    };

    type Bundlable = ResendStep & { formTitle: string; itemId: string; fields: Record<string, unknown> };
    const bundlable: Bundlable[] = [];
    const alone: { formTitle: string; itemId: string }[] = [];
    const skipped: string[] = [];
    const routingCache = createPreSendCheckCache(token);

    for (const wanted of items) {
      const label = `${wanted.formTitle} #${wanted.itemId}`;
      const form = queueFormFor(wanted.formTitle);
      const row = form ? await queryListItemById(token, wanted.formTitle, wanted.itemId).catch(() => null) : null;
      const resend = form && row ? bundlableResendStep(form, { id: wanted.itemId, fields: row.fields }) : null;
      if (!row || !resend) { alone.push(wanted); continue; }
      const decision = await preSendDecision(
        token,
        routingCache,
        { formTitle: wanted.formTitle, itemId: wanted.itemId, layer: resend.layer, trigger: "send-now" },
        row.fields,
        joinEmailList(resend.recipients),
      );
      if (decision.action === "hold") { skipped.push(`${label}: on hold - ${decision.reason}`); continue; }
      bundlable.push({
        ...resend,
        recipients: decision.recipients ?? resend.recipients,
        formTitle: wanted.formTitle,
        itemId: wanted.itemId,
        fields: decision.fields ?? row.fields,
      });
    }

    let summaries = 0;
    let bundled = 0;
    let failed = 0;
    const baseUrl = getApplicationBaseUrl();
    const directory = createApprovalDirectoryReader(token);
    for (const group of groupByRecipients(bundlable)) {
      if (group.length === 1) {
        alone.push({ formTitle: group[0].formTitle, itemId: group[0].itemId });
        continue;
      }
      const recipients = group[0].recipients;
      const recipientText = joinEmailList(recipients);
      // Greeted by name only when the email goes to one person.
      const greetingName = recipients.length === 1
        ? await lookupSubmitterName(directory, recipients[0]).catch(() => "")
        : "";
      let delivered = false;
      try {
        await sendGraphEmail(token, buildResendSummaryEmail({
          recipient: recipients.length === 1 ? recipients[0] : recipients,
          greetingName: greetingName || undefined,
          baseUrl,
          lines: group.map((step) => ({
            formTitle: step.formTitle,
            itemId: step.itemId,
            applicantName: step.step.applicantName || resolveApplicantName(step.fields),
            trainingTitle: resolveTrainingTitle(step.fields),
            referenceNo: step.step.referenceNo || String(step.fields[REFERENCE_NO_FIELD] || ""),
            daysWaiting: step.daysWaiting,
            layerType: step.step.layerType,
          })),
        }));
        delivered = true;
        summaries++;
        bundled += group.length;
      } catch (error) {
        failed += group.length;
        logWarn("api:workflow-email-cron", "Bundled resend email failed", {
          count: group.length,
          errorMessage: error instanceof Error ? error.message : String(error),
        });
      }
      const attemptedAt = new Date().toISOString();
      for (const step of group) {
        await persistWorkflowEmailAttempt(
          token,
          { listTitle: step.formTitle, responseItemId: step.itemId, layer: step.layer },
          delivered
            ? { layer: step.layer, recipient: recipientText, status: "sent", attemptedAt, via: "summary", summarySize: group.length }
            : { layer: step.layer, recipient: recipientText, status: "failed", attemptedAt, error: "Email delivery failed", via: "summary", summarySize: group.length },
        ).catch((error) => logWarn("api:workflow-email-cron", "Could not record a bundled resend", {
          formTitle: step.formTitle,
          itemId: step.itemId,
          layer: step.layer,
          errorMessage: error instanceof Error ? error.message : String(error),
        }));
      }
    }
    return res.status(200).json({ ok: true, summaries, bundled, failed, alone, skipped });
  } catch (error) {
    logError("api:workflow-email-cron", "Bundled resend failed", error);
    return res.status(500).json({ error: "Could not resend the selected requests. Please try again." });
  }
}

/** Marks the entry "sending" before anything leaves, counting the attempt. */
async function claimEntry(token: string, formTitle: string, item: ScheduledItem, entry: WorkflowEmailScheduleEntry) {
  const schedule = setWorkflowEmailSchedule(
    parseWorkflowEmailSchedule(item.fields.WorkflowEmailSchedule),
    {
      ...entry,
      status: "sending",
      updatedAt: new Date().toISOString(),
      // Counted at claim time so a row that keeps failing eventually
      // stops being retried, even if the run never gets to record why.
      attempts: (entry.attempts ?? 0) + 1,
    },
  );
  await updateListItemFields(token, formTitle, item.id, {
    WorkflowEmailSchedule: JSON.stringify(schedule),
  });
}

/**
 * Counts a reminder on the step's delivery log before it is sent, read fresh
 * from the row. Counted first, like a delivery attempt, so a run that dies
 * part-way can never remind the same person a third time; the cost is that a
 * reminder whose send then fails is not retried.
 */
async function claimReminder(token: string, formTitle: string, itemId: string, layer: number) {
  const row = await queryListItemById(token, formTitle, itemId);
  await updateListItemFields(token, formTitle, itemId, {
    WorkflowEmailLog: JSON.stringify(recordReminder(row?.fields.WorkflowEmailLog, layer, new Date())),
  });
}

/** A reminder sent on its own: nothing else was due for that person this morning. */
async function claimAndRemind(
  token: string,
  formTitle: string,
  itemId: string,
  due: ReminderDue,
  submittedBy: string,
  baseUrl: string,
  testRun: ReturnType<typeof readTestRunRedirect>,
): Promise<boolean> {
  try {
    await claimReminder(token, formTitle, itemId, due.layer);
    const row = await queryListItemById(token, formTitle, itemId).catch(() => null);
    const message = buildWorkflowReminderEmail({
      due,
      reviewLink: `${baseUrl.replace(/\/$/, "")}${due.step.link}`,
      submittedBy,
      trainingTitle: resolveTrainingTitle(row?.fields),
      submitterName: await lookupSubmitterName(createApprovalDirectoryReader(token), submittedBy),
    });
    await sendGraphEmail(token, testRun ? redirectTestMessage(message, testRun) : message);
    return true;
  } catch (error) {
    logWarn("api:workflow-email-cron", "Workflow reminder failed", {
      formTitle,
      itemId,
      layer: due.layer,
      errorMessage: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/** One submission's own email, as every scheduled email used to be sent. */
async function claimAndDeliver(
  token: string,
  formTitle: string,
  item: ScheduledItem,
  entry: WorkflowEmailScheduleEntry,
  testRun: ReturnType<typeof readTestRunRedirect>,
): Promise<boolean> {
  await claimEntry(token, formTitle, item, entry);
  try {
    // Says who on the email is standing in for the step's own person.
    const standInNote = await standInEmailNote(
      withTestRunStandInFor(createApprovalDirectoryReader(token), item.fields),
      item.fields[`L${entry.layer}_Email`],
      parseValidEmailList(entry.recipient),
      entry.layerType,
    ).catch(() => undefined);
    await deliverWorkflowEmail(
      token,
      buildWorkflowActionEmail({
        formTitle,
        submittedBy: entry.submittedBy,
        responseItemId: item.id,
        layer: entry.layer,
        totalLayers: entry.totalLayers,
        // A fan-out layer stores its whole delivery list in one string;
        // split it back out so Graph gets separate recipients.
        recipient: scheduledRecipients(entry.recipient),
        layerType: entry.layerType,
        // The stored string is posted as it stands, so a link written
        // before approval and evaluation prefixes were split still says
        // `/eval/...` whatever its layer is. Correct it on the way out:
        // the reviewer page refuses a link whose prefix disagrees with
        // the step it opens.
        reviewLink: entry.reviewLink ? withWorkflowRoutePrefix(entry.reviewLink, entry.layerType) : entry.reviewLink,
        referenceNo: String(item.fields[REFERENCE_NO_FIELD] || ""),
        applicantName: resolveApplicantName(item.fields),
        standInNote,
        trainingTitle: resolveTrainingTitle(item.fields),
        submitterName: await lookupSubmitterName(createApprovalDirectoryReader(token), entry.submittedBy),
      }),
      {
        listTitle: formTitle,
        responseItemId: item.id,
        layer: entry.layer,
        testRun,
      },
    );
    return true;
  } catch (error) {
    logWarn("api:workflow-email-cron", "Scheduled workflow email failed", {
      formTitle,
      itemId: item.id,
      layer: entry.layer,
      errorMessage: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/**
 * One summary for several steps due to the same person.
 *
 * Every entry is claimed first, so a run killed mid-way leaves them "sending"
 * and the staleness window retries them, exactly as for a single email. After
 * the one send, each submission's own log and schedule record the delivery, so
 * the row looks the same afterwards as if it had been mailed by itself.
 */
async function claimAndDeliverDigest(
  token: string,
  group: SummaryCandidate[],
): Promise<boolean> {
  for (const candidate of group) {
    if (candidate.reminderDue) {
      // A reminder has no schedule entry to claim; it is counted on the log.
      await claimReminder(token, candidate.formTitle, candidate.itemId, candidate.reminderDue.layer);
    } else {
      await claimEntry(token, candidate.formTitle, { id: candidate.itemId, fields: candidate.fields }, candidate.entry);
    }
  }

  const recipient = scheduledRecipients(group[0].entry.recipient);
  const recipientText = Array.isArray(recipient) ? recipient.join(", ") : recipient;
  let delivered = false;
  try {
    await sendGraphEmail(token, buildWorkflowDigestEmail({ recipient, candidates: group, baseUrl: getApplicationBaseUrl() }));
    delivered = true;
  } catch (error) {
    logWarn("api:workflow-email-cron", "Daily summary email failed", {
      count: group.length,
      errorMessage: error instanceof Error ? error.message : String(error),
    });
  }

  const attemptedAt = new Date().toISOString();
  for (const candidate of group) {
    // A reminder's step was delivered days ago; recording this as its delivery
    // would rewrite that entry and restart its reminder clock.
    if (candidate.reminderDue) continue;
    try {
      await persistWorkflowEmailAttempt(
        token,
        { listTitle: candidate.formTitle, responseItemId: candidate.itemId, layer: candidate.entry.layer },
        delivered
          ? { layer: candidate.entry.layer, recipient: recipientText, status: "sent", attemptedAt, via: "summary", summarySize: group.length }
          : { layer: candidate.entry.layer, recipient: recipientText, status: "failed", attemptedAt, error: "Email delivery failed", via: "summary", summarySize: group.length },
      );
    } catch (error) {
      // The summary has gone; only this row's bookkeeping did not. It stays
      // "sending" and may be included again once that goes stale - a repeat
      // line in tomorrow's summary, never a lost request.
      logWarn("api:workflow-email-cron", "Could not record a daily summary delivery", {
        formTitle: candidate.formTitle,
        itemId: candidate.itemId,
        layer: candidate.entry.layer,
        errorMessage: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return delivered;
}
