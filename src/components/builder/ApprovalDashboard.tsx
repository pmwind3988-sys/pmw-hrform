/**
 * ApprovalDashboard.tsx — Admin view for pending form approvals
 * Route: /admin/submissions (legacy alias: /admin/approvals)
 */
import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { useMsal, useIsAuthenticated } from "@azure/msal-react";
import { InteractionStatus } from "@azure/msal-browser";
import NativeFormView from "../../native/NativeForm";
import { parseForm, type NativeForm } from "../../native/schema";
import { useNativeForm } from "../../native/useNativeForm";
import "../../native/native-form.css";

import { buildSubmissionGroups, instanceState, type FormInstance } from "../../utils/formInstances";
import { listFormInstances } from "../../utils/formInstancesSP";
import { workflowEmailHoldMessage } from "../../utils/workflowEmailHoldMessage";
import { spGet, spPatch, triggerApprovalNotification, getAllFormConfigs, getFormConfigByTitle, submitEvaluationData, updateLayerStatus, ensureWorkflowColumns, getSharePointChoices, getFilteredListChoices } from "../../utils/formBuilderSP";
import { pdfAttachment } from "../../utils/pdfAttachment";
import PublicSubmissionLinkRow from "./PublicSubmissionLinkRow";
import { SignatureCapture } from "../../utils/signatureCapture";
import { createSpClient } from "../../utils/sharepointClient";
import { acquireAccessTokenSilentOrRedirect } from "../../utils/authRecovery";
import ConfirmDialog from "../common/ConfirmDialog";
import PdfPreviewDialog from "../common/PdfPreviewDialog";
import { SP_STATIC } from "../../utils/spConfig";
import { SP_FORM_STATUS, SP_LAYER_STATUS } from "../../utils/statusConstants";
import { enrichSurveyJsonChoices } from "../../utils/surveyChoiceEnrichment";
import { buildRejectedWorkflowPatch } from "../../utils/workflowStatus";
import {
  LIFECYCLE_STAGES,
  isNeedsRoutingStatus,
  lifecycleLabel,
  removeRoutingNoteForLayer,
  resolveLifecycleStage,
} from "../../utils/submissionLifecycle";
import { isTestColumnKnownMissing, setTestColumnKnownMissing } from "../../utils/testColumnProbeCache";
import { absoluteSharePointUrl } from "../../utils/sharePointUrl";
import type { LifecycleStage } from "../../utils/submissionLifecycle";
import SubmissionFilterPanel, { pillSelectSx } from "./SubmissionFilterPanel";
import {
  DEFAULT_PROFILE_KEY,
  EMPTY_SUBMISSION_FILTERS,
  compareVersionsDescending,
  hasActiveFilters,
  recordMatchesFilters,
  type FilterableRecord,
  type FormTypeOption,
  type FormVersionOption,
  type SubmissionFilterState,
} from "../../utils/submissionFilters";
import { fieldsFromResponses, fieldsFromSurveyJson, mergeObservedValues, selectSnapshotFields } from "../../utils/formFieldCatalog";
import type { SchemaSnapshot } from "../../utils/formFieldCatalog";
import { buildSurveyJson } from "../../utils/FormBuilderEngine";
import { formatLayerProgress, getActiveLayers, resolveCurrentLayer, resolveTotalLayerCount } from "./approvalDashboardLayerProgress";
import {
  isRecord,
  previousStepFor,
  resolutionContextFromItem,
  valueToText,
  type PreviousStep,
} from "./workflowChainContext";
import { getSelectedCompany } from "../../utils/companySelection";
import { buildWorkflowReviewLink } from "../../utils/workflowLink";
import { ensureLinkToken } from "../../utils/linkToken";
import { resolveLayerActivatedAt } from "../../utils/layerActivation";
import { getDepartmentApproverLookupConfig } from "../../utils/departmentApproverLookup";
import {
  DirectoryGapError,
  addStandIns,
  resolveLayerAssignee as resolveSharedLayerAssignee,
  type ResolvableLayer,
} from "../../utils/resolveAssignee";
import { forEachSurveyElement } from "../../utils/surveyWalk";
import { createApprovalDirectoryReader, loadApprovalDirectory } from "../../utils/approvalDirectory";
import { isPersonEmail } from "../../utils/directoryHarvest";
import { resolveEvaluationSubmitterRouting } from "../../utils/evaluationSubmitterRouting";
import { calendarDaysBetween, getWorkflowEmailStatus, overdueDays } from "../../utils/workflowEmailLog";
import {
  getScheduledWorkflowEmail,
  isValidFutureScheduleDate,
  rescheduleWorkflowEmail,
  setScheduledWorkflowEmail,
  updateScheduledWorkflowEmailRecipient,
} from "../../utils/workflowEmailSchedule";
import { getWorkflowAssignment, readRoutingChecks, readSubmissionCorrections, setWorkflowAssignmentOverride } from "../../utils/workflowAssignmentData";
import { auditExportHeader, auditExportRow, stepCount } from "../../utils/submissionAuditExport";
import { malaysiaParts } from "../../utils/paperPdf/needsSchedule";
import SubmissionCorrectionsPanel from "./SubmissionCorrectionsPanel";
import { typedAddressAssignment } from "../../utils/typedAddressAssignment";
import {
  inspectLayerRouting as inspectSharedLayerRouting,
  type InspectableLayer,
  type RoutingInspection,
} from "../../utils/routingInspect";
import type { LayerRoutingVerdict } from "../../utils/routingCheck";
import RoutingCheckPanel from "./RoutingCheckPanel";
import ReadOnlySubmissionPreview from "./ReadOnlySubmissionPreview";
import WorkflowAssignmentEditor from "./WorkflowAssignmentEditor";
import LayerRecipientsPanel, { StandInHint } from "./LayerRecipientsPanel";
import type { WorkflowAssignmentSaveInput } from "./WorkflowAssignmentEditor";
import type { LayerConfigSource } from "./approvalDashboardLayerProgress";
import type { LayerConfigItem, ManualBranch, EvaluationLayerConfig, Submission, FormBuilderField } from "../../types";
import LockIcon from "@mui/icons-material/Lock";
import DescriptionIcon from "@mui/icons-material/Description";
import CloseIcon from "@mui/icons-material/Close";
import CheckIcon from "@mui/icons-material/Check";
import DeleteIcon from "@mui/icons-material/Delete";
import ReplayIcon from "@mui/icons-material/Replay";
import { foldOtherAnswers } from "../../utils/surveyOtherAnswers";
import { buildPaperDesignPdf, getVersionSurveyJson, loadPdfData } from "../../utils/submissionPdfData";
import { manualPaperDesign } from "../../utils/paperPdf/paperForms";
import { isLayerActor, joinEmailList, parseValidEmailList, readLayerDeliveryRecipients, writeLayerRecipientFields } from "../../utils/layerRecipients";
import { expandLayerDistributionList } from "../../utils/expandLayerGroup";
import { isTestRow, testRunAssignee } from "../../utils/testRun";
import Box from "@mui/material/Box";
import Chip from "@mui/material/Chip";
import useMediaQuery from "@mui/material/useMediaQuery";
import MenuItem from "@mui/material/MenuItem";
import Select from "@mui/material/Select";
import Checkbox from "@mui/material/Checkbox";
import Button from "@mui/material/Button";
import FileDownloadOutlined from "@mui/icons-material/FileDownloadOutlined";
import { csvRow, downloadCsv } from "../../utils/csv";
import { editorial, si, siType } from "../../theme/editorial";
import Card from "../common/Card";
import PageHeader from "../common/PageHeader";
import PillTabs from "../common/PillTabs";
import PageSkeleton from "../common/PageSkeleton";
import StatusPanel from "../common/StatusPanel";
import { useDashboard } from "../../contexts/DashboardContext";
import SapPanel from "../sap/SapPanel";
import SapFormTree, { type SapFormTreeEntry } from "../sap/SapFormTree";
import SapViewSwitch from "../sap/SapViewSwitch";
import EmailSchedulePanel from "./EmailSchedulePanel";
import RoutingChecksPanel from "./RoutingChecksPanel";
import UnansweredRequestsPanel from "./UnansweredRequestsPanel";
import { compileUnansweredRequests, type UnansweredRequest } from "../../utils/unansweredRequests";
import RecordKeepingPanel from "./RecordKeepingPanel";
import { compileRoutingChecks, type RoutingCheckLine } from "../../utils/routingCheckOverview";
import {
  compileEmailSchedule,
  sendSelectedScheduledEmails,
  resendUnansweredBundled,
  type EmailScheduleEntry,
} from "../../utils/emailScheduleOverview";
import { applyFormTypeChange } from "../../utils/submissionFilters";
const SP_SITE_URL = (import.meta.env.VITE_SP_SITE_URL || "").replace(/\/$/, "");
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CONFIGURED_SENDER_EMAIL = (
  import.meta.env.VITE_HR_FORM_EMAIL_FROM_ADDRESS ||
  import.meta.env.VITE_EMAIL_FROM_ADDRESS ||
  ""
).trim().toLowerCase();
// Paper/manual sentinel mailbox — a layer assigned to this address is handled on
// paper (no online reviewer). Kept separate from the email "from" mailbox above.
const CONFIGURED_MANUAL_PAPER_EMAIL = (
  import.meta.env.VITE_HR_FORM_MANUAL_PAPER_ADDRESS || ""
).trim().toLowerCase();
const SUBMISSIONS_PER_PAGE = 12;
/** Desktop list columns: submission | submitted by | version & layer | status | actions. */
const TABLE_MIN_WIDTH = 752;
type ListSort = "newest" | "oldest" | "az" | "za";
const LIST_SORT_LABELS: Record<ListSort, string> = {
  newest: "Newest first",
  oldest: "Oldest first",
  az: "A–Z (form name)",
  za: "Z–A (form name)",
};
function submittedTime(item: Pick<PendingItem, "SubmittedAt">): number {
  return item.SubmittedAt ? new Date(item.SubmittedAt).getTime() || 0 : 0;
}
// The first column is the tick box for bulk actions.
const LIST_COLUMNS = "32px minmax(0,2fr) minmax(0,1.3fr) minmax(0,1fr) minmax(0,1.3fr) 96px";

// SharePoint answers a list query with ONE page and a link to the next, so a
// query that reads only the response is capped at whatever `$top` asked for.
// This screen asked for 100 per list, which quietly dropped every submission
// older than the newest hundred — pending items included, which is how rows
// that were still waiting for an approver disappeared from the queue. Every
// list read below now walks the pages to the end of the list.
const SP_PAGE_SIZE = 500;
// 40 * 500 = 20,000 rows per list before we stop asking.
const SP_PAGE_SAFETY_CAP = 40;

async function spGetAll<T = unknown>(token: string, url: string): Promise<{ value: T[] }> {
  const value: T[] = [];
  let nextUrl: string | null = url;
  for (let page = 0; nextUrl && page < SP_PAGE_SAFETY_CAP; page += 1) {
    const data = (await spGet(token, nextUrl)) as { value?: T[]; "odata.nextLink"?: string };
    if (data.value?.length) value.push(...data.value);
    nextUrl = data["odata.nextLink"] || null;
  }
  return { value };
}
// The real assignee addresses stay in the layer columns on a test run — a
// production approver who reaches the row must not action a rehearsal.
const TEST_RUN_ACTION_BLOCKED_MESSAGE = 'This is a test run. Turn on "Show test runs" to act on it.';

// Theme
const C = {
  purple: editorial.pmwBlue,
  purpleLight: editorial.pmwBlueDark,
  purplePale: editorial.blueSoft,
  purpleMid: editorial.sky,
  bg: editorial.paperSoft,
  cardBg: editorial.white,
  border: editorial.border,
  textPrimary: editorial.ink,
  textSecond: editorial.muted,
  textMuted: editorial.softMuted,
  green: editorial.success,
  greenPale: editorial.successSoft,
  greenBorder: editorial.successFill,
  red: editorial.error,
  redPale: editorial.errorSoft,
  amber: editorial.accentText,
  amberPale: editorial.accentSoft,
};

interface PendingItem {
  Id: number;
  Title: string;
  SubmittedBy: string;
  SubmittedAt: string;
  Status: string;
  CurrentApprovalLayer: number;
  FormVersion: string;
  PublishKey?: string;
  RawJSON: string;
  CurrentLayer?: number;
  FormStatus?: string;
  L1_Status?: string;
  PdfUrl?: string;
  EvaluationData?: string;
  WorkflowEmailLog?: string;
  WorkflowEmailSchedule?: string;
  WorkflowAssignmentData?: string;
  SelectedBranch?: string;
  totalLayers?: number;
  /** Training title captured inside the submission (form field, not the form name). */
  trainingTitle?: string;
  /** Raw L{n}_Status by layer number, loaded via a tolerant tier query. */
  layerStatuses?: Record<number, string>;
  /** Tolerant reading via `isTestRow` — see `../../utils/testRun`. */
  IsTest?: string | boolean;
}

/**
 * How many L{n}_Status columns the list query asks for. Matches the builder's
 * default of five layer slots; forms with more layers still resolve correctly
 * to pending / in review, they just cannot report manual paper past layer 5.
 */
const MAX_TRACKED_LAYERS = 5;

interface WorkflowEmailAttachment {
  name: string;
  contentType: string;
  contentBytes: string;
}

function getPendingItemKey(item: Pick<PendingItem, "Title" | "Id">): string {
  return `${item.Title}::${item.Id}`;
}

function getVersionLayerMapKey(formTitle: string, formVersion: string, publishKey?: string): string {
  return `${formTitle}__${formVersion}__${publishKey || ""}`;
}


interface FormConfig {
  Title: string;
  NumberOfApprovalLayer?: number;
  FormID?: string;
  LayerConfig?: string;
  [key: string]: unknown;
}

// ── PDF Helper ─────────────────────────────────────────────────────────────

// ── Paper evaluation toggle ───────────────────────────────────────────────

/** The last person who held a layer online, from its reassignment history. */
function previousOnlineEmail(rawAssignments: unknown, layerNumber: number): string {
  const entry = getWorkflowAssignment(rawAssignments, layerNumber);
  const candidates = [entry?.email, ...[...(entry?.history ?? [])].reverse().map((h) => h.email)].map((e) => valueToText(e).toLowerCase());
  return candidates.find((e) => e && e !== CONFIGURED_MANUAL_PAPER_EMAIL && e !== PAPER_TOGGLE_MAILBOX) ?? "";
}

/**
 * "Handled on paper" for the step a submission is waiting on. On sends the
 * paper notice and its printable PDF; off asks who should do it online instead,
 * because the paper mailbox cannot open a review link.
 */
function PaperEvaluationToggle({
  layerType,
  onPaper,
  paperMailbox,
  previousOnlineEmail: suggested,
  busy,
  onToggle,
}: {
  layerType: "approval" | "evaluation";
  onPaper: boolean;
  paperMailbox: string;
  previousOnlineEmail: string;
  busy: boolean;
  onToggle: (toPaper: boolean, onlineEmail?: string) => void;
}) {
  const [choosingOnline, setChoosingOnline] = useState(false);
  const [onlineEmail, setOnlineEmail] = useState(suggested);
  const noun = layerType === "evaluation" ? "evaluation" : "approval";
  // Taking a step off paper never needs the mailbox; only sending one there does.
  const unavailable = !paperMailbox && !onPaper
    ? "No paper or sending mailbox is configured, so steps cannot be sent to paper."
    : "";
  const flip = () => {
    if (busy || unavailable) return;
    if (onPaper) setChoosingOnline((open) => !open);
    else onToggle(true);
  };
  return (
    <div style={{ marginTop: 12, padding: 14, borderRadius: si.radiusSm, background: C.amberPale }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
        <div>
          <div style={{ fontSize: 12.5, fontWeight: 700, color: C.textPrimary }}>Paper {noun}</div>
          <div style={{ fontSize: 11.5, color: C.textSecond, marginTop: 3 }}>
            {onPaper
              ? `This step is handled on paper. The printable form was sent to ${paperMailbox || "the paper mailbox"}.`
              : `This step is done online. Turn on to handle it on paper and email the printable form to ${paperMailbox || "the paper mailbox"}.`}
          </div>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={onPaper}
          aria-label={`Paper ${noun}`}
          onClick={flip}
          disabled={busy || Boolean(unavailable)}
          style={{
            flexShrink: 0, width: 46, height: 26, borderRadius: 999, border: "none", padding: 3,
            background: onPaper ? C.purple : C.border, cursor: busy || unavailable ? "not-allowed" : "pointer",
            opacity: busy || unavailable ? 0.55 : 1, display: "flex", justifyContent: onPaper ? "flex-end" : "flex-start",
          }}
        >
          <span aria-hidden style={{ width: 20, height: 20, borderRadius: "50%", background: editorial.white, display: "block" }} />
        </button>
      </div>
      {unavailable ? <div style={{ fontSize: 11, color: C.textMuted, marginTop: 6 }}>{unavailable}</div> : null}
      {onPaper && choosingOnline && (
        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginTop: 10 }}>
          <input
            type="email"
            value={onlineEmail}
            onChange={(event) => setOnlineEmail(event.target.value)}
            placeholder="evaluator@example.com"
            aria-label={`Who does the ${noun} online`}
            style={{ flex: "1 1 220px", minWidth: 190, padding: "7px 12px", borderRadius: 999, border: "none", fontSize: 12, background: editorial.white }}
          />
          <button
            type="button"
            onClick={() => onToggle(false, onlineEmail)}
            disabled={busy || !EMAIL_RE.test(onlineEmail.trim())}
            style={{
              padding: "7px 14px", borderRadius: 999, border: "none", background: C.purple, color: editorial.white,
              fontSize: 11.5, fontWeight: 700,
              cursor: busy || !EMAIL_RE.test(onlineEmail.trim()) ? "not-allowed" : "pointer",
              opacity: busy || !EMAIL_RE.test(onlineEmail.trim()) ? 0.55 : 1,
            }}
          >
            Move online and email them
          </button>
          <div style={{ flexBasis: "100%", fontSize: 11, color: C.textMuted }}>
            They get the {noun} link now. Anyone the step was shared with before loses access.
          </div>
        </div>
      )}
    </div>
  );
}

// ── Status helpers ─────────────────────────────────────────────────────────
function getItemStatus(item: PendingItem): "pending" | "approved" | "rejected" {
  const s = (item.FormStatus || item.Status || "").toLowerCase();
  if (s.includes("reject") || s === "rejected") return "rejected";
  if (s === "approved" || s.includes("approved") || s === "completed" || s === "fully approved" || s.includes("confirmed")) return "approved";
  if (s === "submitted" || s === "in review" || s === "pending" || s === "") return "pending";
  return "pending";
}

function getItemLifecycleStage(item: PendingItem): LifecycleStage {
  const currentLayerNumber = Math.max(item.CurrentLayer || 0, item.CurrentApprovalLayer || 0);
  return resolveLifecycleStage({
    formStatus: item.FormStatus,
    status: item.Status,
    currentLayerStatus: currentLayerNumber > 0 ? item.layerStatuses?.[currentLayerNumber] : undefined,
  });
}

/**
 * Days the current step's request has gone unanswered, once that is overdue
 * (the daily run has sent its last reminder). Only for a step that is still
 * open: a decided, parked or not-yet-emailed step is never overdue.
 */
function itemOverdueDays(item: PendingItem): number | null {
  if (getItemStatus(item) !== "pending") return null;
  const layerNumber = Math.max(item.CurrentLayer || 0, item.CurrentApprovalLayer || 0);
  if (!layerNumber) return null;
  const layerStatus = String(item.layerStatuses?.[layerNumber] ?? "").toLowerCase();
  if (/approved|rejected|completed|confirmed|manual|needs routing/.test(layerStatus)) return null;
  return overdueDays(getWorkflowEmailStatus(item.WorkflowEmailLog, layerNumber));
}

/** Manual-branch forms are parked at CurrentLayer 0 until an admin picks a branch. */
function needsBranchPick(item: PendingItem): boolean {
  return (item.CurrentLayer ?? 0) === 0 && !(item.SelectedBranch ?? "").trim();
}

// Training title = the value captured in the submission's `trainingTitle` form
// field (NOT the form/list name). This is the primary, user-facing way to
// categorise submissions.
const TRAINING_TITLE_FIELD = "trainingTitle";
function getItemTrainingTitle(item: PendingItem): string {
  return (item.trainingTitle || "").trim();
}

// Published profile (PublishKey) the submission was sent under. Empty on legacy
// records that predate the profile column — grouped as the default profile.
// Profile is developer-reference metadata only, not a user-facing category.
function getItemProfileKey(item: PendingItem): string {
  return (item.PublishKey || "").trim();
}

function getItemDisplayStatus(item: PendingItem): string {
  const s = item.FormStatus || item.Status || "";
  if (!s) return "Pending";
  return s;
}

function formatDateTime(d: string | undefined | null): string {
  if (!d) return "N/A";
  try {
    const dt = new Date(d);
    return dt.toLocaleString("en-MY", {
      year: "numeric", month: "short", day: "numeric",
      hour: "2-digit", minute: "2-digit", hour12: true,
    }).replace(/\b(am|pm)\b/gi, m => m.toUpperCase());
  } catch {
    return d;
  }
}

function toDateTimeLocalValue(date: Date): string {
  const offsetMs = date.getTimezoneOffset() * 60_000;
  return new Date(date.getTime() - offsetMs).toISOString().slice(0, 16);
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const value = typeof reader.result === "string" ? reader.result : "";
      const commaIndex = value.indexOf(",");
      resolve(commaIndex >= 0 ? value.slice(commaIndex + 1) : value);
    };
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read generated PDF."));
    reader.readAsDataURL(blob);
  });
}

function safePdfFileName(title: string, id: number): string {
  const safeTitle = title.replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 80) || "manual-workflow";
  return `${safeTitle}_submission_${id}_manual.pdf`;
}

function isManualPaperWorkflowStatus(value: unknown): boolean {
  const normalized = String(value || "").trim().toLowerCase();
  return normalized === "manual evaluation required" || normalized === "manual approval required";
}

function toAbsoluteSharePointUrl(url: string): string {
  if (!url || url.startsWith("http") || url.startsWith("data:")) return url;
  if (!url.startsWith("/")) return url;
  try {
    return `${new URL(SP_SITE_URL).origin}${url}`;
  } catch {
    return url;
  }
}


function parseMaybeJsonValue(value: string): unknown | null {
  const trimmed = value.trim();
  if (!trimmed || (!trimmed.startsWith("{") && !trimmed.startsWith("["))) return null;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return null;
  }
}

function splitSharePointUrlFieldValue(value: string): string {
  const trimmed = value.trim();
  const separatorIndex = trimmed.search(/,\s+/);
  if (separatorIndex === -1) return trimmed;
  return trimmed.slice(0, separatorIndex).trim();
}

function extractImageUrl(value: unknown): string {
  if (typeof value === "string") {
    const parsed = parseMaybeJsonValue(value);
    if (parsed !== null) return extractImageUrl(parsed) || value;
    return toAbsoluteSharePointUrl(splitSharePointUrlFieldValue(value));
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      const url = extractImageUrl(entry);
      if (url) return url;
    }
    return "";
  }
  if (!isRecord(value)) return "";
  for (const key of ["Url", "url", "webUrl", "WebUrl", "LinkingUrl", "linkingUrl", "serverRelativeUrl", "ServerRelativeUrl"]) {
    const next = value[key];
    if (typeof next === "string" && next.trim()) return toAbsoluteSharePointUrl(splitSharePointUrlFieldValue(next));
  }
  const serverUrl = value.serverUrl || value.ServerUrl;
  const relativeUrl = value.serverRelativeUrl || value.ServerRelativeUrl;
  if (typeof serverUrl === "string" && typeof relativeUrl === "string") {
    return `${serverUrl.replace(/\/$/, "")}${relativeUrl}`;
  }
  return "";
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function normalizeDateInputValue(value: unknown, inputType: string): unknown {
  const text = valueToText(value);
  if (!text) return value;
  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) return text;

  if (inputType === "date") {
    return `${parsed.getFullYear()}-${pad2(parsed.getMonth() + 1)}-${pad2(parsed.getDate())}`;
  }
  if (inputType === "time") {
    return `${pad2(parsed.getHours())}:${pad2(parsed.getMinutes())}`;
  }
  if (inputType === "datetime-local") {
    return `${parsed.getFullYear()}-${pad2(parsed.getMonth() + 1)}-${pad2(parsed.getDate())}T${pad2(parsed.getHours())}:${pad2(parsed.getMinutes())}`;
  }
  return text;
}

function walkSurveyElements(surveyJson: unknown, visit: (element: Record<string, unknown>) => void): void {
  const root = isRecord(surveyJson) && isRecord(surveyJson.surveyJson) ? surveyJson.surveyJson : surveyJson;
  const pages = isRecord(root) && Array.isArray(root.pages) ? root.pages : [];
  const walk = (elements: unknown): void => {
    if (!Array.isArray(elements)) return;
    for (const element of elements) {
      if (!isRecord(element)) continue;
      visit(element);
      walk(element.elements);
      walk(element.templateElements);
    }
  };
  for (const page of pages) {
    if (isRecord(page)) walk(page.elements);
  }
}

function normalizeResponseDataForSurvey(
  surveyJson: unknown,
  data: Record<string, unknown>,
): Record<string, unknown> {
  const normalized = { ...data };
  walkSurveyElements(surveyJson, (element) => {
    const name = typeof element.name === "string" ? element.name : "";
    if (!name || !(name in normalized)) return;
    const type = typeof element.type === "string" ? element.type : "";
    const inputType = typeof element.inputType === "string" ? element.inputType : "";

    if (type === "signaturepad") {
      normalized[name] = extractImageUrl(normalized[name]);
      return;
    }
    if (type === "text" && ["date", "datetime-local", "time"].includes(inputType)) {
      normalized[name] = normalizeDateInputValue(normalized[name], inputType);
    }
  });
  return normalized;
}

function buildEvaluationSurveyJson(elements: Record<string, unknown>[]): Record<string, unknown> {
  const mapped = buildSurveyJson(elements as unknown as FormBuilderField[], {
    title: "Evaluation",
    titleLocation: "hidden",
    showQuestionNumbers: "off",
  }) as unknown as Record<string, unknown>;
  return {
    ...mapped,
    showNavigationButtons: false,
    showQuestionNumbers: "off",
    titleLocation: "hidden",
  };
}

// Where the "Paper evaluation" switch sends a step. A submitter routing rule
// marked "send to paper" delivers to the sending mailbox, so with no dedicated
// paper mailbox configured that is where paper steps already go.
const PAPER_TOGGLE_MAILBOX = CONFIGURED_MANUAL_PAPER_EMAIL || CONFIGURED_SENDER_EMAIL;
function normalizeEmailAddress(value: unknown): string {
  return valueToText(value).toLowerCase();
}

/** Shown when an address is typed for a step that is still waiting for routing. */
const PARKED_STEP_ADDRESS_MESSAGE =
  "This step is on hold until someone is named for it. Use Reconfigure this submission to name the person; the email goes out then.";

function manualPaperStatusForLayer(layer: LayerConfigItem): string {
  return layer.type === "evaluation" ? "Manual Evaluation Required" : "Manual Approval Required";
}

function shouldUseManualPaperForSender(layer: LayerConfigItem, email: string): boolean {
  return layer.manualPaperWhenSenderEmail !== false &&
    !!CONFIGURED_MANUAL_PAPER_EMAIL &&
    email.trim().toLowerCase() === CONFIGURED_MANUAL_PAPER_EMAIL;
}

async function resolveDepartmentApproverEmail(
  token: string,
  layer: LayerConfigItem,
  submittedData: Record<string, unknown>,
): Promise<{ email: string; name: string }> {
  if (layer.assignee.type !== "department-approver") return { email: "", name: "" };

  const layerLabel = layer.title || `Layer ${layer.layerNumber}`;
  const departmentField = layer.assignee.value.trim();
  const department = valueToText(submittedData[departmentField]);
  if (!departmentField) {
    throw new Error(`${layerLabel} needs a department field before the workflow can start.`);
  }
  if (!department) {
    throw new DirectoryGapError(`${layerLabel} has no department to look an approver up with.`);
  }

  const config = getDepartmentApproverLookupConfig(layer.assignee);
  const params = new URLSearchParams();
  const filters = [`${config.departmentColumn} eq '${department.replace(/'/g, "''")}'`];
  if (config.roleColumn && config.roleValue) {
    filters.push(`${config.roleColumn} eq '${config.roleValue.replace(/'/g, "''")}'`);
  }
  params.set("$filter", filters.join(" and "));
  params.set("$select", [config.departmentColumn, config.emailColumn, config.nameColumn].join(","));
  params.set("$top", "2");

  // A directory that cannot be read is a directory with no answer: park, so a
  // missing list or a transient SharePoint failure never costs somebody their form.
  let data: { value?: Record<string, unknown>[] };
  try {
    data = await spGet(
      token,
      `${SP_SITE_URL}/_api/web/lists/getbytitle('${encodeURIComponent(config.listName)}')/items?${params.toString()}`,
    ) as { value?: Record<string, unknown>[] };
  } catch (error) {
    throw new DirectoryGapError(
      `${layerLabel} could not read the "${config.listName}" list: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const matches = data.value ?? [];
  if (matches.length === 0) {
    throw new DirectoryGapError(`${layerLabel} could not find ${config.roleValue || "an approver"} for department "${department}".`);
  }
  if (matches.length > 1) {
    throw new DirectoryGapError(`${layerLabel} found more than one ${config.roleValue || "approver"} for department "${department}".`);
  }

  const email = valueToText(matches[0][config.emailColumn]);
  if (!EMAIL_RE.test(email)) {
    throw new DirectoryGapError(`${layerLabel} found an invalid approver email for department "${department}".`);
  }
  return {
    email,
    name: valueToText(matches[0][config.nameColumn]),
  };
}

/**
 * Resolves who may act on a layer. `email` is the primary written to
 * `L{n}_Email`; `emails` is the full any-one-of set, which is longer than one
 * entry for a shared layer or an expanded distribution list.
 */
async function resolveLayerAssigneeEmail(
  token: string,
  layer: LayerConfigItem,
  submittedData: Record<string, unknown>,
  formSlug: string,
  previousStep?: PreviousStep,
  layerConfig?: unknown,
): Promise<{ email: string; emails: string[]; error?: string; parked?: { reason: string }; explanation?: string }> {
  // A test run's steps all belong to the tester, as they did at submission.
  const tester = testRunAssignee(submittedData);
  if (tester) return { email: tester, emails: [tester], explanation: "Test run: every step goes to the tester." };
  const directory = createApprovalDirectoryReader(token, { layerConfig });
  return resolveSharedLayerAssignee(
    layer as ResolvableLayer,
    submittedData,
    {
      lookupDepartmentApprover: (target, data) =>
        resolveDepartmentApproverEmail(token, target as unknown as LayerConfigItem, data),
      expandDistributionList: (target) => expandLayerDistributionList(formSlug, target.layerNumber),
      lookupPerson: directory.lookupPerson,
      lookupSwitchedOff: directory.lookupSwitchedOff,
      lookupSubject: directory.lookupSubject,
      lookupRoleHolder: directory.lookupRoleHolder,
    },
    {
      // The dashboard shows what was configured even when it is unusable, and
      // flags any resolved value that is not an address — it is the surface where
      // an admin fixes routing, so a bad value has to be visible rather than blank.
      keepInvalidDistributionListAddress: true,
      rejectNonEmailAlways: true,
      context: resolutionContextFromItem(submittedData, layer.layerNumber, previousStep),
    },
  );
}

/**
 * `primary` and everyone their Approval Directory row says may act on their
 * behalf (a PA). A layer handed to someone new takes the new person's stand-ins,
 * never the old one's: a PA who acted for the previous approver has no business
 * deciding for the next. Nobody listed, or no directory: just `primary`.
 */
async function withDirectoryStandIns(token: string, primary: string): Promise<string[]> {
  const resolved = await addStandIns(
    { email: primary, name: "", emails: [primary] },
    "user",
    { lookupPerson: createApprovalDirectoryReader(token).lookupPerson },
  );
  return resolved.emails;
}

function getNextWorkflowLayer(layers: LayerConfigItem[] | null | undefined, currentLayerNumber: number): LayerConfigItem | undefined {
  if (!layers?.length) return undefined;
  const sorted = [...layers].sort((a, b) => a.layerNumber - b.layerNumber);
  const currentIndex = sorted.findIndex((layer) => layer.layerNumber === currentLayerNumber);
  if (currentIndex === -1) {
    return sorted.find((layer) => layer.layerNumber > currentLayerNumber);
  }
  return sorted[currentIndex + 1];
}

/** Check if the current layer (based on selectedItem's CurrentLayer) already has a terminal status */
function isCurrentLayerTerminal(item: PendingItem, completedLayers: Record<number, { status: string }>): boolean {
  const clNum = Math.max(item.CurrentLayer || 0, item.CurrentApprovalLayer || 0) || 1;
  const clStatus = completedLayers[clNum]?.status || "";
  return ["Confirmed", "Approved", "Rejected", "Cancelled", "Skipped"].includes(clStatus);
}

function isTerminalWorkflowStatus(status: unknown): boolean {
  const normalized = valueToText(status).toLowerCase().replace(/[\s_-]/g, "");
  return ["approved", "confirmed", "rejected", "cancelled", "skipped", "completed", "fullyapproved"].includes(normalized) || normalized.includes("reject");
}

async function assertSubmissionLayerCanAct(token: string, item: PendingItem, layerNumber: number): Promise<Record<string, unknown>> {
  const latest = await spGet(
    token,
    `${SP_SITE_URL}/_api/web/lists/getbytitle('${encodeURIComponent(item.Title)}')/items(${item.Id})?$select=Id,Status,FormStatus,CurrentLayer,CurrentApprovalLayer,L${layerNumber}_Status`
  ) as Record<string, unknown>;
  const latestCurrentLayer = Number(latest.CurrentLayer || latest.CurrentApprovalLayer || 0);

  if (isTerminalWorkflowStatus(latest.FormStatus || latest.Status) || isTerminalWorkflowStatus(latest[`L${layerNumber}_Status`])) {
    throw new Error("This layer has already been completed. Refresh submissions to see the latest status.");
  }
  if (latestCurrentLayer && latestCurrentLayer !== layerNumber) {
    throw new Error("This submission has moved to another layer and cannot be acted on here.");
  }

  return latest;
}

export default function ApprovalDashboard() {
  const { instance, accounts, inProgress } = useMsal();
  const isAuthenticated = useIsAuthenticated();

  useEffect(() => { document.title = "Submissions — PMW HR Form"; }, []);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [token, setToken] = useState<string | null>(null);
  const [pendingItems, setPendingItems] = useState<PendingItem[]>([]);
  const [selectedItem, setSelectedItem] = useState<PendingItem | null>(null);
  const [surveyJson, setSurveyJson] = useState<unknown>(null);
  const [responseData, setResponseData] = useState<Record<string, unknown> | null>(null);
  /** The opened submission's `L{n}_*` columns: who each step went to, who decided. */
  const [layerFields, setLayerFields] = useState<Record<string, unknown>>({});
  const [formConfig, setFormConfig] = useState<FormConfig | null>(null);
  // Needed to expand a distribution-list assignee: the server looks the address
  // up on the published layer config rather than trusting one sent from here.
  const currentFormSlug = () => valueToText(formConfig?.Slug);
  const [actionLoading, setActionLoading] = useState(false);
  const [showRejectDialog, setShowRejectDialog] = useState(false);
  const [rejectionReason, setRejectionReason] = useState("");
  const [stageFilter, setStageFilter] = useState<LifecycleStage>("pending");
  // One filter model, shared with the dashboard. The lifecycle tabs below own the
  // stage instead of `filters.stage`, so the tab counts can ignore it.
  // Arriving from Available forms with ?form=<title> opens on that form.
  const [filters, setFilters] = useState<SubmissionFilterState>(() => {
    const form = new URLSearchParams(window.location.search).get("form")?.trim();
    return form ? { ...EMPTY_SUBMISSION_FILTERS, formType: form } : EMPTY_SUBMISSION_FILTERS;
  });
  const { listMetaMap } = useDashboard();
  // The published cuts of each form, keyed by form title. Held per version+profile
  // rather than merged, so narrowing to one version narrows its questions too.
  const [formSchemaSnapshots, setFormSchemaSnapshots] = useState<Record<string, SchemaSnapshot[]>>({});
  // Submitted answers per form type, loaded on demand — see the effect below.
  const [answersByForm, setAnswersByForm] = useState<Record<string, Record<number, Record<string, unknown>>>>({});
  const [answersLoading, setAnswersLoading] = useState(false);
  const [workflowTypeFilter, setWorkflowTypeFilter] = useState<"all" | "approval" | "evaluation">("all");
  const [listPage, setListPage] = useState(1);
  const [listSort, setListSort] = useState<ListSort>("newest");
  /** Wide enough for the list to read as a table beside the detail panel. */
  const isWide = useMediaQuery("(min-width:1100px)");
  /** Each form's grouping field, from Master Form. "" or absent means no grouping. */
  const [groupByFieldByForm, setGroupByFieldByForm] = useState<Record<string, string>>({});
  const [formInstances, setFormInstances] = useState<FormInstance[]>([]);
  /** null = showing the group index; a string = drilled into that group. */
  const [selectedGroup, setSelectedGroup] = useState<string | null>(null);
  const [isAdmin, setIsAdmin] = useState(false);
  const [isSuperuser, setIsSuperuser] = useState(false);
  /** The compiled email schedule, shown in place of the three panes. */
  const [showEmailSchedule, setShowEmailSchedule] = useState(false);
  const [showRoutingChecks, setShowRoutingChecks] = useState(false);
  const [showRecordKeeping, setShowRecordKeeping] = useState(false);
  const [showUnanswered, setShowUnanswered] = useState(false);
  const [unansweredProgress, setUnansweredProgress] = useState("");
  const [adminChecked, setAdminChecked] = useState(false);
  const [itemCurrentTypes, setItemCurrentTypes] = useState<Record<string, "approval" | "evaluation">>({});
  const formLayerConfigsRef = useRef<Record<string, LayerConfigSource>>({});
  const itemLayerConfigsRef = useRef<Record<string, LayerConfigSource>>({});
  const [needsBranchSelection, setNeedsBranchSelection] = useState(false);
  const [availableBranches, setAvailableBranches] = useState<ManualBranch[]>([]);
  const [branchLoading, setBranchLoading] = useState(false);
  const [pdfPreview, setPdfPreview] = useState<{ url: string; filename: string; item?: PendingItem } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<PendingItem | null>(null);
  const [deleteLoading, setDeleteLoading] = useState(false);
  // Ticked rows, by item key. Kept across pages and filters on purpose, so a
  // selection can be built up; only rows still in the filtered list are acted on.
  const [checkedKeys, setCheckedKeys] = useState<Set<string>>(() => new Set());
  const [bulkProgress, setBulkProgress] = useState<{ label: string; done: number; total: number } | null>(null);
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);
  const [resendingItemKey, setResendingItemKey] = useState("");
  const [emailNotice, setEmailNotice] = useState("");
  const [customEmailDate, setCustomEmailDate] = useState("");
  const [manualEmailRecipient, setManualEmailRecipient] = useState("");
  const [scheduleSaving, setScheduleSaving] = useState(false);
  const [assignmentSaving, setAssignmentSaving] = useState(false);
  const [routingVerdicts, setRoutingVerdicts] = useState<LayerRoutingVerdict[] | null>(null);
  const [routingChecking, setRoutingChecking] = useState(false);
  const [routingFixingLayer, setRoutingFixingLayer] = useState(0);
  // Results belong to one submission; opening another starts from "not checked".
  useEffect(() => { setRoutingVerdicts(null); }, [selectedItem?.Title, selectedItem?.Id]);
  const [selectedActiveLayers, setSelectedActiveLayers] = useState<LayerConfigItem[]>([]);
  const [pdfRegeneratingItemKey, setPdfRegeneratingItemKey] = useState("");
  const [currentLayerType, setCurrentLayerType] = useState<"approval" | "evaluation" | null>(null);
  const [currentLayerConfig, setCurrentLayerConfig] = useState<LayerConfigItem | null>(null);
  const [approvalSignature, setApprovalSignature] = useState<string | null>(null);
  // The questions the current evaluation layer asks, as a native document.
  // Held as state rather than derived, because the layer it belongs to is
  // resolved asynchronously when a submission is opened.
  const [evalForm, setEvalForm] = useState<NativeForm | null>(null);
  const placeholderForm = useMemo(() => parseForm(null), []);
  const evalRuntime = useNativeForm(evalForm ?? placeholderForm);
  // An approval layer asks nothing, so it is ready as soon as it opens; an
  // evaluation layer is ready once every required question has an answer.
  const evalValid = evalForm === null || evalRuntime.answered >= evalRuntime.required;
  const [actionSuccess, setActionSuccess] = useState<{
    type: "approved" | "rejected" | "confirmed";
    message: string;
    pdfUrl?: string;
  } | null>(null);
  const [completedLayers, setCompletedLayers] = useState<Record<number, { status: string; email?: string; signedAt?: string; rejection?: string; signature?: string; type?: string }>>({});
  const [selectedLayerAccess, setSelectedLayerAccess] = useState<{
    allowed: boolean;
    assignedEmail: string;
    currentLayerNumber: number;
    override: boolean;
  } | null>(null);


  /**
   * The submitted answers, fetched only once a form type is chosen.
   *
   * The list queries above select a fixed set of workflow columns, so the answers
   * are simply not in `pendingItems` — a field condition matched against them
   * would quietly return nothing. They are also the one thing here that is
   * per-form rather than per-workflow, so loading them up front would mean an
   * all-columns read of every response list on every visit. Deferring it to the
   * moment an admin scopes to a form keeps the page's first paint unchanged.
   */
  useEffect(() => {
    const formType = filters.formType;
    if (!formType || !token || answersByForm[formType]) return;
    let cancelled = false;
    setAnswersLoading(true);
    (async () => {
      let rows: Record<string, unknown>[] = [];
      try {
        // No $select: the answer columns differ per form, and naming one that
        // does not exist makes SharePoint fail the whole request.
        const res = await spGetAll(token,
          `${SP_SITE_URL}/_api/web/lists/getbytitle('${encodeURIComponent(formType)}')/items?$orderby=Created desc&$top=${SP_PAGE_SIZE}`
        ) as { value?: Record<string, unknown>[] };
        rows = res.value ?? [];
      } catch {
        // Leave an empty map behind so this is not retried on every keystroke.
      }
      if (cancelled) return;
      const map: Record<number, Record<string, unknown>> = {};
      for (const row of rows) {
        const id = Number(row.Id);
        if (Number.isFinite(id)) map[id] = row;
      }
      setAnswersByForm((prev) => ({ ...prev, [formType]: map }));
      setAnswersLoading(false);
    })();
    // Switching form mid-flight abandons the response above, so the flag is
    // cleared here too — otherwise the picker stays stuck on "loading".
    return () => { cancelled = true; setAnswersLoading(false); };
  }, [filters.formType, token, answersByForm]);

  const answersReady = !!filters.formType && !!answersByForm[filters.formType];

  const itemAnswers = useMemo(() => {
    const map = new Map<string, Record<string, unknown>>();
    const forForm = filters.formType ? answersByForm[filters.formType] : undefined;
    if (!forForm) return map;
    for (const item of pendingItems) {
      if (item.Title !== filters.formType) continue;
      const row = forForm[item.Id];
      if (row) map.set(getPendingItemKey(item), row);
    }
    return map;
  }, [pendingItems, filters.formType, answersByForm]);

  const toFilterRecord = useCallback((item: PendingItem): FilterableRecord => ({
    formType: item.Title,
    profileKey: getItemProfileKey(item) || DEFAULT_PROFILE_KEY,
    formVersion: (item.FormVersion || "").trim(),
    stage: getItemLifecycleStage(item),
    submittedAt: item.SubmittedAt,
    searchTexts: [item.Title, String(item.Id), getItemTrainingTitle(item)],
    submitterTexts: [item.SubmittedBy],
    data: itemAnswers.get(getPendingItemKey(item)) ?? {},
    isTest: isTestRow(item as unknown as Record<string, unknown>),
  }), [itemAnswers]);

  // Everything except the lifecycle stage, which the tabs own — their counts have
  // to be computed over the items the other filters leave standing.
  const baseFilteredItems = useMemo(() => {
    // Hold the field conditions back until the answers land, so the list does not
    // flash empty while they are in flight.
    const withoutStage = {
      ...filters,
      stage: "all",
      fieldFilters: answersReady ? filters.fieldFilters : [],
    };
    const items = pendingItems.filter(item => recordMatchesFilters(toFilterRecord(item), withoutStage));

    return [...items].sort((a, b) => {
      const bTime = b.SubmittedAt ? new Date(b.SubmittedAt).getTime() : 0;
      const aTime = a.SubmittedAt ? new Date(a.SubmittedAt).getTime() : 0;
      if (bTime !== aTime) return bTime - aTime;
      return b.Id - a.Id;
    });
  }, [pendingItems, filters, toFilterRecord, answersReady]);

  const categoryItems = useMemo(() => {
    if (workflowTypeFilter === "all") return baseFilteredItems;
    return baseFilteredItems.filter(i =>
      workflowTypeFilter === "evaluation"
        ? itemCurrentTypes[getPendingItemKey(i)] === "evaluation"
        : itemCurrentTypes[getPendingItemKey(i)] !== "evaluation"
    );
  }, [baseFilteredItems, itemCurrentTypes, workflowTypeFilter]);

  // Form types present, so the picker can be scoped before anything else.
  const formTypeOptions = useMemo<FormTypeOption[]>(() => {
    const counts = new Map<string, number>();
    for (const item of pendingItems) counts.set(item.Title, (counts.get(item.Title) ?? 0) + 1);
    return Array.from(counts, ([title, count]) => ({ title, count }))
      .sort((a, b) => a.title.localeCompare(b.title));
  }, [pendingItems]);

  // Profiles belong to a form, so they are only offered once one is chosen.
  const availableProfiles = useMemo(() => {
    const keys = new Set<string>();
    for (const item of pendingItems) {
      if (filters.formType && item.Title !== filters.formType) continue;
      keys.add(getItemProfileKey(item) || DEFAULT_PROFILE_KEY);
    }
    return Array.from(keys).sort((a, b) => a.localeCompare(b));
  }, [pendingItems, filters.formType]);

  // Versions that actually have submissions under the form and profile in scope.
  const formVersionOptions = useMemo<FormVersionOption[]>(() => {
    if (!filters.formType) return [];
    const counts = new Map<string, number>();
    for (const item of pendingItems) {
      if (item.Title !== filters.formType) continue;
      if (filters.publishProfile && (getItemProfileKey(item) || DEFAULT_PROFILE_KEY) !== filters.publishProfile) continue;
      const version = (item.FormVersion || "").trim();
      if (!version) continue;
      counts.set(version, (counts.get(version) ?? 0) + 1);
    }
    return Array.from(counts, ([version, count]) => ({ version, count }))
      .sort((a, b) => compareVersionsDescending(a.version, b.version));
  }, [pendingItems, filters.formType, filters.publishProfile]);

  // The questions in scope: the published schemas of the selected form, narrowed
  // to the chosen profile and version, then widened by the answers actually
  // recorded so SharePoint-backed choices still list their options. A form with no
  // usable snapshot falls back to the answer columns, so it is still filterable.
  const fieldCatalog = useMemo(() => {
    if (!filters.formType) return [];
    // Only the answers from the cut in scope, so the observed options offered on a
    // single version are the ones that version actually collected.
    const answers = pendingItems
      .filter(
        (item) =>
          item.Title === filters.formType &&
          (!filters.publishProfile || (getItemProfileKey(item) || DEFAULT_PROFILE_KEY) === filters.publishProfile) &&
          (!filters.formVersion || (item.FormVersion || "").trim() === filters.formVersion),
      )
      .map((item) => itemAnswers.get(getPendingItemKey(item)))
      .filter((row): row is Record<string, unknown> => !!row);
    const scoped = selectSnapshotFields(formSchemaSnapshots[filters.formType] ?? [], {
      profileKey: filters.publishProfile,
      formVersion: filters.formVersion,
    });
    const base = scoped.length ? scoped : fieldsFromResponses(answers);
    return mergeObservedValues(base, answers);
  }, [pendingItems, filters.formType, filters.publishProfile, filters.formVersion, formSchemaSnapshots, itemAnswers]);

  /*
    Grouping needs one form in view: the field is a per-form setting, and the
    answers this reads are only loaded for the selected form. With every form
    listed at once the page behaves exactly as it always has.
  */
  const activeGroupByField = filters.formType ? groupByFieldByForm[filters.formType] || "" : "";

  useEffect(() => {
    if (!token || !activeGroupByField || !filters.formType) { setFormInstances([]); return; }
    let cancelled = false;
    void (async () => {
      try {
        const rows = await listFormInstances(token, filters.formType);
        if (!cancelled) setFormInstances(rows);
      } catch {
        // An unreadable instance list must not take the page down: the groups
        // still build from the submissions, they simply carry no expiry or link.
        if (!cancelled) setFormInstances([]);
      }
    })();
    return () => { cancelled = true; };
  }, [token, filters.formType, activeGroupByField]);

  // Leaving a form, or turning grouping off, drops you back to the index rather
  // than stranding you inside a group that no longer exists.
  useEffect(() => { setSelectedGroup(null); }, [filters.formType, activeGroupByField]);

  /*
    Built from every stage, not the selected one: a group's count is how many
    responses it holds, and a heading that changed as you flipped between
    Pending and Approved would be reporting the tab rather than the event.
  */
  const submissionGroups = useMemo(() => {
    if (!activeGroupByField) return [];
    const rows = categoryItems.map((item) => ({
      submissionData: itemAnswers.get(getPendingItemKey(item)) ?? {},
    })) as unknown as Parameters<typeof buildSubmissionGroups>[0];
    return buildSubmissionGroups(rows, activeGroupByField, formInstances)
      .sort((a, b) => (b.count - a.count) || a.value.localeCompare(b.value));
  }, [activeGroupByField, categoryItems, itemAnswers, formInstances]);

  const showGroupIndex = Boolean(activeGroupByField) && selectedGroup === null;

  const filteredItems = useMemo(() => {
    const byStage = categoryItems.filter(i => getItemLifecycleStage(i) === stageFilter);
    const grouped = !activeGroupByField || selectedGroup === null
      ? byStage
      : byStage.filter((item) => {
          const raw = itemAnswers.get(getPendingItemKey(item))?.[activeGroupByField];
          return (raw === null || raw === undefined ? "" : String(raw).trim()) === selectedGroup;
        });
    // Name sorts break ties newest-first so equal names stay in a useful order.
    return [...grouped].sort((a, b) => {
      if (listSort === "oldest") return submittedTime(a) - submittedTime(b);
      if (listSort === "az" || listSort === "za") {
        const byName = (a.Title || "").localeCompare(b.Title || "", undefined, { sensitivity: "base", numeric: true });
        if (byName !== 0) return listSort === "az" ? byName : -byName;
      }
      return submittedTime(b) - submittedTime(a);
    });
  }, [categoryItems, stageFilter, activeGroupByField, selectedGroup, itemAnswers, listSort]);

  /*
    The form tree's counts. Built from every loaded row rather than the
    filtered ones, so picking a form does not zero out every other form's
    numbers; rehearsals are left out unless test runs are switched on, the
    same rule the list itself follows.
  */
  const treeCounts = new Map<string, SapFormTreeEntry>();
  for (const item of pendingItems) {
    if (!filters.includeTestRuns && isTestRow(item as unknown as Record<string, unknown>)) continue;
    const entry = treeCounts.get(item.Title) ?? { title: item.Title, category: listMetaMap[item.Title]?.category ?? "General", open: 0, total: 0 };
    entry.total++;
    if (getItemStatus(item) === "pending") entry.open++;
    treeCounts.set(item.Title, entry);
  }
  const treeForms = Array.from(treeCounts.values()).sort((a, b) => a.title.localeCompare(b.title));

  const totalListPages = Math.max(1, Math.ceil(filteredItems.length / SUBMISSIONS_PER_PAGE));
  const pagedItems = filteredItems.slice((listPage - 1) * SUBMISSIONS_PER_PAGE, listPage * SUBMISSIONS_PER_PAGE);

  useEffect(() => {
    setListPage(1);
  }, [workflowTypeFilter, stageFilter, filters, listSort]);

  useEffect(() => {
    if (listPage > totalListPages) setListPage(totalListPages);
  }, [listPage, totalListPages]);

  // Admin access check (defense-in-depth backup for AdminGuard route wrapper)
  useEffect(() => {
    if (inProgress !== InteractionStatus.None) return;
    if (!isAuthenticated) return;

    const client = createSpClient(instance, accounts);
    Promise.all([
      client.isGroupMember(SP_STATIC.adminGroup),
      client.isGroupMember(SP_STATIC.formBuilderSuperuserGroup),
    ])
      .then(([admin, superuser]) => {
        setIsAdmin(admin);
        setIsSuperuser(superuser);
        setAdminChecked(true);
        if (!admin || !superuser) setLoading(false);
      })
      .catch(() => {
        setIsAdmin(false);
        setIsSuperuser(false);
        setAdminChecked(true);
      });
  }, [isAuthenticated, inProgress, instance, accounts]);

  // Get token
  useEffect(() => {
    if (!adminChecked || !isAdmin || !isSuperuser) return;
    if (inProgress !== InteractionStatus.None) return;
    if (!isAuthenticated) return;

    const origin = new URL(import.meta.env.VITE_SP_SITE_URL || "https://placeholder.sharepoint.com").origin;
    acquireAccessTokenSilentOrRedirect(instance, { scopes: [`${origin}/AllSites.Manage`], account: accounts[0] })
      .then(setToken)
      .catch(() => {
        // Stop loading as well as recording the error: the list below only
        // ever finished loading once it had a token, so a failed sign-in
        // used to leave "Loading..." on screen forever.
        setError("Your SharePoint sign-in couldn't be refreshed. Reload the page to sign in again.");
        setLoading(false);
      });
  }, [adminChecked, isAdmin, isSuperuser, isAuthenticated, inProgress, instance, accounts]);

  // Load all items (pending, approved, rejected)
  useEffect(() => {
    if (!adminChecked || !isAdmin || !isSuperuser) return;
    if (!token) return;

    const loadData = async () => {
      try {
        const forms = await getAllFormConfigs(token);

        // Build form layer config map for item type resolution
        const formLayerConfigMap: Record<string, LayerConfigSource> = {};
        for (const form of forms ?? []) {
          try {
            const lc = form.LayerConfig ? JSON.parse(form.LayerConfig) : null;
            const layers: LayerConfigItem[] = lc?.layers ?? [];
            const branches: ManualBranch[] = (lc?.manualBranches ?? []) as ManualBranch[];
            formLayerConfigMap[form.Title] = { layers, manualBranches: branches };
          } catch {
            formLayerConfigMap[form.Title] = { layers: [] };
          }
        }
        formLayerConfigsRef.current = formLayerConfigMap;

        setGroupByFieldByForm(
          Object.fromEntries(
            (forms ?? []).map((form) => [form.Title, typeof form.GroupByField === "string" ? form.GroupByField : ""]),
          ),
        );

        // Load version-specific LayerConfig from Web Form Versions
        const versionLayerMap: Record<string, LayerConfigSource> = {};
        try {
          let allVersions: { value?: { FormTitle: string; FormVersion: string; PublishKey?: string; SurveyJSON: string }[] };
          try {
            allVersions = await spGet(token,
              `${SP_SITE_URL}/_api/web/lists/getbytitle('Web%20Form%20Versions')/items?$select=FormTitle,FormVersion,PublishKey,SurveyJSON&$top=500`
            ) as { value?: { FormTitle: string; FormVersion: string; PublishKey?: string; SurveyJSON: string }[] };
          } catch {
            allVersions = await spGet(token,
              `${SP_SITE_URL}/_api/web/lists/getbytitle('Web%20Form%20Versions')/items?$select=FormTitle,FormVersion,SurveyJSON&$top=500`
            ) as { value?: { FormTitle: string; FormVersion: string; SurveyJSON: string }[] };
          }
          // The same pass that reads layer configs also yields each form's
          // questions — what the field conditions filter on.
          const snapshotsByForm: Record<string, SchemaSnapshot[]> = {};
          for (const v of allVersions?.value ?? []) {
            try {
              const parsed = JSON.parse(v.SurveyJSON);
              if (parsed.layerConfig) {
                const key = getVersionLayerMapKey(v.FormTitle, v.FormVersion, v.PublishKey);
                versionLayerMap[key] = parsed.layerConfig;
              }
              const fields = fieldsFromSurveyJson(parsed);
              if (fields.length) {
                (snapshotsByForm[v.FormTitle] ??= []).push({
                  formVersion: v.FormVersion,
                  profileKey: (v.PublishKey || "").trim() || DEFAULT_PROFILE_KEY,
                  fields,
                });
              }
            } catch { /* skip unparseable */ }
          }
          setFormSchemaSnapshots(snapshotsByForm);
        } catch { /* version list may not exist */ }

        const allItems: PendingItem[] = [];
        const nextItemTypes: Record<string, "approval" | "evaluation"> = {};
        const nextItemLayerConfigs: Record<string, LayerConfigSource> = {};
        for (const form of forms ?? []) {
          const hasApprovalLayers = (form.NumberOfApprovalLayer ?? 0) > 0;
          let hasEvalLayer = false;
          let hasBranches = false;
          if (form.LayerConfig) {
            try {
              const lc = JSON.parse(form.LayerConfig);
              hasEvalLayer = lc.layers?.some((l: { type: string }) => l.type === "evaluation") ?? false;
              hasBranches = (lc.manualBranches?.length ?? 0) > 0;
              if (hasBranches && !hasEvalLayer) {
                hasEvalLayer = (lc.manualBranches as ManualBranch[]).some(
                  (b) => b.layers?.some((l) => l.type === "evaluation")
                );
              }
            } catch {
              /* Invalid LayerConfig JSON — treat as no layers */
            }
          }
          // Branch-only forms store layers under manualBranches, not the main sequence.
          const hasProfileWorkflow = Object.entries(versionLayerMap).some(([key, layerConfig]) =>
            key.startsWith(`${form.Title}__`) && ((layerConfig.layers?.length ?? 0) > 0 || (layerConfig.manualBranches?.length ?? 0) > 0),
          );
          if (!hasApprovalLayers && !hasEvalLayer && !hasBranches && !hasProfileWorkflow) continue;

          const listName = form.Title;
          try {
            const items = await (async () => {
              // Query tiers: try progressively fewer custom columns.
              // SharePoint returns 400 if ANY selected column doesn't exist on the list.
              const attachWorkflowEmailLogs = async (itemsToUpdate: PendingItem[]): Promise<void> => {
                try {
                  const emailData = await spGetAll(token,
                    `${SP_SITE_URL}/_api/web/lists/getbytitle('${encodeURIComponent(listName)}')/items?$select=Id,WorkflowEmailLog&$orderby=Created desc&$top=${SP_PAGE_SIZE}`
                  ) as { value?: { Id: number; WorkflowEmailLog?: string }[] };
                  const emailMap = new Map(
                    (emailData.value ?? [])
                      .filter((current) => !!current.WorkflowEmailLog)
                      .map((current) => [current.Id, current.WorkflowEmailLog as string]),
                  );
                  for (const current of itemsToUpdate) {
                    const workflowEmailLog = emailMap.get(current.Id);
                    if (workflowEmailLog) current.WorkflowEmailLog = workflowEmailLog;
                  }
                } catch {
                  // Column may not exist on older lists until the first delivery attempt.
                }
              };
              const attachWorkflowEmailSchedules = async (itemsToUpdate: PendingItem[]): Promise<void> => {
                try {
                  const scheduleData = await spGetAll(token,
                    `${SP_SITE_URL}/_api/web/lists/getbytitle('${encodeURIComponent(listName)}')/items?$select=Id,WorkflowEmailSchedule&$orderby=Created desc&$top=${SP_PAGE_SIZE}`
                  ) as { value?: { Id: number; WorkflowEmailSchedule?: string }[] };
                  const scheduleMap = new Map(
                    (scheduleData.value ?? [])
                      .filter((current) => !!current.WorkflowEmailSchedule)
                      .map((current) => [current.Id, current.WorkflowEmailSchedule as string]),
                  );
                  for (const current of itemsToUpdate) {
                    const workflowEmailSchedule = scheduleMap.get(current.Id);
                    if (workflowEmailSchedule) current.WorkflowEmailSchedule = workflowEmailSchedule;
                  }
                } catch {
                  // Column may not exist on older lists until scheduling is configured.
                }
              };
              const attachPublishKeys = async (itemsToUpdate: PendingItem[]): Promise<void> => {
                try {
                  const publishData = await spGetAll(token,
                    `${SP_SITE_URL}/_api/web/lists/getbytitle('${encodeURIComponent(listName)}')/items?$select=Id,PublishKey&$orderby=Created desc&$top=${SP_PAGE_SIZE}`
                  ) as { value?: { Id: number; PublishKey?: string }[] };
                  const publishKeyMap = new Map(
                    (publishData.value ?? [])
                      .filter((current) => !!current.PublishKey)
                      .map((current) => [current.Id, current.PublishKey as string]),
                  );
                  for (const current of itemsToUpdate) {
                    const publishKey = publishKeyMap.get(current.Id);
                    if (publishKey) current.PublishKey = publishKey;
                  }
                } catch {
                  // Legacy response lists do not have the profile column.
                }
              };
              const attachLayerStatuses = async (itemsToUpdate: PendingItem[]): Promise<void> => {
                try {
                  const layerSelect = Array.from({ length: MAX_TRACKED_LAYERS }, (_, i) => `L${i + 1}_Status`).join(",");
                  const layerData = await spGetAll(token,
                    `${SP_SITE_URL}/_api/web/lists/getbytitle('${encodeURIComponent(listName)}')/items?$select=Id,${layerSelect}&$orderby=Created desc&$top=${SP_PAGE_SIZE}`
                  ) as { value?: Record<string, unknown>[] };
                  const layerMap = new Map<number, Record<number, string>>();
                  for (const row of layerData.value ?? []) {
                    const statuses: Record<number, string> = {};
                    for (let n = 1; n <= MAX_TRACKED_LAYERS; n++) {
                      const value = row[`L${n}_Status`];
                      if (typeof value === "string" && value.trim()) statuses[n] = value;
                    }
                    if (Object.keys(statuses).length > 0) layerMap.set(Number(row.Id), statuses);
                  }
                  for (const current of itemsToUpdate) {
                    const statuses = layerMap.get(current.Id);
                    if (statuses) current.layerStatuses = statuses;
                  }
                } catch {
                  // Lists provisioned with fewer layer columns simply have no value here.
                }
              };
              const attachTrainingTitles = async (itemsToUpdate: PendingItem[]): Promise<void> => {
                try {
                  const trainingData = await spGetAll(token,
                    `${SP_SITE_URL}/_api/web/lists/getbytitle('${encodeURIComponent(listName)}')/items?$select=Id,${TRAINING_TITLE_FIELD}&$orderby=Created desc&$top=${SP_PAGE_SIZE}`
                  ) as { value?: { Id: number; trainingTitle?: string }[] };
                  const trainingMap = new Map(
                    (trainingData.value ?? [])
                      .filter((current) => !!current.trainingTitle)
                      .map((current) => [current.Id, current.trainingTitle as string]),
                  );
                  for (const current of itemsToUpdate) {
                    const trainingTitle = trainingMap.get(current.Id);
                    if (trainingTitle) current.trainingTitle = trainingTitle;
                  }
                } catch {
                  // Forms without a `trainingTitle` field simply have no value here.
                }
              };
              // IsTest is provisioned lazily — it only exists on a list once someone
              // has minted a test ticket for that form — so, like the other optional
              // columns above, it is fetched separately rather than named in the
              // required tier selects. A list that has never been rehearsed 400s on
              // this query alone, and every row on it correctly reads as production.
              const attachTestFlags = async (itemsToUpdate: PendingItem[]): Promise<void> => {
                if (isTestColumnKnownMissing(listName)) return;
                try {
                  const testData = await spGetAll(token,
                    `${SP_SITE_URL}/_api/web/lists/getbytitle('${encodeURIComponent(listName)}')/items?$select=Id,IsTest&$orderby=Created desc&$top=${SP_PAGE_SIZE}`
                  ) as { value?: { Id: number; IsTest?: string | boolean }[] };
                  setTestColumnKnownMissing(listName, false);
                  const testMap = new Map(
                    (testData.value ?? []).map((current) => [current.Id, current.IsTest]),
                  );
                  for (const current of itemsToUpdate) {
                    if (testMap.has(current.Id)) current.IsTest = testMap.get(current.Id);
                  }
                } catch {
                  // Column does not exist on this list — every row here reads as
                  // production. Remembered so this guaranteed-failing request is
                  // not repeated on every future load.
                  setTestColumnKnownMissing(listName, true);
                }
              };

              // Tier 1: core columns only (no CurrentLayer/SelectedBranch — may not exist on older lists)
              const tier1 = await (async () => {
                try {
                  return await spGetAll(token,
                    `${SP_SITE_URL}/_api/web/lists/getbytitle('${encodeURIComponent(listName)}')/items?$select=Id,Title,SubmittedBy,SubmittedAt,FormVersion,Status,FormStatus,L1_Status,PdfUrl&$orderby=Created desc&$top=${SP_PAGE_SIZE}`
                  ) as { value?: PendingItem[] };
                } catch { return null; }
              })();
              if (tier1) {
                // Fetch optional columns separately — any may not exist on older lists
                // CurrentLayer
                try {
                  const clData = await spGetAll(token,
                    `${SP_SITE_URL}/_api/web/lists/getbytitle('${encodeURIComponent(listName)}')/items?$select=Id,CurrentLayer&$orderby=Created desc&$top=${SP_PAGE_SIZE}`
                  ) as { value?: { Id: number; CurrentLayer?: number }[] };
                  if (clData.value) {
                    const clMap: Record<number, number> = {};
                    for (const c of clData.value) {
                      if (c.CurrentLayer !== undefined && c.CurrentLayer !== null) clMap[c.Id] = c.CurrentLayer;
                    }
                    for (const t1 of tier1.value || []) {
                      if (clMap[t1.Id] !== undefined) (t1 as unknown as Record<string, unknown>).CurrentLayer = clMap[t1.Id];
                    }
                  }
                } catch { /* column may not exist */ }
                // CurrentApprovalLayer
                try {
                  const calData = await spGetAll(token,
                    `${SP_SITE_URL}/_api/web/lists/getbytitle('${encodeURIComponent(listName)}')/items?$select=Id,CurrentApprovalLayer&$orderby=Created desc&$top=${SP_PAGE_SIZE}`
                  ) as { value?: { Id: number; CurrentApprovalLayer?: number }[] };
                  if (calData.value) {
                    const calMap: Record<number, number> = {};
                    for (const c of calData.value) {
                      if (c.CurrentApprovalLayer !== undefined && c.CurrentApprovalLayer !== null) calMap[c.Id] = c.CurrentApprovalLayer;
                    }
                    for (const t1 of tier1.value || []) {
                      if (calMap[t1.Id] !== undefined) (t1 as unknown as Record<string, unknown>).CurrentApprovalLayer = calMap[t1.Id];
                    }
                  }
                } catch { /* column may not exist */ }
                await attachWorkflowEmailLogs(tier1.value || []);
                await attachWorkflowEmailSchedules(tier1.value || []);
                await attachPublishKeys(tier1.value || []);
                await attachLayerStatuses(tier1.value || []);
                await attachTrainingTitles(tier1.value || []);
                await attachTestFlags(tier1.value || []);
                // SelectedBranch (only if the form has manual branches)
                if (hasBranches) {
                  try {
                    const sbData = await spGetAll(token,
                      `${SP_SITE_URL}/_api/web/lists/getbytitle('${encodeURIComponent(listName)}')/items?$select=Id,SelectedBranch&$orderby=Created desc&$top=${SP_PAGE_SIZE}`
                    ) as { value?: { Id: number; SelectedBranch?: string }[] };
                    if (sbData.value) {
                      const sbMap: Record<number, string> = {};
                      for (const c of sbData.value) {
                        if (c.SelectedBranch) sbMap[c.Id] = c.SelectedBranch;
                      }
                      for (const t1 of tier1.value || []) {
                        if (sbMap[t1.Id] !== undefined) (t1 as unknown as Record<string, unknown>).SelectedBranch = sbMap[t1.Id];
                      }
                    }
                  } catch { /* column may not exist */ }
                }
                return tier1;
              }

              // Tier 2: without PdfUrl, CurrentLayer
              const tier2 = await (async () => {
                try {
                  return await spGetAll(token,
                    `${SP_SITE_URL}/_api/web/lists/getbytitle('${encodeURIComponent(listName)}')/items?$select=Id,Title,SubmittedBy,SubmittedAt,FormVersion,Status,FormStatus,L1_Status&$orderby=Created desc&$top=${SP_PAGE_SIZE}`
                  ) as { value?: PendingItem[] };
                } catch { return null; }
              })();
              if (tier2) {
                await attachWorkflowEmailLogs(tier2.value || []);
                await attachWorkflowEmailSchedules(tier2.value || []);
                await attachPublishKeys(tier2.value || []);
                await attachLayerStatuses(tier2.value || []);
                await attachTrainingTitles(tier2.value || []);
                await attachTestFlags(tier2.value || []);
                return tier2;
              }

              // Tier 3: without FormStatus too
              //
              // This tier (and tier 4 below) never calls attachTestFlags, so a row
              // that is actually a test run reads here as an ordinary production
              // submission — IsTest is left undefined and defaults to "not a test".
              // That is failing OPEN, not "failing safe": a rehearsal on a list this
              // old would show up in the production listing instead of being hidden
              // or labelled, the opposite of the safe direction. It is tolerated only
              // because these tiers are for lists so old they predate the workflow
              // columns entirely, which in practice means no test run has ever run
              // against them.
              const tier3 = await (async () => {
                try {
                  return await spGetAll(token,
                    `${SP_SITE_URL}/_api/web/lists/getbytitle('${encodeURIComponent(listName)}')/items?$select=Id,Title,SubmittedBy,SubmittedAt,FormVersion,Status&$orderby=Created desc&$top=${SP_PAGE_SIZE}`
                  ) as { value?: PendingItem[] };
                } catch { return null; }
              })();
              if (tier3) {
                const tier3Items = (tier3.value || []).map((item: PendingItem) => ({
                  ...item, FormStatus: '', CurrentLayer: 0, L1_Status: '',
                })) as PendingItem[];
                await attachWorkflowEmailLogs(tier3Items);
                await attachWorkflowEmailSchedules(tier3Items);
                await attachPublishKeys(tier3Items);
                await attachLayerStatuses(tier3Items);
                await attachTrainingTitles(tier3Items);
                return { value: tier3Items };
              }

              // Tier 4: without Status too (ancient list)
              const basic = await spGetAll(token,
                `${SP_SITE_URL}/_api/web/lists/getbytitle('${encodeURIComponent(listName)}')/items?$select=Id,Title,Author/Name,Created&$expand=Author&$orderby=Created desc&$top=${SP_PAGE_SIZE}`
              ) as { value?: Array<{ Id: number; Title?: string; Author?: { Name?: string }; Created?: string }> };

              const basicItems = (basic.value || []).map((item) => ({
                  Id: item.Id, Title: form.Title,
                  SubmittedBy: item.Author?.Name || '',
                  SubmittedAt: item.Created || '',
                  FormVersion: '', FormStatus: '', Status: '', CurrentLayer: 0, L1_Status: '',
                })) as PendingItem[];
              await attachWorkflowEmailLogs(basicItems);
              await attachWorkflowEmailSchedules(basicItems);
              await attachPublishKeys(basicItems);
              await attachLayerStatuses(basicItems);
              await attachTrainingTitles(basicItems);
              return { value: basicItems };
            })();

            if (items.value) {
              for (const item of items.value) {
                // Compute effective layers first so we can set totalLayers before pushing
                const versionLc = versionLayerMap[getVersionLayerMapKey(form.Title, item.FormVersion, item.PublishKey)]
                  || versionLayerMap[getVersionLayerMapKey(form.Title, item.FormVersion)];
                const baseLc = versionLc || formLayerConfigMap[form.Title];
                const totalLayers = resolveTotalLayerCount(baseLc, item.SelectedBranch, form.NumberOfApprovalLayer);

                // Set totalLayers on the item BEFORE pushing (spread creates a copy)
                if (totalLayers > 0) {
                  (item as unknown as Record<string, unknown>).totalLayers = totalLayers;
                }

                allItems.push({ ...item, Title: form.Title });

                const current = resolveCurrentLayer(baseLc, item).currentLayer;
                const itemKey = getPendingItemKey({ ...item, Title: form.Title });
                nextItemTypes[itemKey] = current?.type === "evaluation" ? "evaluation" : "approval";
                if (baseLc) nextItemLayerConfigs[itemKey] = baseLc;
              }
            }
          } catch {
          }
        }

        setPendingItems(allItems);
        setItemCurrentTypes(nextItemTypes);
        itemLayerConfigsRef.current = nextItemLayerConfigs;
      } catch (e) {
        setError((e as Error).message);
      } finally {
        setLoading(false);
      }
    };

    loadData();
  }, [adminChecked, isAdmin, isSuperuser, token]);

  // ── System columns to exclude from response data ──────────────────────
  const SYSTEM_FIELDS = new Set([
    'Id','Title','SubmittedBy','SubmittedAt','Status','CurrentApprovalLayer',
    'FormVersion','PublishKey','FormID','RawJSON','CurrentLayer','FormStatus','EvaluationData',
    'WorkflowAssignmentData',
    'WorkflowEmailLog',
    'WorkflowEmailSchedule',
    'PDPAConsent','PDPANoticeVersion','PDPAConsentAt','RetentionUntil',
    'Author','Editor','Created','Modified','ContentType','PermMask',
    'L1_Status','L1_Email','L1_SignedAt','L1_Rejection','L1_Signature',
    'L2_Status','L2_Email','L2_SignedAt','L2_Rejection','L2_Signature',
    'L3_Status','L3_Email','L3_SignedAt','L3_Rejection','L3_Signature',
    'SelectedBranch',
  ]);

  // Load selected item details
  const loadItemDetails = useCallback(async (item: PendingItem) => {
    if (!token) return;

    setSelectedItem(item);
    setSurveyJson(null);
    setResponseData(null);
    setCurrentLayerType(null);
    setCurrentLayerConfig(null);
    setApprovalSignature(null);
    setEvalForm(null);
    setCompletedLayers({});
    setLayerFields({});
    setSelectedActiveLayers([]);
    setSelectedLayerAccess(null);
    setCustomEmailDate("");
    setManualEmailRecipient("");

    try {
      // Get form config
      const cfg = await getFormConfigByTitle(token, item.Title) as FormConfig | null;
      setFormConfig(cfg);

      // Determine if manual branch selection is needed
      let pendingBranch = false;
      let masterLayerCfg: { layers?: LayerConfigItem[]; manualBranches?: ManualBranch[] } | null = null;
      const cachedLayerCfg = itemLayerConfigsRef.current[getPendingItemKey(item)] || formLayerConfigsRef.current[item.Title];
      if (cachedLayerCfg) {
        masterLayerCfg = cachedLayerCfg;
        const lcBranches = cachedLayerCfg.manualBranches || [];
        if (lcBranches.length > 0 && !item.SelectedBranch) {
          pendingBranch = true;
          setNeedsBranchSelection(true);
          setAvailableBranches(lcBranches);
          setCurrentLayerType(null);
          setEvalForm(null);
        } else {
          setNeedsBranchSelection(false);
          setAvailableBranches([]);
        }
      } else if (cfg?.LayerConfig) {
        try {
          masterLayerCfg = JSON.parse(cfg.LayerConfig) as { layers?: LayerConfigItem[]; manualBranches?: ManualBranch[] };
          const lcBranches = (masterLayerCfg.manualBranches || []) as ManualBranch[];
          if (lcBranches.length > 0 && !item.SelectedBranch) {
            pendingBranch = true;
            setNeedsBranchSelection(true);
            setAvailableBranches(lcBranches);
            setCurrentLayerType(null);
            setEvalForm(null);
          } else {
            setNeedsBranchSelection(false);
            setAvailableBranches([]);
          }
        } catch { setNeedsBranchSelection(false); }
      } else { setNeedsBranchSelection(false); setAvailableBranches([]); }

      // Load submitted form details before any workflow decision. Branch selection needs
      // the same read-only context as approval/evaluation actions.
      if (cfg) {
        // Resolve the submission's immutable version/profile pair.
        let formVersion = item.FormVersion;
        let publishKey = item.PublishKey;
        if (!formVersion || !publishKey) {
          try {
            const respItem = await spGet(
              token,
              `${SP_SITE_URL}/_api/web/lists/getbytitle('${encodeURIComponent(item.Title)}')/items(${item.Id})?$select=FormVersion,PublishKey`
            ) as { FormVersion?: string; PublishKey?: string };
            formVersion = respItem?.FormVersion || (cfg.CurrentVersion as string) || '1.0';
            publishKey = respItem?.PublishKey || publishKey;
          } catch {
            formVersion = (cfg.CurrentVersion as string) || '1.0';
          }
        }

        const rawSurvey = await getVersionSurveyJson(token, cfg.Title, formVersion, publishKey);
        let versionParsed: Record<string, unknown> | null = null;
        let surveyContentForPreview: unknown = null;
        if (rawSurvey) {
          versionParsed = JSON.parse(rawSurvey) as Record<string, unknown>;
          const surveyContent = versionParsed.surveyJson || versionParsed;
          surveyContentForPreview = isRecord(surveyContent)
            ? await enrichSurveyJsonChoices(surveyContent, {
              getSharePointChoices: (list, column) => getSharePointChoices(list, column, token),
              getFilteredListChoices: (list, valueColumn, filterColumn, filterValue, labelColumn) =>
                getFilteredListChoices(list, valueColumn, token, filterColumn, filterValue, labelColumn),
            })
            : surveyContent;
          setSurveyJson(surveyContentForPreview);
        }

        // Resolve LayerConfig: version-specific first, then current Master Form
        let versionLayerCfg: { layers?: LayerConfigItem[]; manualBranches?: ManualBranch[] } | null = null;
        if (versionParsed?.layerConfig) {
          versionLayerCfg = versionParsed.layerConfig as { layers?: LayerConfigItem[]; manualBranches?: ManualBranch[] };
        }

        // Load response item data (submitted field values)
        const respItem = await spGet(
          token,
          `${SP_SITE_URL}/_api/web/lists/getbytitle('${encodeURIComponent(item.Title)}')/items(${item.Id})`
        ) as Record<string, unknown>;
        const detailItem: PendingItem = {
          ...item,
          CurrentLayer: Number(respItem.CurrentLayer) || item.CurrentLayer || 0,
          CurrentApprovalLayer: Number(respItem.CurrentApprovalLayer) || item.CurrentApprovalLayer || 0,
          SelectedBranch: valueToText(respItem.SelectedBranch) || item.SelectedBranch,
          L1_Status: valueToText(respItem.L1_Status) || item.L1_Status,
          FormStatus: valueToText(respItem.FormStatus) || item.FormStatus,
          Status: valueToText(respItem.Status) || item.Status,
          WorkflowEmailLog: valueToText(respItem.WorkflowEmailLog) || item.WorkflowEmailLog,
          WorkflowEmailSchedule: valueToText(respItem.WorkflowEmailSchedule) || item.WorkflowEmailSchedule,
          WorkflowAssignmentData: valueToText(respItem.WorkflowAssignmentData) || item.WorkflowAssignmentData,
          PublishKey: valueToText(respItem.PublishKey) || publishKey || item.PublishKey,
        };
        setSelectedItem(detailItem);
        if (masterLayerCfg?.manualBranches?.length && detailItem.SelectedBranch && pendingBranch) {
          pendingBranch = false;
          setNeedsBranchSelection(false);
          setAvailableBranches([]);
        }

        // Filter out system columns, keep only survey question data
        const data: Record<string, unknown> = {};
        const layerHistory: Record<number, { status: string; email?: string; signedAt?: string; rejection?: string; signature?: string; type?: string }> = {};
        for (const [k, v] of Object.entries(respItem)) {
          if (!SYSTEM_FIELDS.has(k) && !/^L\d+_/.test(k) && v !== null && v !== undefined) {
            data[k] = v;
          }
          // Extract L{n}_Status, L{n}_Email, etc. for layer history display
          // Only create entries for non-null values to avoid phantom layers from SP columns that exist but are empty
          const layerMatch = k.match(/^L(\d+)_(Status|Email|SignedAt|Rejection|Signature)$/);
          if (layerMatch && v) {
            const ln = parseInt(layerMatch[1], 10);
            const suffix = layerMatch[2].toLowerCase() as "status" | "email" | "signedat" | "rejection" | "signature";
            if (!layerHistory[ln]) layerHistory[ln] = { status: "" };
            if (suffix === "status") layerHistory[ln].status = v as string;
            else if (suffix === "email") layerHistory[ln].email = v as string;
            else if (suffix === "signedat") layerHistory[ln].signedAt = v as string;
            else if (suffix === "rejection") layerHistory[ln].rejection = v as string;
            else if (suffix === "signature") layerHistory[ln].signature = v as string;
          }
        }
        setResponseData(surveyContentForPreview ? normalizeResponseDataForSurvey(surveyContentForPreview, data) : data);
        setCompletedLayers(layerHistory);
        setLayerFields(Object.fromEntries(Object.entries(respItem).filter(([key]) => /^L\d+_/.test(key))));

        const activeConfig = versionLayerCfg || masterLayerCfg || formLayerConfigsRef.current[item.Title];
        const currentResolution = resolveCurrentLayer(activeConfig, detailItem);
        setSelectedActiveLayers(currentResolution.activeLayers);
        setCurrentLayerConfig(currentResolution.currentLayer ?? null);
        const currentLayerNumber = currentResolution.currentLayerNumber;
        const assignedEmailText = valueToText(respItem[`L${currentLayerNumber}_Email`]);
        const assignedEmail = normalizeEmailAddress(assignedEmailText);
        // A layer can be shared by several people or an expanded distribution
        // list; any one of them may act, so access is checked against the whole
        // set. Older submissions only carry the single L{n}_Email.
        const assignedEmailList = parseValidEmailList(
          respItem[`L${currentLayerNumber}_Emails`] || assignedEmailText,
        );
        const signedInEmail = normalizeEmailAddress(accounts[0]?.username);
        const override = isSuperuser;
        const delivery = getWorkflowEmailStatus(detailItem.WorkflowEmailLog, currentLayerNumber);
        const schedule = getScheduledWorkflowEmail(detailItem.WorkflowEmailSchedule, currentLayerNumber);
        setManualEmailRecipient(
          assignedEmailText
          || schedule?.recipient
          || (delivery.status === "not_sent" ? "" : delivery.recipient)
          || "",
        );
        setSelectedLayerAccess({
          allowed: override || isLayerActor(signedInEmail, assignedEmailList, assignedEmailText),
          assignedEmail: assignedEmailList.length > 1 ? assignedEmailList.join(", ") : assignedEmail,
          currentLayerNumber,
          override,
        });

        // ── Correct stale FormStatus for old items ────────────────────
        // Before the evaluation-persistence fix, handleEvaluationSubmit never updated
        // FormStatus on SP. Detect this case and correct it.
        const rawFormStatus = (detailItem.FormStatus || detailItem.Status || "") as string;
        if (rawFormStatus === "In Review" || rawFormStatus === "Submitted" || !rawFormStatus) {
          const formLc = activeConfig;
          if (formLc) {
            let activeLayers = formLc.layers || [];
            if (formLc.manualBranches?.length && detailItem.SelectedBranch) {
              const branch = getActiveLayers(formLc, detailItem.SelectedBranch);
              if (branch.length) activeLayers = branch;
            }
            const totalLayers = activeLayers.length;
            if (totalLayers > 0) {
              const allDone = Array.from({ length: totalLayers }, (_, i) => i + 1)
                .every(n => {
                  const s = layerHistory[n]?.status || "";
                  return ["Confirmed", "Approved", "Rejected", "Cancelled", "Skipped"].includes(s);
                });
              if (allDone) {
                const hasReject = Array.from({ length: totalLayers }, (_, i) => i + 1)
                  .some(n => (layerHistory[n]?.status || "").toLowerCase().includes("reject"));
                const correctedStatus = hasReject ? "Rejected" : "Completed";
                // Patch SP to fix the stale status
                try {
                  await spPatch(token, `${SP_SITE_URL}/_api/web/lists/getbytitle('${encodeURIComponent(item.Title)}')/items(${item.Id})`, {
                    Status: correctedStatus,
                    FormStatus: correctedStatus,
                  });
                  } catch {
                    /* Patch failure is non-critical */
                  }
                // Update local state
                setPendingItems((prev) => prev.map(i =>
                  i.Id === item.Id ? { ...i, FormStatus: correctedStatus, Status: correctedStatus } : i
                ));
                // Replace selectedItem ref so the detail panel reflects the fix immediately
                setSelectedItem((prev) =>
                  prev?.Id === item.Id ? { ...prev, FormStatus: correctedStatus, Status: correctedStatus } as PendingItem : prev
                );
              }
            }
          }
        }

        if (pendingBranch) {
          setCurrentLayerType(null);
          setCurrentLayerConfig(null);
          setEvalForm(null);
          return;
        }

        if (currentResolution.currentLayer?.type === "evaluation") {
          setCurrentLayerType("evaluation");
          const evalElements = (currentResolution.currentLayer as EvaluationLayerConfig).surveyElements || [];
          setEvalForm(
            evalElements.length > 0
              ? parseForm(buildEvaluationSurveyJson(evalElements))
              : null,
          );
        } else {
          setCurrentLayerType("approval");
          setEvalForm(null);
        }
      }
    } catch (e) {
      setError((e as Error).message);
    }
  }, [token, accounts, isSuperuser]);

  // Handle evaluation submit
  const handleEvaluationSubmit = async () => {
    if (!token || !selectedItem || !formConfig) return;
    if (selectedLayerAccess && !selectedLayerAccess.allowed) {
      setError("This item is locked because the current layer is assigned to another approver.");
      return;
    }
    if (isTestRow(selectedItem as unknown as Record<string, unknown>) && !filters.includeTestRuns) {
      setError(TEST_RUN_ACTION_BLOCKED_MESSAGE);
      return;
    }
    // Validation paints the errors and focuses the first one, so a rejected
    // submit leaves the approver looking at what still needs answering.
    if (evalForm && !evalRuntime.validateAll().ok) return;

    setActionLoading(true);
    try {
      const listName = selectedItem.Title;
      const respId = selectedItem.Id;
      const currLayerNum = Math.max(selectedItem.CurrentLayer || 0, selectedItem.CurrentApprovalLayer || 0) || 1;
      await assertSubmissionLayerCanAct(token, selectedItem, currLayerNum);
      const now = new Date().toISOString();

      // Use the immutable profile configuration loaded with this submission.
      const branchLayers = selectedActiveLayers.length ? selectedActiveLayers : null;
      const totalLayers = branchLayers?.length || selectedItem.totalLayers || formConfig.NumberOfApprovalLayer || 0;
      const nextLayerConfig = getNextWorkflowLayer(branchLayers, currLayerNum);
      const nextLayerNum = nextLayerConfig?.layerNumber ?? currLayerNum + 1;
      const isFinal = !nextLayerConfig && currLayerNum >= totalLayers;

      const fields = evalForm ? foldOtherAnswers(evalRuntime.collect()) : {};

      await submitEvaluationData(token, listName, respId, currLayerNum, {
        confirmerEmail: accounts[0]?.username || "SYSTEM",
        confirmerName: accounts[0]?.name,
        fields,
      });

      await updateLayerStatus(token, listName, respId, currLayerNum, {
        status: SP_LAYER_STATUS.CONFIRMED,
        signedAt: now,
        actedBy: accounts[0]?.username || "",
      });

      // Patch FormStatus, CurrentLayer, Status to SP so the change persists on refresh
      const evalPatch: Record<string, unknown> = {
        Status: isFinal ? "Completed" : "In Review",
        FormStatus: isFinal ? "Completed" : "In Review",
        CurrentLayer: isFinal ? currLayerNum : nextLayerNum,
        CurrentApprovalLayer: isFinal ? currLayerNum : nextLayerNum,
      };
      await spPatch(token, `${SP_SITE_URL}/_api/web/lists/getbytitle('${encodeURIComponent(listName)}')/items(${respId})`, evalPatch);

      let nextApproverEmail = "";
      // Where the next layer's notice is actually aimed. For a notify-only layer
      // this is the shared mailbox alone, so the actor is never emailed.
      let nextRecipients: string[] = [];
      if (nextLayerConfig) {
        try {
          const itemEmail = await spGet(
            token,
            `${SP_SITE_URL}/_api/web/lists/getbytitle('${encodeURIComponent(listName)}')/items(${respId})?$select=L${nextLayerNum}_Email,L${nextLayerNum}_NotifyEmails`
          ) as Record<string, unknown>;
          nextApproverEmail = valueToText(itemEmail[`L${nextLayerNum}_Email`]);
          nextRecipients = readLayerDeliveryRecipients(itemEmail, nextLayerNum);
        } catch {
          nextApproverEmail = "";
        }
        if (!nextApproverEmail) {
          const submittedData = responseData ?? (await spGet(
            token,
            `${SP_SITE_URL}/_api/web/lists/getbytitle('${encodeURIComponent(listName)}')/items(${respId})`
          ) as Record<string, unknown>);
          const result = await resolveLayerAssigneeEmail(
            token,
            nextLayerConfig,
            submittedData,
            currentFormSlug(),
            // The layer just confirmed, and by whom: `submittedData` may be the
            // copy held before that was written.
            { layerNumber: currLayerNum, actedBy: accounts[0]?.username || "" },
          );
          if (result.error) throw new Error(result.error);
          nextApproverEmail = result.email;
          if (nextApproverEmail) {
            const nextLayerPatch: Record<string, unknown> = {};
            nextRecipients = writeLayerRecipientFields(nextLayerPatch, nextLayerConfig, result.emails, nextApproverEmail);
            await spPatch(
              token,
              `${SP_SITE_URL}/_api/web/lists/getbytitle('${encodeURIComponent(listName)}')/items(${respId})`,
              nextLayerPatch,
            );
          }
        }
        if (nextLayerConfig.authMode === "365" && !EMAIL_RE.test(nextApproverEmail)) {
          throw new Error(`Layer ${nextLayerNum} has no valid assignee email. Fix the workflow before advancing.`);
        }
      }

      let pdfUrl: string | undefined;
      let outcomePdf: WorkflowEmailAttachment | undefined;
      if (isFinal) {
        try {
          const pdfData = await loadPdfData(selectedItem, token);
          if (pdfData) {
            pdfData.meta.formStatus = "completed";
            const { generateAndStorePdf } = await import("../../utils/generateFormPdf");
            pdfUrl = await generateAndStorePdf(token, selectedItem.Title, selectedItem.Id, pdfData, {
              onGeneratedBlob: async (blob) => { outcomePdf = await pdfAttachment(blob, selectedItem.Title, selectedItem.Id).catch(() => undefined); },
            });
          }
        } catch {
          // Keep the workflow moving even if PDF generation is unavailable.
        }
      }

      await triggerApprovalNotification(token, {
        formTitle: selectedItem.Title,
        submittedBy: selectedItem.SubmittedBy,
        responseItemId: selectedItem.Id,
        layer: currLayerNum,
        totalLayers,
        action: "approve",
        nextApproverEmail,
        ...(nextRecipients.length ? { nextRecipients } : {}),
        ...(nextLayerConfig?.type ? { nextLayerType: nextLayerConfig.type } : {}),
        ...(nextLayerConfig?.layerNumber ? { nextLayerNumber: nextLayerConfig.layerNumber } : {}),
        ...(nextLayerConfig?.type === "evaluation" ? { nextEmailSchedule: nextLayerConfig.emailSchedule } : {}),
        pdfUrl,
        ...(outcomePdf ? { outcomeAttachments: [outcomePdf] } : {}),
      });

      // Update local state — advance CurrentLayer so item type re-computes correctly
      setPendingItems((prev) => prev.map((i) =>
        i.Id === selectedItem.Id
          ? { ...i, Status: isFinal ? "Completed" : "In Review", FormStatus: isFinal ? "Completed" : "In Review",
              CurrentLayer: isFinal ? currLayerNum : nextLayerNum, PdfUrl: pdfUrl || i.PdfUrl }
          : i
      ));

      // If advancing to a new layer with a different type, update itemCurrentTypes
      if (nextLayerConfig) {
        setItemCurrentTypes((prev) => ({ ...prev, [getPendingItemKey(selectedItem)]: nextLayerConfig.type }));
      }

      setActionSuccess({
        type: "confirmed",
        message: isFinal ? "The evaluation was submitted and the form is complete." : "The evaluation was submitted.",
        pdfUrl,
      });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setActionLoading(false);
    }
  };

  // Handle branch selection
  const handleSelectBranch = async (branchName: string) => {
    if (!token || !selectedItem || !formConfig) return;
    setBranchLoading(true);
    try {
      const listName = selectedItem.Title;
      const respId = selectedItem.Id;
      const patchUrl = `${SP_SITE_URL}/_api/web/lists/getbytitle('${encodeURIComponent(listName)}')/items(${respId})`;

      const configSource = itemLayerConfigsRef.current[getPendingItemKey(selectedItem)]
        || formLayerConfigsRef.current[selectedItem.Title];
      const branch = configSource?.manualBranches?.find((candidate) => candidate.name === branchName);
      const bLayers = branch?.layers ?? configSource?.layers ?? [];
      if (bLayers.length === 0) {
        throw new Error("Selected branch has no approval or evaluation layers.");
      }

      const submittedData = responseData ?? (await spGet(
        token,
        `${SP_SITE_URL}/_api/web/lists/getbytitle('${encodeURIComponent(listName)}')/items(${respId})`
      ) as Record<string, unknown>);
      const resolvedEmails: Record<number, string> = {};
      const resolvedActors: Record<number, string[]> = {};
      const assigneeErrors: string[] = [];
      // A test run's branch goes wholly to the tester: no submitter rule, paper
      // step or shared mailbox applies (resolveLayerAssigneeEmail answers it).
      const tester = testRunAssignee(submittedData);
      for (const layer of bLayers) {
        const routed = tester ? null : resolveEvaluationSubmitterRouting(layer, submittedData);
        if (routed?.manualPaper) {
          resolvedEmails[layer.layerNumber] = routed.sendToConfiguredSender ? CONFIGURED_SENDER_EMAIL : "";
          continue;
        }
        if (routed?.email) {
          resolvedEmails[layer.layerNumber] = routed.email;
          continue;
        }
        const result = await resolveLayerAssigneeEmail(
          token,
          layer,
          submittedData,
          currentFormSlug(),
          previousStepFor(bLayers, layer.layerNumber),
          configSource,
        );
        if (result.error) assigneeErrors.push(result.error);
        if (result.email) resolvedEmails[layer.layerNumber] = result.email;
        if (result.emails.length > 0) resolvedActors[layer.layerNumber] = result.emails;
      }
      if (assigneeErrors.length > 0) {
        throw new Error(`Cannot start branch: ${assigneeErrors.join(" ")}`);
      }
      const firstLayerNumber = bLayers[0]?.layerNumber ?? 1;
      const maxLayerNumber = Math.max(...bLayers.map((layer) => layer.layerNumber), firstLayerNumber);

      const patchBody: Record<string, unknown> = {
        SelectedBranch: branchName,
        FormStatus: SP_FORM_STATUS.IN_REVIEW,
        Status: SP_FORM_STATUS.IN_REVIEW,
        CurrentLayer: firstLayerNumber,
        CurrentApprovalLayer: firstLayerNumber,
      };
      for (const layer of bLayers) {
        const routed = tester ? null : resolveEvaluationSubmitterRouting(layer, submittedData);
        const resolvedEmail = resolvedEmails[layer.layerNumber] || "";
        patchBody[`L${layer.layerNumber}_Status`] = routed?.manualPaper || shouldUseManualPaperForSender(layer, resolvedEmail)
          ? manualPaperStatusForLayer(layer)
          : SP_LAYER_STATUS.PENDING;
        if (resolvedEmail) {
          writeLayerRecipientFields(patchBody, tester ? { layerNumber: layer.layerNumber } : layer, resolvedActors[layer.layerNumber] ?? [resolvedEmail], resolvedEmail);
        }
      }

      await ensureWorkflowColumns(token, listName, maxLayerNumber);
      // SharePoint needs a moment after adding columns before they can be written
      await new Promise((r) => setTimeout(r, 1500));
      await spPatch(token, patchUrl, patchBody);

      const firstApproverEmail = resolvedEmails[firstLayerNumber] || "";
      if (firstApproverEmail) {
        // Where the first layer's notice is aimed — the shared mailbox alone for
        // a notify-only layer — read back from the fields just written above.
        const firstRecipients = readLayerDeliveryRecipients(patchBody, firstLayerNumber);
        await triggerApprovalNotification(token, {
          formTitle: selectedItem.Title,
          submittedBy: selectedItem.SubmittedBy,
          responseItemId: selectedItem.Id,
          layer: firstLayerNumber,
          totalLayers: bLayers.length,
          action: "submit",
          nextApproverEmail: firstApproverEmail,
          ...(firstRecipients.length ? { nextRecipients: firstRecipients } : {}),
          ...(bLayers[0]?.type ? { nextLayerType: bLayers[0].type } : {}),
          ...(bLayers[0]?.type === "evaluation" ? { nextEmailSchedule: bLayers[0].emailSchedule } : {}),
          responseListTitle: listName,
          // No reviewLink: the notification resolves the first layer's own
          // /approval or /eval link from the record it has just written,
          // including the binding a public layer needs. This used to send the
          // admin workspace URL, which the reviewer cannot open and which
          // named the submission by an id they could retype.
        });
      }

      const updatedItem: PendingItem = {
        ...selectedItem,
        SelectedBranch: branchName,
        FormStatus: SP_FORM_STATUS.IN_REVIEW,
        Status: SP_FORM_STATUS.IN_REVIEW,
        CurrentLayer: firstLayerNumber,
        CurrentApprovalLayer: firstLayerNumber,
        L1_Status: firstLayerNumber === 1 ? SP_LAYER_STATUS.PENDING : selectedItem.L1_Status,
      };
      setPendingItems((prev) => prev.map((i) => i.Id === selectedItem.Id ? updatedItem : i));
      await loadItemDetails(updatedItem);
    } catch (e) { setError((e as Error).message); }
    finally { setBranchLoading(false); }
  };

  const handleForceResend = async (item: PendingItem, overrideRecipient?: string): Promise<boolean> => {
    if (!token || !isSuperuser) return false;
    const manualRecipient = overrideRecipient?.trim() || "";
    if (manualRecipient && !EMAIL_RE.test(manualRecipient)) {
      setError("Enter a valid approver or evaluator email address before sending.");
      return false;
    }
    const itemKey = getPendingItemKey(item);
    setResendingItemKey(itemKey);
    setEmailNotice("");
    setError("");
    try {
      const rawItem = await spGet(
        token,
        `${SP_SITE_URL}/_api/web/lists/getbytitle('${encodeURIComponent(item.Title)}')/items(${item.Id})`
      ) as Record<string, unknown>;
      const currentLayerNumber = Number(rawItem.CurrentLayer || rawItem.CurrentApprovalLayer || item.CurrentLayer || item.CurrentApprovalLayer || 0);
      const configSource = itemLayerConfigsRef.current[itemKey] || formLayerConfigsRef.current[item.Title];
      const activeLayers = getActiveLayers(configSource, valueToText(rawItem.SelectedBranch) || item.SelectedBranch);
      const currentLayer = activeLayers.find((layer) => layer.layerNumber === currentLayerNumber);
      if (!currentLayer) throw new Error(`Layer ${currentLayerNumber} is not available in the workflow configuration.`);
      // A parked step has no link the reviewer page would accept, so naming
      // someone here would mail them a page that turns them away.
      if (manualRecipient && isNeedsRoutingStatus(valueToText(rawItem[`L${currentLayerNumber}_Status`]))) {
        throw new Error(PARKED_STEP_ADDRESS_MESSAGE);
      }

      let recipient = manualRecipient || valueToText(rawItem[`L${currentLayerNumber}_Email`]);
      if (!EMAIL_RE.test(recipient)) {
        const resolved = await resolveLayerAssigneeEmail(
          token,
          currentLayer,
          rawItem,
          currentFormSlug(),
          previousStepFor(activeLayers, currentLayerNumber),
          configSource,
        );
        if (resolved.error) throw new Error(resolved.error);
        recipient = resolved.email;
        if (recipient) {
          await spPatch(
            token,
            `${SP_SITE_URL}/_api/web/lists/getbytitle('${encodeURIComponent(item.Title)}')/items(${item.Id})`,
            { [`L${currentLayerNumber}_Email`]: recipient },
          );
        }
      }
      if (!EMAIL_RE.test(recipient)) {
        throw new Error(`Layer ${currentLayerNumber} has no valid approver or evaluator email.`);
      }

      const updatedAt = new Date().toISOString();
      const itemUrl = `${SP_SITE_URL}/_api/web/lists/getbytitle('${encodeURIComponent(item.Title)}')/items(${item.Id})`;
      const patchBody: Record<string, unknown> = {};
      // A manual override names one person, plus whoever acts on their behalf;
      // otherwise keep whatever actor set the layer already resolved to and just
      // refresh the delivery list.
      const resendActors = manualRecipient
        ? shouldUseManualPaperForSender(currentLayer, recipient) ? [recipient] : await withDirectoryStandIns(token, recipient)
        : parseValidEmailList(rawItem[`L${currentLayerNumber}_Emails`] || recipient);
      const resendRecipients = writeLayerRecipientFields(patchBody, currentLayer, resendActors, recipient);
      // A different address typed here is a hand reassignment; without saying so
      // the routing check would put the routed person back and mail them instead.
      const handAssignment = manualRecipient
        ? typedAddressAssignment(rawItem, {
          layer: currentLayerNumber,
          email: manualRecipient,
          updatedBy: accounts[0]?.username || accounts[0]?.name || "SYSTEM",
          updatedAt,
          submittedAt: item.SubmittedAt,
        })
        : null;
      if (handAssignment) patchBody.WorkflowAssignmentData = handAssignment;
      // Retrigger as paper/manual when the current recipient is the paper mailbox,
      // even if the stored status was never flagged (e.g. legacy submissions).
      const wantsManualPaper = shouldUseManualPaperForSender(currentLayer, recipient);
      if (wantsManualPaper && !isManualPaperWorkflowStatus(rawItem[`L${currentLayerNumber}_Status`])) {
        patchBody[`L${currentLayerNumber}_Status`] = manualPaperStatusForLayer(currentLayer);
      }
      if (getScheduledWorkflowEmail(rawItem.WorkflowEmailSchedule, currentLayerNumber)) {
        patchBody.WorkflowEmailSchedule = JSON.stringify(updateScheduledWorkflowEmailRecipient(
          rawItem.WorkflowEmailSchedule,
          currentLayerNumber,
          joinEmailList(resendRecipients.length ? resendRecipients : [recipient]),
          updatedAt,
        ));
      }
      // Reuses the binding the record already carries, so resending a notice does
      // not kill the link the reviewer is holding; mints one only when there is
      // none, which is how a submission from before bindings existed gets one.
      const resendLinkToken = ensureLinkToken(currentLayer, rawItem, currentLayerNumber, patchBody);
      await ensureWorkflowColumns(token, item.Title, Math.max(currentLayerNumber, activeLayers.length || 0));
      await spPatch(token, itemUrl, patchBody);

      const cfg = await getFormConfigByTitle(token, item.Title) as FormConfig | null;
      const publicToken = currentLayer.publicToken || "";
      const formSlug = valueToText(cfg?.Slug);
      const reviewLink = buildWorkflowReviewLink({
        baseUrl: window.location.origin,
        layerType: currentLayer.type,
        authMode: currentLayer.authMode,
        publicToken,
        formSlug,
        responseItemId: item.Id,
        layerNumber: currentLayerNumber,
        linkToken: resendLinkToken,
      });

      const currentLayerStatus = valueToText(rawItem[`L${currentLayerNumber}_Status`]);
      const isManualPaperEmail = isManualPaperWorkflowStatus(currentLayerStatus) || wantsManualPaper;
      let manualPdfUrl = "";
      let attachments: WorkflowEmailAttachment[] | undefined;
      if (isManualPaperEmail) {
        const pdfData = await loadPdfData(item, token);
        if (!pdfData) throw new Error("Could not load the submission data needed to build the manual PDF attachment.");
        pdfData.meta.formStatus = item.FormStatus || item.Status || "submitted";
        pdfData.pdfConfig = {
          ...(pdfData.pdfConfig ?? {
            title: "Manual Workflow Form",
            deliveryMethod: "sharepoint",
          }),
          enabled: true,
          title: pdfData.pdfConfig?.title || "Manual Workflow Form",
          deliveryMethod: pdfData.pdfConfig?.deliveryMethod || "sharepoint",
          includeEmptyEvaluationFields: true,
          ...manualPaperDesign(item.Title),
          showApproverChain: pdfData.pdfConfig?.showApproverChain ?? true,
          showEvaluationDetails: pdfData.pdfConfig?.showEvaluationDetails ?? true,
          showSignatures: pdfData.pdfConfig?.showSignatures ?? true,
          showStatusBadge: pdfData.pdfConfig?.showStatusBadge ?? true,
        };
        const existingPdfUrl = item.PdfUrl || valueToText(rawItem.PdfUrl);
        const { generateAndStorePdf } = await import("../../utils/generateFormPdf");
        manualPdfUrl = await generateAndStorePdf(token, item.Title, item.Id, pdfData, {
          replaceExistingPdfUrl: existingPdfUrl || undefined,
          onGeneratedBlob: async (blob) => {
            attachments = [{
              name: safePdfFileName(item.Title, item.Id),
              contentType: "application/pdf",
              contentBytes: await blobToBase64(blob),
            }];
          },
        });
        if (!attachments?.length) {
          throw new Error("Could not build the manual PDF attachment.");
        }
      }

      // The same request going again to the same people reads as a resend;
      // a first send, or a typed new address, stays the ordinary request.
      const earlierSend = manualRecipient ? undefined : getWorkflowEmailStatus(rawItem.WorkflowEmailLog, currentLayerNumber);
      const firstSentAt = earlierSend?.status === "sent" ? earlierSend.sentAt || earlierSend.lastAttemptAt : "";
      const resend = firstSentAt
        ? { firstSentAt, daysWaiting: Math.max(0, calendarDaysBetween(new Date(firstSentAt), new Date())) }
        : undefined;

      const notification = await triggerApprovalNotification(token, {
        ...(resend ? { resend } : {}),
        formTitle: item.Title,
        submittedBy: item.SubmittedBy,
        responseItemId: item.Id,
        layer: currentLayerNumber,
        totalLayers: activeLayers.length || item.totalLayers || currentLayerNumber,
        action: "submit",
        nextApproverEmail: recipient,
        ...(resendRecipients.length ? { nextRecipients: resendRecipients } : {}),
        nextLayerType: currentLayer.type,
        reviewLink,
        ...(manualPdfUrl ? { pdfUrl: manualPdfUrl } : {}),
        ...(attachments ? { attachments } : {}),
        responseListTitle: item.Title,
        throwOnEmailError: true,
      });

      const refreshed = await spGet(
        token,
        `${itemUrl}?$select=WorkflowEmailLog,WorkflowEmailSchedule,L${currentLayerNumber}_Email`
      ) as Record<string, unknown>;
      const workflowEmailLog = valueToText(refreshed.WorkflowEmailLog);
      const workflowEmailSchedule = valueToText(refreshed.WorkflowEmailSchedule);
      const refreshedRecipient = valueToText(refreshed[`L${currentLayerNumber}_Email`]) || recipient;
      setPendingItems((previous) => previous.map((current) =>
        getPendingItemKey(current) === itemKey
          ? { ...current, WorkflowEmailLog: workflowEmailLog, WorkflowEmailSchedule: workflowEmailSchedule, ...(manualPdfUrl ? { PdfUrl: manualPdfUrl } : {}), ...(handAssignment ? { WorkflowAssignmentData: handAssignment } : {}) }
          : current
      ));
      setSelectedItem((current) =>
        current && getPendingItemKey(current) === itemKey
          ? { ...current, WorkflowEmailLog: workflowEmailLog, WorkflowEmailSchedule: workflowEmailSchedule, ...(manualPdfUrl ? { PdfUrl: manualPdfUrl } : {}), ...(handAssignment ? { WorkflowAssignmentData: handAssignment } : {}) }
          : current
      );
      setCompletedLayers((previous) => ({
        ...previous,
        [currentLayerNumber]: {
          ...(previous[currentLayerNumber] || { status: "" }),
          email: refreshedRecipient,
        },
      }));
      setManualEmailRecipient(refreshedRecipient);
      if (selectedLayerAccess?.currentLayerNumber === currentLayerNumber) {
        setSelectedLayerAccess({
          ...selectedLayerAccess,
          assignedEmail: refreshedRecipient.toLowerCase(),
        });
      }
      if (notification.held) {
        // The routing check kept the request from going out (api/send-email.ts).
        setError(workflowEmailHoldMessage(notification.held));
        return false;
      }
      setEmailNotice(
        isManualPaperEmail
          ? `Paper/manual ${currentLayer.type === "evaluation" ? "evaluation" : "approval"} sent to ${refreshedRecipient}.`
          : `Workflow email sent to ${refreshedRecipient}.`,
      );
      return true;
    } catch (error) {
      setError(error instanceof Error ? error.message : "Could not resend the workflow email.");
      return false;
    } finally {
      setResendingItemKey("");
    }
  };

  const currentLayerOf = (rawItem: Record<string, unknown>, item: PendingItem): number =>
    Number(rawItem.CurrentLayer || rawItem.CurrentApprovalLayer || item.CurrentLayer || item.CurrentApprovalLayer || 0) || 1;

  /** Compares one layer's saved actors with what routing picks now. Reads only; writes nothing. */
  const inspectLayerRouting = (
    rawItem: Record<string, unknown>,
    layer: LayerConfigItem,
    currentLayerNumber: number,
  ): Promise<RoutingInspection> => {
    const configSource = itemLayerConfigsRef.current[getPendingItemKey(selectedItem as PendingItem)]
      || formLayerConfigsRef.current[selectedItem?.Title ?? ""];
    const reader = createApprovalDirectoryReader(token ?? "");
    return inspectSharedLayerRouting(layer as InspectableLayer, rawItem, currentLayerNumber, {
      resolveLayer: (target, item) =>
        resolveLayerAssigneeEmail(token ?? "", target as unknown as LayerConfigItem, item, currentFormSlug()),
      loadSubjectDirectory: async () => {
        // The form's own question titles say what each answer is far better
        // than the stored column names do.
        const questions: { name: string; title: string }[] = [];
        forEachSurveyElement(surveyJson, (element) => {
          const name = typeof element.name === "string" ? element.name : "";
          if (name) questions.push({ name, title: typeof element.title === "string" ? element.title : name });
        });
        const directory = await loadApprovalDirectory(token ?? "");
        return {
          usable: directory.usable,
          rows: directory.rows.filter((row) => row.isActive && row.confirmed),
          questions,
          layerConfig: configSource,
        };
      },
      lookupPerson: reader.lookupPerson,
      lookupSwitchedOff: reader.lookupSwitchedOff,
      paperMailbox: CONFIGURED_MANUAL_PAPER_EMAIL,
    });
  };

  const handleCheckRouting = async () => {
    if (!token || !selectedItem || !isSuperuser) return;
    setRoutingChecking(true);
    setError("");
    setEmailNotice("");
    try {
      const itemUrl = `${SP_SITE_URL}/_api/web/lists/getbytitle('${encodeURIComponent(selectedItem.Title)}')/items(${selectedItem.Id})`;
      const rawItem = await spGet(token, itemUrl) as Record<string, unknown>;
      // The automatic-checks list reads the row's log, so show the freshly read one.
      const freshAssignments = valueToText(rawItem.WorkflowAssignmentData);
      const checkedKey = getPendingItemKey(selectedItem);
      const withFreshLog = (current: PendingItem): PendingItem => getPendingItemKey(current) === checkedKey
        && freshAssignments !== (current.WorkflowAssignmentData || "")
        ? { ...current, WorkflowAssignmentData: freshAssignments }
        : current;
      setPendingItems((previous) => previous.map(withFreshLog));
      setSelectedItem((current) => current ? withFreshLog(current) : current);
      if (isTerminalWorkflowStatus(rawItem.FormStatus || rawItem.Status)) {
        setRoutingVerdicts([]);
        return;
      }
      const currentLayerNumber = currentLayerOf(rawItem, selectedItem);
      const verdicts: LayerRoutingVerdict[] = [];
      for (const layer of [...selectedActiveLayers].sort((a, b) => a.layerNumber - b.layerNumber)) {
        if (layer.layerNumber < currentLayerNumber || isTerminalWorkflowStatus(rawItem[`L${layer.layerNumber}_Status`])) continue;
        verdicts.push((await inspectLayerRouting(rawItem, layer, currentLayerNumber)).verdict);
      }
      setRoutingVerdicts(verdicts);
    } catch (checkError) {
      setError(checkError instanceof Error ? checkError.message : "Could not check the routing.");
    } finally {
      setRoutingChecking(false);
    }
  };

  /**
   * Corrects who may act on one layer to what routing picks. A correction only:
   * the layer's status is untouched, nothing is sent, and a scheduled email keeps
   * its due date — only its recipient changes.
   */
  const handleFixRouting = async (layerNumber: number) => {
    if (!token || !selectedItem || !isSuperuser) return;
    setRoutingFixingLayer(layerNumber);
    setError("");
    setEmailNotice("");
    try {
      const itemKey = getPendingItemKey(selectedItem);
      const itemUrl = `${SP_SITE_URL}/_api/web/lists/getbytitle('${encodeURIComponent(selectedItem.Title)}')/items(${selectedItem.Id})`;
      // Re-read and re-resolve rather than trusting what the page showed: the
      // layer may have moved on, or been reassigned, since the check ran.
      const rawItem = await spGet(token, itemUrl) as Record<string, unknown>;
      const currentLayerNumber = currentLayerOf(rawItem, selectedItem);
      const targetLayer = selectedActiveLayers.find((layer) => layer.layerNumber === layerNumber);
      if (!targetLayer) throw new Error(`Layer ${layerNumber} is not available in this submission's workflow.`);
      if (
        layerNumber < currentLayerNumber
        || isTerminalWorkflowStatus(rawItem[`L${layerNumber}_Status`])
        || isTerminalWorkflowStatus(rawItem.FormStatus || rawItem.Status)
      ) {
        throw new Error(`Layer ${layerNumber} is already complete and cannot be corrected.`);
      }

      const { verdict, routedPrimary } = await inspectLayerRouting(rawItem, targetLayer, currentLayerNumber);
      if (verdict.kind === "match") {
        setRoutingVerdicts((previous) => previous?.map((entry) => entry.layer === layerNumber ? verdict : entry) ?? previous);
        setEmailNotice(`Layer ${layerNumber} already matches routing. Nothing was changed.`);
        return;
      }
      if (verdict.kind !== "mismatch") {
        throw new Error(verdict.note || `Layer ${layerNumber} cannot be corrected automatically.`);
      }

      const updatedAt = new Date().toISOString();
      const updatedBy = accounts[0]?.username || accounts[0]?.name || "SYSTEM";
      const patchBody: Record<string, unknown> = {};
      // Replaces the whole actor set, so a former co-assignee loses access too.
      const recipients = writeLayerRecipientFields(patchBody, targetLayer, verdict.routed, routedPrimary);
      const assignmentData = setWorkflowAssignmentOverride(rawItem.WorkflowAssignmentData, {
        layer: layerNumber,
        email: routedPrimary,
        reason: "Corrected to match routing",
        updatedAt,
        updatedBy,
        source: "resolved",
        previous: {
          email: valueToText(rawItem[`L${layerNumber}_Email`]) || routedPrimary,
          source: "resolved",
          updatedBy: "SYSTEM",
          updatedAt: selectedItem.SubmittedAt || updatedAt,
        },
      });
      patchBody.WorkflowAssignmentData = JSON.stringify(assignmentData);
      // Only an email still waiting to go out is redirected, and only its
      // recipient: dueAt stays exactly as it was.
      const schedule = getScheduledWorkflowEmail(rawItem.WorkflowEmailSchedule, layerNumber);
      if (schedule?.status === "scheduled") {
        patchBody.WorkflowEmailSchedule = JSON.stringify(updateScheduledWorkflowEmailRecipient(
          rawItem.WorkflowEmailSchedule,
          layerNumber,
          // The whole delivery list, stand-ins included, as the server writes it.
          (recipients.length ? recipients : [routedPrimary]).join(", "),
          updatedAt,
        ));
      }

      await ensureWorkflowColumns(
        token,
        selectedItem.Title,
        Math.max(layerNumber, ...selectedActiveLayers.map((layer) => layer.layerNumber)),
      );
      await spPatch(token, itemUrl, patchBody);

      setLayerFields((previous) => ({
        ...previous,
        ...Object.fromEntries(Object.entries(patchBody).filter(([key]) => /^L\d+_/.test(key))),
      }));
      const serializedAssignments = JSON.stringify(assignmentData);
      const serializedSchedule = typeof patchBody.WorkflowEmailSchedule === "string"
        ? patchBody.WorkflowEmailSchedule
        : selectedItem.WorkflowEmailSchedule;
      const applyToItem = (current: PendingItem): PendingItem => ({
        ...current,
        WorkflowAssignmentData: serializedAssignments,
        WorkflowEmailSchedule: serializedSchedule,
      });
      setCompletedLayers((previous) => ({
        ...previous,
        [layerNumber]: { ...(previous[layerNumber] || { status: "" }), email: routedPrimary },
      }));
      setPendingItems((previous) => previous.map((current) => getPendingItemKey(current) === itemKey ? applyToItem(current) : current));
      setSelectedItem((current) => current && getPendingItemKey(current) === itemKey ? applyToItem(current) : current);
      if (layerNumber === currentLayerNumber) {
        setManualEmailRecipient(recipients[0] || routedPrimary);
        setSelectedLayerAccess((previous) => previous ? {
          ...previous,
          assignedEmail: verdict.routed.length > 1 ? verdict.routed.join(", ") : routedPrimary.toLowerCase(),
          allowed: previous.override || isLayerActor(normalizeEmailAddress(accounts[0]?.username), verdict.routed, routedPrimary),
        } : previous);
      }
      setRoutingVerdicts((previous) => previous?.map((entry) =>
        entry.layer === layerNumber ? { ...entry, kind: "match", saved: verdict.routed } : entry,
      ) ?? previous);
      setEmailNotice(
        `Layer ${layerNumber} now routes to ${verdict.routed.join(", ")}.`
        + (schedule?.status === "scheduled" ? ` The scheduled email still goes out on ${formatDateTime(schedule.dueAt)}.` : " No email was sent."),
      );
    } catch (fixError) {
      setError(fixError instanceof Error ? fixError.message : "Could not correct the routing.");
    } finally {
      setRoutingFixingLayer(0);
    }
  };

  /**
   * Names one person for one step of one submission: the Reconfigure save, and
   * Email schedule's "Set reviewer" for many at once. Throws when the step
   * cannot be changed; sets no notice of its own, so a batch can sum them up.
   */
  const saveStepAssignment = async (
    item: PendingItem,
    activeLayers: LayerConfigItem[],
    input: WorkflowAssignmentSaveInput,
  ): Promise<{ notice: string; held?: string; patchBody: Record<string, unknown>; currentLayerNumber: number; isPaper: boolean }> => {
    if (!token) throw new Error("Not signed in.");
    const email = input.email.trim();
    const itemKey = getPendingItemKey(item);
    const itemUrl = `${SP_SITE_URL}/_api/web/lists/getbytitle('${encodeURIComponent(item.Title)}')/items(${item.Id})`;
    const rawItem = await spGet(token, itemUrl) as Record<string, unknown>;
    const currentLayerNumber = Number(
      rawItem.CurrentLayer
      || rawItem.CurrentApprovalLayer
      || item.CurrentLayer
      || item.CurrentApprovalLayer
      || 0,
    );
    if (input.layer < currentLayerNumber) {
      throw new Error("Completed or earlier workflow layers cannot be reassigned.");
    }
    if (isTerminalWorkflowStatus(rawItem[`L${input.layer}_Status`])) {
      throw new Error(`Layer ${input.layer} is already complete and cannot be reassigned.`);
    }

    const targetLayer = activeLayers.find((layer) => layer.layerNumber === input.layer);
    if (!targetLayer) {
      throw new Error(`Layer ${input.layer} is not available in this submission's workflow.`);
    }

    const updatedAt = new Date().toISOString();
    const updatedBy = accounts[0]?.username || accounts[0]?.name || "SYSTEM";
    const assignmentData = setWorkflowAssignmentOverride(rawItem.WorkflowAssignmentData, {
      ...input,
      email,
      updatedAt,
      updatedBy,
      previous: {
        email: valueToText(rawItem[`L${input.layer}_Email`]) || email,
        source: "resolved",
        updatedBy: "SYSTEM",
        updatedAt: item.SubmittedAt || updatedAt,
      },
    });
    const isManualPaperAssignment = input.forcePaper === true || shouldUseManualPaperForSender(targetLayer, email);
    // Parked because the directory had no approver for this submitter. Naming
    // one is what the layer was waiting for, so it starts here rather than
    // staying flagged with nobody ever told about it.
    const wasParked = isNeedsRoutingStatus(valueToText(rawItem[`L${input.layer}_Status`]));
    const patchBody: Record<string, unknown> = {
      WorkflowAssignmentData: JSON.stringify(assignmentData),
    };
    // Naming one person replaces the layer's whole actor set: anyone who
    // shared it (co-evaluators, an expanded distribution list, the previous
    // person's PA) must lose access, not merely stop being the primary. The
    // new person's own stand-ins come with them.
    const assignedActors = isManualPaperAssignment ? [email] : await withDirectoryStandIns(token, email);
    const assignedRecipients = writeLayerRecipientFields(patchBody, targetLayer, assignedActors, email);
    if (isManualPaperAssignment) {
      // Assigned to the paper/manual mailbox — flag this layer for paper handling.
      patchBody[`L${input.layer}_Status`] = manualPaperStatusForLayer(targetLayer);
    } else if (isManualPaperWorkflowStatus(rawItem[`L${input.layer}_Status`]) || wasParked) {
      // Reassigned away from the paper mailbox, or routed at last — either way
      // the layer becomes an ordinary pending review.
      patchBody[`L${input.layer}_Status`] = SP_LAYER_STATUS.PENDING;
    }
    if (wasParked && "RoutingNotes" in rawItem) {
      // The reason explained why the layer was waiting; it no longer is. Guarded
      // on the column existing, since lists provisioned before it do not have it
      // and patching an unknown field would fail the whole save.
      patchBody.RoutingNotes = removeRoutingNoteForLayer(valueToText(rawItem.RoutingNotes), input.layer);
    }
    // A parked layer never had an action link minted for it, because there was
    // nobody to send one to. Mint it now, in the same write as the assignment.
    const assignedLinkToken = wasParked && input.layer === currentLayerNumber
      ? ensureLinkToken(targetLayer, rawItem, input.layer, patchBody)
      : "";
    if (getScheduledWorkflowEmail(rawItem.WorkflowEmailSchedule, input.layer)) {
      // Same date, new people: the scheduled email follows the new set.
      patchBody.WorkflowEmailSchedule = JSON.stringify(updateScheduledWorkflowEmailRecipient(
        rawItem.WorkflowEmailSchedule,
        input.layer,
        joinEmailList(assignedRecipients.length ? assignedRecipients : [email]),
        updatedAt,
      ));
    }

    const maximumLayerNumber = Math.max(
      input.layer,
      ...activeLayers.map((layer) => layer.layerNumber),
    );
    await ensureWorkflowColumns(token, item.Title, maximumLayerNumber);
    await spPatch(token, itemUrl, patchBody);

    const serializedAssignments = JSON.stringify(assignmentData);
    const serializedSchedule = typeof patchBody.WorkflowEmailSchedule === "string"
      ? patchBody.WorkflowEmailSchedule
      : item.WorkflowEmailSchedule;
    const newLayerStatus = patchBody[`L${input.layer}_Status`];
    // The paper toggle reads the layer's status, so it must see the change.
    const withStatus = (current: PendingItem): PendingItem => typeof newLayerStatus === "string"
      ? { ...current, layerStatuses: { ...current.layerStatuses, [input.layer]: newLayerStatus } }
      : current;
    const refreshed = (current: PendingItem): PendingItem => withStatus({
      ...current,
      WorkflowAssignmentData: serializedAssignments,
      WorkflowEmailSchedule: serializedSchedule,
    });
    setPendingItems((previous) => previous.map((current) =>
      getPendingItemKey(current) === itemKey ? refreshed(current) : current
    ));
    setSelectedItem((current) =>
      current && getPendingItemKey(current) === itemKey ? refreshed(current) : current
    );

    const done = { patchBody, currentLayerNumber, isPaper: isManualPaperAssignment };
    if (isManualPaperAssignment && input.layer === currentLayerNumber) {
      // The active layer now routes to the paper/manual mailbox — deliver the
      // manual approval/evaluation notice with the generated PDF straight away.
      await handleForceResend(item, email);
      return { ...done, notice: `Layer ${input.layer} flagged for manual/paper handling.` };
    }
    if (wasParked && input.layer === currentLayerNumber) {
      // Start the layer exactly as it would have started at submission time if
      // the directory had held an answer: same notice, same link, and the same
      // delay setting — an evaluation set to "3 months" is scheduled, not sent.
      const cfg = await getFormConfigByTitle(token, item.Title) as FormConfig | null;
      const reviewLink = buildWorkflowReviewLink({
        baseUrl: window.location.origin,
        layerType: targetLayer.type,
        authMode: targetLayer.authMode,
        publicToken: targetLayer.publicToken || "",
        formSlug: valueToText(cfg?.Slug),
        responseItemId: item.Id,
        layerNumber: input.layer,
        linkToken: assignedLinkToken,
      });
      // The wait is measured from when the layer went live, not from this
      // click, so an admin's delay cannot move a real evaluation date.
      const previousLayerNumber = activeLayers
        .map((layer) => layer.layerNumber)
        .filter((layerNumber) => layerNumber < input.layer)
        .sort((a, b) => a - b)
        .pop();
      const emailSchedule = targetLayer.type === "evaluation" ? targetLayer.emailSchedule : undefined;
      const notification = await triggerApprovalNotification(token, {
        formTitle: item.Title,
        submittedBy: item.SubmittedBy,
        responseItemId: item.Id,
        layer: input.layer,
        totalLayers: activeLayers.length || item.totalLayers || input.layer,
        action: "submit",
        nextApproverEmail: email,
        ...(assignedRecipients.length ? { nextRecipients: assignedRecipients } : {}),
        nextLayerType: targetLayer.type,
        reviewLink,
        ...(emailSchedule ? { nextEmailSchedule: emailSchedule } : {}),
        scheduleAnchor: resolveLayerActivatedAt(rawItem, previousLayerNumber).toISOString(),
        responseListTitle: item.Title,
        throwOnEmailError: true,
      });
      if (notification.held) {
        // The reassignment is saved; only its email was held by the routing check.
        return { ...done, notice: `Layer ${input.layer} routed to ${email}.`, held: workflowEmailHoldMessage(notification.held) };
      }
      const scheduled = emailSchedule && emailSchedule.mode !== "immediate";
      return {
        ...done,
        notice: scheduled
          ? `Layer ${input.layer} routed to ${email}. The evaluation email is scheduled, not sent now — same wait as any other submission of this form.`
          : `Layer ${input.layer} routed to ${email}, and the notice has been sent.`,
      };
    }
    return {
      ...done,
      notice: `Layer ${input.layer} ${targetLayer.type === "evaluation" ? "evaluator" : "approver"} updated${isManualPaperAssignment ? " and flagged for manual/paper handling" : ""}${wasParked ? " and routed" : ""} for this submission only.`,
    };
  };

  const handleSaveWorkflowAssignment = async (input: WorkflowAssignmentSaveInput): Promise<boolean> => {
    if (!token || !selectedItem || !isSuperuser) return false;
    const email = input.email.trim();
    if (!EMAIL_RE.test(email)) {
      setError("Enter a valid approver or evaluator email address.");
      return false;
    }

    setAssignmentSaving(true);
    setError("");
    setEmailNotice("");
    try {
      const result = await saveStepAssignment(selectedItem, selectedActiveLayers, { ...input, email });
      const { patchBody, currentLayerNumber } = result;
      setLayerFields((previous) => ({
        ...previous,
        ...Object.fromEntries(Object.entries(patchBody).filter(([key]) => /^L\d+_/.test(key))),
      }));
      const newLayerStatus = patchBody[`L${input.layer}_Status`];
      setCompletedLayers((previous) => ({
        ...previous,
        [input.layer]: {
          ...(previous[input.layer] || { status: "" }),
          email,
          ...(typeof newLayerStatus === "string" ? { status: newLayerStatus } : {}),
        },
      }));
      if (input.layer === currentLayerNumber) {
        setManualEmailRecipient(email);
        setSelectedLayerAccess((previous) => previous ? {
          ...previous,
          assignedEmail: email.toLowerCase(),
          allowed: true,
          override: true,
        } : previous);
      }
      // A paper hand-off reports through handleForceResend's own notice.
      if (!(result.isPaper && input.layer === currentLayerNumber)) setEmailNotice(result.notice);
      if (result.held) setError(result.held);
      return true;
    } catch (error) {
      setError(error instanceof Error ? error.message : "Could not update this workflow assignment.");
      return false;
    } finally {
      setAssignmentSaving(false);
    }
  };

  /**
   * Puts the current step on paper, or takes it back online.
   *
   * On paper is an assignment to the paper mailbox, so it reuses the reassign
   * path: the step is flagged manual and the paper notice goes out with the PDF.
   * Back online needs a person to act, so it reassigns to the address given and
   * emails them the step's link straight away.
   */
  const handleTogglePaperEvaluation = async (toPaper: boolean, onlineEmail?: string) => {
    if (!selectedItem || !currentLayerConfig) return;
    const layer = currentLayerConfig.layerNumber;
    if (toPaper) {
      await handleSaveWorkflowAssignment({ layer, email: PAPER_TOGGLE_MAILBOX, reason: "Switched to paper evaluation", forcePaper: true });
      return;
    }
    const email = (onlineEmail ?? "").trim();
    const saved = await handleSaveWorkflowAssignment({ layer, email, reason: "Switched back to online evaluation" });
    if (saved) await handleForceResend(selectedItem, email);
  };

  const handleSaveCustomEmailDate = async () => {
    if (!token || !selectedItem || !isSuperuser) return;
    if (!isValidFutureScheduleDate(customEmailDate)) {
      setError("Evaluator email date must be now or later.");
      return;
    }
    setScheduleSaving(true);
    setError("");
    setEmailNotice("");
    try {
      const itemKey = getPendingItemKey(selectedItem);
      const rawItem = await spGet(
        token,
        `${SP_SITE_URL}/_api/web/lists/getbytitle('${encodeURIComponent(selectedItem.Title)}')/items(${selectedItem.Id})`
      ) as Record<string, unknown>;
      const currentLayerNumber = Number(rawItem.CurrentLayer || rawItem.CurrentApprovalLayer || selectedItem.CurrentLayer || selectedItem.CurrentApprovalLayer || 0);
      const configSource = itemLayerConfigsRef.current[itemKey] || formLayerConfigsRef.current[selectedItem.Title];
      const activeLayers = getActiveLayers(configSource, valueToText(rawItem.SelectedBranch) || selectedItem.SelectedBranch);
      const currentLayer = activeLayers.find((layer) => layer.layerNumber === currentLayerNumber);
      if (!currentLayer || currentLayer.type !== "evaluation") {
        throw new Error("Only the active evaluation layer can be scheduled.");
      }
      if (manualEmailRecipient.trim() && isNeedsRoutingStatus(valueToText(rawItem[`L${currentLayerNumber}_Status`]))) {
        throw new Error(PARKED_STEP_ADDRESS_MESSAGE);
      }

      let recipient = manualEmailRecipient.trim() || valueToText(rawItem[`L${currentLayerNumber}_Email`]);
      if (recipient && !EMAIL_RE.test(recipient)) throw new Error("Enter a valid evaluator email address.");
      if (!EMAIL_RE.test(recipient)) {
        const resolved = await resolveLayerAssigneeEmail(
          token,
          currentLayer,
          rawItem,
          currentFormSlug(),
          previousStepFor(activeLayers, currentLayerNumber),
          configSource,
        );
        if (resolved.error) throw new Error(resolved.error);
        recipient = resolved.email;
      }
      if (!EMAIL_RE.test(recipient)) throw new Error("The active evaluation layer has no valid evaluator email.");

      const cfg = await getFormConfigByTitle(token, selectedItem.Title) as FormConfig | null;
      const publicToken = currentLayer.publicToken || "";
      const formSlug = valueToText(cfg?.Slug);
      // The scheduled mail may go out weeks from now, so the link it carries has
      // to be bound before it is written into the schedule.
      const scheduleLinkPatch: Record<string, unknown> = {};
      const scheduleLinkToken = ensureLinkToken(currentLayer, rawItem, currentLayerNumber, scheduleLinkPatch);
      const reviewLink = buildWorkflowReviewLink({
        baseUrl: window.location.origin,
        layerType: currentLayer.type,
        authMode: currentLayer.authMode,
        publicToken,
        formSlug,
        responseItemId: selectedItem.Id,
        layerNumber: currentLayerNumber,
        linkToken: scheduleLinkToken,
      });
      const updatedAt = new Date().toISOString();
      // Typing a recipient here names one evaluator; otherwise keep the actor
      // set the layer already resolved to and schedule the full delivery list.
      const scheduleActors = manualEmailRecipient.trim()
        ? [recipient]
        : parseValidEmailList(rawItem[`L${currentLayerNumber}_Emails`] || recipient);
      const scheduleRecipientPatch: Record<string, unknown> = {};
      const scheduleRecipients = writeLayerRecipientFields(
        scheduleRecipientPatch,
        currentLayer,
        scheduleActors,
        recipient,
      );
      // As in "Send now or resend": a different address typed here is a hand
      // reassignment, which the routing check then leaves alone.
      const scheduleHandAssignment = manualEmailRecipient.trim()
        ? typedAddressAssignment(rawItem, {
          layer: currentLayerNumber,
          email: recipient,
          updatedBy: accounts[0]?.username || accounts[0]?.name || "SYSTEM",
          updatedAt,
          submittedAt: selectedItem.SubmittedAt,
        })
        : null;
      const schedule = setScheduledWorkflowEmail(rawItem.WorkflowEmailSchedule, {
        layer: currentLayerNumber,
        recipient: (scheduleRecipients.length ? scheduleRecipients : [recipient]).join("; "),
        dueAt: new Date(customEmailDate).toISOString(),
        status: "scheduled",
        updatedAt,
        layerType: "evaluation",
        totalLayers: activeLayers.length || selectedItem.totalLayers || currentLayerNumber,
        reviewLink,
        submittedBy: selectedItem.SubmittedBy,
      });
      await ensureWorkflowColumns(token, selectedItem.Title, activeLayers.length || currentLayerNumber);
      await spPatch(
        token,
        `${SP_SITE_URL}/_api/web/lists/getbytitle('${encodeURIComponent(selectedItem.Title)}')/items(${selectedItem.Id})`,
        {
          ...scheduleRecipientPatch,
          ...scheduleLinkPatch,
          WorkflowEmailSchedule: JSON.stringify(schedule),
          ...(scheduleHandAssignment ? { WorkflowAssignmentData: scheduleHandAssignment } : {}),
        },
      );
      const serialized = JSON.stringify(schedule);
      const scheduledFields = {
        WorkflowEmailSchedule: serialized,
        ...(scheduleHandAssignment ? { WorkflowAssignmentData: scheduleHandAssignment } : {}),
      };
      setPendingItems((previous) => previous.map((current) =>
        getPendingItemKey(current) === itemKey
          ? { ...current, ...scheduledFields }
          : current
      ));
      setSelectedItem((current) => current ? { ...current, ...scheduledFields } : current);
      setEmailNotice(`Evaluator email scheduled for ${formatDateTime(new Date(customEmailDate).toISOString())}.`);
    } catch (error) {
      setError(error instanceof Error ? error.message : "Could not schedule the evaluator email.");
    } finally {
      setScheduleSaving(false);
    }
  };

  const handleRegeneratePdf = async (item: PendingItem): Promise<boolean> => {
    if (!token || !isSuperuser) return false;
    const itemKey = getPendingItemKey(item);
    setPdfRegeneratingItemKey(itemKey);
    setError("");
    setEmailNotice("");
    try {
      const pdfData = await loadPdfData(item, token);
      if (!pdfData) throw new Error("Could not load the submission data needed to rebuild the PDF.");
      pdfData.meta.formStatus = item.FormStatus || item.Status || "submitted";
      const { generateAndStorePdf } = await import("../../utils/generateFormPdf");
      const pdfUrl = await generateAndStorePdf(token, item.Title, item.Id, pdfData, {
        replaceExistingPdfUrl: item.PdfUrl,
      });
      setPendingItems((previous) => previous.map((current) =>
        getPendingItemKey(current) === itemKey ? { ...current, PdfUrl: pdfUrl } : current
      ));
      setSelectedItem((current) =>
        current && getPendingItemKey(current) === itemKey ? { ...current, PdfUrl: pdfUrl } : current
      );
      setEmailNotice("PDF rebuilt and replaced successfully.");
      return true;
    } catch (error) {
      setError(error instanceof Error ? error.message : "Could not rebuild the PDF.");
      return false;
    } finally {
      setPdfRegeneratingItemKey("");
    }
  };

  // `targetOverride` lets the bulk bar delete rows without opening the
  // single-row dialog; the dialog itself calls this with no argument.
  const handleDeleteSubmission = async (targetOverride?: PendingItem): Promise<boolean> => {
    const target = targetOverride ?? deleteTarget;
    if (!token || !target) return false;

    setDeleteLoading(true);
    setError("");
    try {
      const rawItem = await spGet(
        token,
        `${SP_SITE_URL}/_api/web/lists/getbytitle('${encodeURIComponent(target.Title)}')/items(${target.Id})`
      ) as Record<string, unknown>;

      const submissionData: Record<string, unknown> = {};
      const layerNumbers = new Set<number>();
      for (const [key, value] of Object.entries(rawItem)) {
        if (!SYSTEM_FIELDS.has(key) && value !== null && value !== undefined) {
          submissionData[key] = value;
        }
        const layerMatch = key.match(/^L(\d+)_(Status|Email|SignedAt|Rejection|Signature)$/);
        if (layerMatch) layerNumbers.add(parseInt(layerMatch[1], 10));
      }
      const totalLayers = target.totalLayers || Math.max(target.CurrentLayer || 0, target.CurrentApprovalLayer || 0, layerNumbers.size);
      for (let n = 1; n <= totalLayers; n++) layerNumbers.add(n);

      const layers: Submission["layers"] = Array.from(layerNumbers)
        .sort((a, b) => a - b)
        .map((layerNumber) => ({
          status: valueToText(rawItem[`L${layerNumber}_Status`]),
          outcome: undefined,
          email: valueToText(rawItem[`L${layerNumber}_Email`]) || null,
          signedAt: valueToText(rawItem[`L${layerNumber}_SignedAt`]) || null,
          rejectionReason: valueToText(rawItem[`L${layerNumber}_Rejection`]) || null,
          signature: valueToText(rawItem[`L${layerNumber}_Signature`]) || null,
        }));

      const client = createSpClient(instance, accounts);
      const result = await client.hardDeleteSubmission({
        id: String(target.Id),
        submissionId: String(target.Id),
        listTitle: target.Title,
        formId: valueToText(rawItem.FormID),
        formVersion: target.FormVersion || valueToText(rawItem.FormVersion),
        title: target.Title,
        submittedByEmail: target.SubmittedBy || valueToText(rawItem.SubmittedBy),
        submittedAt: target.SubmittedAt || valueToText(rawItem.SubmittedAt) || null,
        formStatus: target.FormStatus || target.Status || valueToText(rawItem.FormStatus) || null,
        totalLayers,
        layers,
        meta: { icon: "", color: "", pale: "", category: "" },
        submissionData,
        currentLayer: target.CurrentLayer,
        selectedBranch: target.SelectedBranch,
        isTest: isTestRow(rawItem),
      });

      setPendingItems((prev) => prev.filter((item) => !(item.Id === target.Id && item.Title === target.Title)));
      setItemCurrentTypes((prev) => {
        const next = { ...prev };
        delete next[getPendingItemKey(target)];
        return next;
      });
      if (selectedItem?.Id === target.Id && selectedItem.Title === target.Title) {
        setSelectedItem(null);
        setSurveyJson(null);
        setResponseData(null);
        setEvalForm(null);
        setCompletedLayers({});
      }
      setDeleteTarget(null);
      if (result.warnings.length > 0) {
        setError(`Submission deleted. Cleanup warnings: ${result.warnings.join(" ")}`);
      }
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    } finally {
      setDeleteLoading(false);
    }
  };

  // ── Bulk actions ────────────────────────────────────────────────────────
  // Only actions that already work one row at a time, run once per ticked row
  // with their own checks intact. Approve and reject are deliberately absent:
  // each depends on who holds that step, a signature or an evaluation form,
  // and the next approver for that particular submission.
  const checkedItems = filteredItems.filter((item) => checkedKeys.has(getPendingItemKey(item)));
  const pageKeys = pagedItems.map(getPendingItemKey);
  const pageAllChecked = pageKeys.length > 0 && pageKeys.every((key) => checkedKeys.has(key));
  const pageSomeChecked = pageKeys.some((key) => checkedKeys.has(key));

  const toggleChecked = (key: string) => {
    setCheckedKeys((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const togglePageChecked = () => {
    setCheckedKeys((previous) => {
      const next = new Set(previous);
      if (pageAllChecked) pageKeys.forEach((key) => next.delete(key));
      else pageKeys.forEach((key) => next.add(key));
      return next;
    });
  };

  const runBulk = async (label: string, done: string, action: (item: PendingItem) => Promise<boolean>) => {
    const targets = checkedItems;
    if (targets.length === 0) return;
    setError("");
    setEmailNotice("");
    let succeeded = 0;
    const failedKeys: string[] = [];
    for (let index = 0; index < targets.length; index += 1) {
      setBulkProgress({ label, done: index, total: targets.length });
      // One at a time: these write to SharePoint and send mail, and running
      // them in parallel would trip throttling and interleave their notices.
      const ok = await action(targets[index]);
      if (ok) succeeded += 1;
      else failedKeys.push(getPendingItemKey(targets[index]));
    }
    setBulkProgress(null);
    // Leave only the failures ticked, so "try again" is one click.
    setCheckedKeys(new Set(failedKeys));
    if (failedKeys.length === 0) {
      setError("");
      setEmailNotice(`${done} ${succeeded} of ${targets.length}.`);
    } else {
      setEmailNotice(succeeded > 0 ? `${done} ${succeeded} of ${targets.length}.` : "");
      setError(`${failedKeys.length} didn't go through and are still ticked. Open one to see why, or try again.`);
    }
  };

  // The audit export: each ticked submission's whole record (every step's
  // decision, consent, corrections), read fresh because the list holds only a
  // summary. A row that cannot be read is still exported from that summary.
  const exportChecked = async () => {
    if (!token || checkedItems.length === 0) return;
    const targets = [...checkedItems];
    const full: Record<string, unknown>[] = new Array(targets.length);
    const unread: string[] = [];
    let done = 0;
    let next = 0;
    setBulkProgress({ label: "Preparing export", done: 0, total: targets.length });
    const worker = async () => {
      while (next < targets.length) {
        const index = next;
        next += 1;
        const item = targets[index];
        try {
          const raw = await spGet(
            token,
            `${SP_SITE_URL}/_api/web/lists/getbytitle('${encodeURIComponent(item.Title)}')/items(${item.Id})`,
          ) as Record<string, unknown>;
          full[index] = { ...raw, Title: item.Title, Id: item.Id };
        } catch {
          unread.push(`${item.Title} #${item.Id}`);
          full[index] = { ...item } as unknown as Record<string, unknown>;
        }
        done += 1;
        setBulkProgress({ label: "Preparing export", done, total: targets.length });
      }
    };
    // A few at a time: enough to be quick, few enough not to be throttled.
    await Promise.all(Array.from({ length: Math.min(4, targets.length) }, worker));
    setBulkProgress(null);
    const steps = Math.max(0, ...full.map(stepCount));
    const malaysiaTime = (iso: string) => {
      const parts = malaysiaParts(iso);
      return parts ? `${parts.date} ${parts.time}`.trim() : iso;
    };
    const lines = [csvRow(auditExportHeader(steps)), ...full.map((item) => csvRow(auditExportRow(item, steps, malaysiaTime)))];
    downloadCsv(lines.join("\r\n"), `submissions-${new Date().toISOString().slice(0, 10)}.csv`);
    if (unread.length > 0) {
      setError(`Exported, but ${unread.length} could not be read in full and carry only their summary: ${unread.slice(0, 5).join(", ")}${unread.length > 5 ? "…" : ""}.`);
    }
  };

  // Handle approve
  const handleApprove = async () => {
    if (!token || !selectedItem || !formConfig) return;
    if (selectedLayerAccess && !selectedLayerAccess.allowed) {
      setError("This item is locked because the current layer is assigned to another approver.");
      return;
    }
    if (isTestRow(selectedItem as unknown as Record<string, unknown>) && !filters.includeTestRuns) {
      setError(TEST_RUN_ACTION_BLOCKED_MESSAGE);
      return;
    }

    setActionLoading(true);
    try {
      const requiresSignature = currentLayerConfig?.type === "approval" && currentLayerConfig.confirmationType === "signature";
      if (requiresSignature && !approvalSignature) {
        throw new Error("A signature is required before approving this layer.");
      }
      const currentLayer = Math.max(selectedItem.CurrentLayer || 0, selectedItem.CurrentApprovalLayer || 0) || 1;
      await assertSubmissionLayerCanAct(token, selectedItem, currentLayer);
      const branchLayers = selectedActiveLayers.length ? selectedActiveLayers : null;
      const totalLayers = branchLayers?.length || selectedItem.totalLayers || formConfig.NumberOfApprovalLayer || 1;
      const listName = selectedItem.Title; // list is named after form title
      const nextLayer = getNextWorkflowLayer(branchLayers, currentLayer);
      const nextLayerNumber = nextLayer?.layerNumber ?? currentLayer + 1;
      const isFinal = !nextLayer && currentLayer >= totalLayers;

      // Get next approver email
      let nextApproverEmail = "";
      // Where the next layer's notice is actually aimed. For a notify-only layer
      // this is the shared mailbox alone, so the actor is never emailed.
      let nextRecipients: string[] = [];
      if (!isFinal) {
        try {
          const itemEmail = await spGet(
            token,
            `${SP_SITE_URL}/_api/web/lists/getbytitle('${encodeURIComponent(listName)}')/items(${selectedItem.Id})?$select=L${nextLayerNumber}_Email,L${nextLayerNumber}_NotifyEmails`
          ) as Record<string, unknown>;
          nextApproverEmail = valueToText(itemEmail[`L${nextLayerNumber}_Email`]);
          nextRecipients = readLayerDeliveryRecipients(itemEmail, nextLayerNumber);
        } catch {
          nextApproverEmail = "";
        }
        if (!nextApproverEmail && nextLayer) {
          const submittedData = responseData ?? (await spGet(
            token,
            `${SP_SITE_URL}/_api/web/lists/getbytitle('${encodeURIComponent(listName)}')/items(${selectedItem.Id})`
          ) as Record<string, unknown>);
          const result = await resolveLayerAssigneeEmail(
            token,
            nextLayer,
            submittedData,
            currentFormSlug(),
            // This runs before `L{currentLayer}_ActedBy` is patched below, so
            // the acting approver is passed rather than read back.
            { layerNumber: currentLayer, actedBy: accounts[0]?.username || "" },
          );
          if (result.error) throw new Error(result.error);
          nextApproverEmail = result.email;
          if (nextApproverEmail) {
            const nextLayerPatch: Record<string, unknown> = {};
            nextRecipients = writeLayerRecipientFields(nextLayerPatch, nextLayer, result.emails, nextApproverEmail);
            await spPatch(
              token,
              `${SP_SITE_URL}/_api/web/lists/getbytitle('${encodeURIComponent(listName)}')/items(${selectedItem.Id})`,
              nextLayerPatch,
            );
          }
        }
        if (nextLayer?.authMode === "365" && !EMAIL_RE.test(nextApproverEmail)) {
          throw new Error(`Layer ${nextLayerNumber} has no valid assignee email. Fix the workflow before advancing.`);
        }
      }

      // Update status (legacy + enhanced columns)
      const newStatus = isFinal ? "Approved" : `Approved Layer ${currentLayer}`;
      const patchBody: Record<string, unknown> = {
        Status: newStatus,
        CurrentApprovalLayer: isFinal ? currentLayer : nextLayerNumber,
        CurrentLayer: isFinal ? currentLayer : nextLayerNumber, // Keep in sync
        FormStatus: isFinal ? "Completed" : "In Review",
      };
      // Also update enhanced L{n}_Status so the PDF reflects the correct status
      patchBody[`L${currentLayer}_Status`] = SP_LAYER_STATUS.APPROVED;
      patchBody[`L${currentLayer}_SignedAt`] = new Date().toISOString();
      // On a layer shared by several people L{n}_Email only names the primary,
      // so record which of them actually decided.
      patchBody[`L${currentLayer}_ActedBy`] = accounts[0]?.username || "";
      if (approvalSignature) patchBody[`L${currentLayer}_Signature`] = approvalSignature;
      await spPatch(
        token,
        `${SP_SITE_URL}/_api/web/lists/getbytitle('${encodeURIComponent(listName)}')/items(${selectedItem.Id})`,
        patchBody,
      );

      // For terminal states, generate PDF first so we can include the link in the email
      let pdfUrl: string | undefined;
      let outcomePdf: WorkflowEmailAttachment | undefined;
      if (currentLayer >= totalLayers) {
        try {
          const pdfData = await loadPdfData(selectedItem, token);
          if (pdfData) {
            pdfData.meta.formStatus = "completed";
            const { generateAndStorePdf } = await import("../../utils/generateFormPdf");
            pdfUrl = await generateAndStorePdf(token, selectedItem.Title, selectedItem.Id, pdfData, {
              onGeneratedBlob: async (blob) => { outcomePdf = await pdfAttachment(blob, selectedItem.Title, selectedItem.Id).catch(() => undefined); },
            });
          }
        } catch {
          // Keep the workflow moving even if PDF generation is unavailable.
        }
      }

      // Send notification (with PDF link for terminal states)
      await triggerApprovalNotification(token, {
        formTitle: selectedItem.Title,
        submittedBy: selectedItem.SubmittedBy,
        responseItemId: selectedItem.Id,
        layer: currentLayer,
        totalLayers,
        action: "approve",
        nextApproverEmail,
        ...(nextRecipients.length ? { nextRecipients } : {}),
        ...(nextLayer?.type ? { nextLayerType: nextLayer.type } : {}),
        ...(nextLayer?.layerNumber ? { nextLayerNumber: nextLayer.layerNumber } : {}),
        ...(nextLayer?.type === "evaluation" ? { nextEmailSchedule: nextLayer.emailSchedule } : {}),
        pdfUrl,
        ...(outcomePdf ? { outcomeAttachments: [outcomePdf] } : {}),
      });

      // Update local list (keep item with new status instead of removing)
      const itemFormStatus = isFinal ? "Completed" : "In Review";
      setPendingItems((prev) => prev.map((i) =>
        i.Id === selectedItem.Id
          ? { ...i, Status: newStatus, FormStatus: itemFormStatus, CurrentLayer: isFinal ? currentLayer : nextLayerNumber, CurrentApprovalLayer: isFinal ? currentLayer : nextLayerNumber, L1_Status: i.L1_Status || SP_LAYER_STATUS.APPROVED, PdfUrl: pdfUrl || i.PdfUrl }
          : i
      ));
      setSelectedItem(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setActionLoading(false);
    }
  };

  // Handle reject
  const handleReject = async (reason: string) => {
    if (!token || !selectedItem || !formConfig) return;
    if (selectedLayerAccess && !selectedLayerAccess.allowed) {
      setError("This item is locked because the current layer is assigned to another approver.");
      return;
    }
    if (isTestRow(selectedItem as unknown as Record<string, unknown>) && !filters.includeTestRuns) {
      setError(TEST_RUN_ACTION_BLOCKED_MESSAGE);
      return;
    }

    setActionLoading(true);
    try {
      const listName = selectedItem.Title; // list is named after form title

      const currentLayer = selectedItem.CurrentApprovalLayer || selectedItem.CurrentLayer || 1;
      await assertSubmissionLayerCanAct(token, selectedItem, currentLayer);
      const branchLayers = selectedActiveLayers.length ? selectedActiveLayers : null;
      const totalLayers = branchLayers?.length || selectedItem.totalLayers || formConfig.NumberOfApprovalLayer || currentLayer;
      await spPatch(
        token,
        `${SP_SITE_URL}/_api/web/lists/getbytitle('${encodeURIComponent(listName)}')/items(${selectedItem.Id})`,
        {
          ...buildRejectedWorkflowPatch(currentLayer, totalLayers, new Date().toISOString(), reason),
          [`L${currentLayer}_ActedBy`]: accounts[0]?.username || "",
        },
      );

      // Generate PDF after writing all terminal layer statuses so the chain is accurate.
      let pdfUrl: string | undefined;
      let outcomePdf: WorkflowEmailAttachment | undefined;
      try {
        const pdfData = await loadPdfData(selectedItem, token);
        if (pdfData) {
          pdfData.meta.formStatus = "rejected";
          const { generateAndStorePdf } = await import("../../utils/generateFormPdf");
          pdfUrl = await generateAndStorePdf(token, selectedItem.Title, selectedItem.Id, pdfData, {
              onGeneratedBlob: async (blob) => { outcomePdf = await pdfAttachment(blob, selectedItem.Title, selectedItem.Id).catch(() => undefined); },
            });
        }
      } catch {
        // Keep the workflow moving even if PDF generation is unavailable.
      }

      await triggerApprovalNotification(token, {
        formTitle: selectedItem.Title,
        submittedBy: selectedItem.SubmittedBy,
        responseItemId: selectedItem.Id,
        layer: currentLayer,
        totalLayers,
        action: "reject",
        pdfUrl,
        ...(outcomePdf ? { outcomeAttachments: [outcomePdf] } : {}),
        rejectionReason: reason,
        decidedBy: accounts[0]?.name || "",
      });

      // Update local list (keep item with new status)
      setPendingItems((prev) => prev.map((i) =>
        i.Id === selectedItem.Id
          ? { ...i, Status: "Rejected", FormStatus: "Rejected", CurrentLayer: currentLayer, CurrentApprovalLayer: currentLayer, PdfUrl: pdfUrl || i.PdfUrl }
          : i
      ));
      setSelectedItem(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setActionLoading(false);
    }
  };

  const selectedCompany = getSelectedCompany(responseData, surveyJson);
  const selectedItemLocked = !!selectedItem && !needsBranchSelection && selectedLayerAccess?.allowed === false;
  const actionSuccessTitle = actionSuccess
    ? actionSuccess.type === "rejected"
      ? "Submission rejected"
      : actionSuccess.type === "approved"
        ? "Approval recorded"
        : "Evaluation submitted"
    : "";

  // Placeholder rows inside the shell, which say so if the read is slow. This
  // page reads every form's submissions in one pass, so on a large tenant a
  // long wait is normal -- but a bare grey "Loading approvals..." in an empty
  // box gave no sign of that, or of anything having gone wrong.
  if (loading || !adminChecked) {
    return <PageSkeleton label="Loading all submissions" rows={8} />;
  }

  if (adminChecked && (!isAdmin || !isSuperuser)) {
    return (
      <StatusPanel
        tone="no-access"
        title="This page is for HR Forms administrators"
        body="All submissions needs both HR Forms Owner and Form Builder superuser access. Ask an HR Forms administrator if you need it."
      />
    );
  }

  if (!isAuthenticated) {
    return (
      <div style={{ minHeight: "100vh", background: C.bg, display: "flex", alignItems: "center", justifyContent: "center" }}>
        <div style={{ background: C.cardBg, borderRadius: si.radius, padding: 40, textAlign: "center", boxShadow: si.shadow }}>
          <div style={{ fontSize: 32, marginBottom: 16, display: 'flex', justifyContent: 'center' }}><LockIcon style={{ fontSize: 40 }} /></div>
          <div style={{ fontSize: 17, fontWeight: 600, color: C.textPrimary, marginBottom: 8 }}>Sign in required</div>
          <div style={{ color: C.textSecond }}>You must be signed in to view approvals.</div>
        </div>
      </div>
    );
  }

  /**
   * Every workflow email across the loaded submissions, compiled for the
   * Email schedule view. Rows outside the page's load window are not in it.
   */
  const emailScheduleEntries = showEmailSchedule
    ? compileEmailSchedule(pendingItems.map((item) => ({
        formTitle: item.Title,
        itemId: item.Id,
        submittedBy: item.SubmittedBy,
        currentLayer: Math.max(item.CurrentLayer || 0, item.CurrentApprovalLayer || 0),
        isTest: isTestRow(item as unknown as Record<string, unknown>),
        scheduleRaw: item.WorkflowEmailSchedule,
        logRaw: item.WorkflowEmailLog,
        assignmentRaw: item.WorkflowAssignmentData,
        layerStatuses: item.layerStatuses,
      })))
    : [];

  /** Open steps emailed 10+ days ago with no decision, for the Not answered view. */
  const unansweredEntries = showUnanswered
    ? compileUnansweredRequests(pendingItems.map((item) => {
        const layer = Math.max(item.CurrentLayer || 0, item.CurrentApprovalLayer || 0);
        return {
          formTitle: item.Title,
          itemId: item.Id,
          submittedBy: item.SubmittedBy,
          submittedAt: item.SubmittedAt,
          isOpen: getItemStatus(item) === "pending",
          isTest: isTestRow(item as unknown as Record<string, unknown>),
          currentLayer: layer,
          currentLayerStatus: String(item.layerStatuses?.[layer] ?? ""),
          logRaw: item.WorkflowEmailLog,
        };
      }))
    : [];

  const findUnansweredItem = (entry: UnansweredRequest) =>
    pendingItems.find((current) => current.Title === entry.formTitle && current.Id === entry.itemId);

  const openUnansweredItem = (entry: UnansweredRequest) => {
    const item = findUnansweredItem(entry);
    if (!item) return;
    setShowUnanswered(false);
    void loadItemDetails(item);
  };

  /**
   * Resends the picked requests. Several going to the same person go as ONE
   * email listing them all (the server decides, for signed-in steps); the rest
   * are resent one at a time as before (same step, same people, same link).
   */
  const handleResendUnanswered = async (entries: UnansweredRequest[]) => {
    const targets = entries.map(findUnansweredItem).filter((item): item is PendingItem => Boolean(item));
    let sent = 0;
    let summaries = 0;
    const failed: string[] = [];
    const notes: string[] = [];
    let singles = targets;
    if (targets.length > 1 && token) {
      setUnansweredProgress("Grouping requests by reviewer");
      try {
        const result = await resendUnansweredBundled(token, targets.map((item) => ({ formTitle: item.Title, itemId: item.Id })));
        const aloneKeys = new Set(result.alone.map((entry) => `${entry.formTitle}#${entry.itemId}`));
        singles = targets.filter((item) => aloneKeys.has(`${item.Title}#${item.Id}`));
        sent += result.bundled;
        summaries = result.summaries;
        if (result.failed) failed.push(`${result.failed} in a combined email`);
        notes.push(...result.skipped);
      } catch (e) {
        // The server step failed before sending anything it reports; fall back
        // to one email each rather than resend nothing.
        notes.push(`Could not combine emails (${(e as Error).message}); sent one each instead.`);
      }
    }
    for (let index = 0; index < singles.length; index += 1) {
      setUnansweredProgress(`Sending ${index + 1} of ${singles.length}`);
      // One at a time: each re-reads the row and sends mail, and parallel runs
      // would trip SharePoint throttling and overwrite each other's notices.
      if (await handleForceResend(singles[index])) sent += 1;
      else failed.push(`${singles[index].Title} #${singles[index].Id}`);
    }
    setUnansweredProgress("");
    await refreshEmailColumns(targets.map((item) => ({ formTitle: item.Title, itemId: item.Id })));
    if (targets.length > 1 || failed.length === 0) {
      const combined = summaries ? ` ${summaries} combined email${summaries === 1 ? "" : "s"} for reviewers with several.` : "";
      setEmailNotice(`Resent ${sent} of ${targets.length}.${combined}${failed.length ? ` Not sent: ${failed.join(", ")}.` : ""}${notes.length ? ` ${notes.join(" ")}` : ""}`);
    }
  };

  /** Every automatic routing check logged on the loaded submissions, for the Routing checks view. */
  const routingCheckLines = showRoutingChecks
    ? compileRoutingChecks(pendingItems.map((item) => ({
        formTitle: item.Title,
        itemId: item.Id,
        assignmentRaw: item.WorkflowAssignmentData,
      })))
    : [];

  const openRoutingCheckItem = (line: RoutingCheckLine) => {
    const item = pendingItems.find((current) => current.Title === line.formTitle && current.Id === line.itemId);
    if (!item) return;
    setShowRoutingChecks(false);
    void loadItemDetails(item);
  };

  const openScheduledEmailItem = (entry: EmailScheduleEntry) => {
    const item = pendingItems.find((current) => current.Title === entry.formTitle && current.Id === entry.itemId);
    if (!item) return;
    setShowEmailSchedule(false);
    void loadItemDetails(item);
  };

  /** Re-reads the two email columns of the rows just sent, so the view shows what happened. */
  const refreshEmailColumns = async (entries: Array<{ formTitle: string; itemId: number }>) => {
    if (!token) return;
    const unique = Array.from(new Map(entries.map((entry) => [`${entry.formTitle}::${entry.itemId}`, entry])).values());
    const refreshed = await Promise.all(unique.map(async (entry) => {
      try {
        const row = await spGet(
          token,
          `${SP_SITE_URL}/_api/web/lists/getbytitle('${encodeURIComponent(entry.formTitle)}')/items(${entry.itemId})?$select=WorkflowEmailLog,WorkflowEmailSchedule`,
        ) as Record<string, unknown>;
        return { key: `${entry.formTitle}::${entry.itemId}`, log: valueToText(row.WorkflowEmailLog), schedule: valueToText(row.WorkflowEmailSchedule) };
      } catch {
        return null;
      }
    }));
    const byKey = new Map(refreshed.filter((row): row is NonNullable<typeof row> => !!row).map((row) => [row.key, row]));
    setPendingItems((previous) => previous.map((current) => {
      const row = byKey.get(getPendingItemKey(current));
      return row ? { ...current, WorkflowEmailLog: row.log, WorkflowEmailSchedule: row.schedule } : current;
    }));
  };

  const handleSendSelectedEmails = async (entries: EmailScheduleEntry[]) => {
    if (!token || entries.length === 0) return;
    setError("");
    setEmailNotice("");
    try {
      const result = await sendSelectedScheduledEmails(token, entries);
      const parts = [`${result.sent} sent`];
      if (result.summaries) parts.push(`${result.summaries} as summar${result.summaries === 1 ? "y" : "ies"}`);
      if (result.failed) parts.push(`${result.failed} failed`);
      if (result.skipped.length) parts.push(`${result.skipped.length} skipped (${result.skipped.join("; ")})`);
      setEmailNotice(`Scheduled emails: ${parts.join(", ")}.`);
    } catch (sendError) {
      setError(sendError instanceof Error ? sendError.message : "Could not send the selected emails.");
    } finally {
      await refreshEmailColumns(entries);
    }
  };

  /** Moves every picked email to one date and time; recipients and links stay as they are. */
  const handleRescheduleSelectedEmails = async (entries: EmailScheduleEntry[], dueAtLocal: string) => {
    if (!token || entries.length === 0) return;
    if (!isValidFutureScheduleDate(dueAtLocal)) {
      setError("Pick a date and time that is now or later.");
      return;
    }
    setError("");
    setEmailNotice("");
    const dueAt = new Date(dueAtLocal).toISOString();
    let moved = 0;
    const skipped: string[] = [];
    try {
      // One at a time: two steps of one submission share the same column.
      for (const entry of entries) {
        const label = `${entry.formTitle} #${entry.itemId}`;
        try {
          const url = `${SP_SITE_URL}/_api/web/lists/getbytitle('${encodeURIComponent(entry.formTitle)}')/items(${entry.itemId})`;
          const row = await spGet(token, `${url}?$select=WorkflowEmailSchedule`) as Record<string, unknown>;
          const schedule = rescheduleWorkflowEmail(row.WorkflowEmailSchedule, entry.layer, dueAt, new Date().toISOString());
          if (!schedule) {
            skipped.push(`${label}: already sent`);
            continue;
          }
          await spPatch(token, url, { WorkflowEmailSchedule: JSON.stringify(schedule) });
          moved += 1;
        } catch {
          skipped.push(`${label}: could not be saved`);
        }
      }
      const parts = [`${moved} moved to ${formatDateTime(dueAt)}`];
      if (skipped.length) parts.push(`${skipped.length} not moved (${skipped.join("; ")})`);
      setEmailNotice(`Scheduled emails: ${parts.join(", ")}.`);
    } finally {
      await refreshEmailColumns(entries);
    }
  };

  /**
   * Email schedule → "Set reviewer": names one person for every picked step,
   * one submission at a time, through the same save as Reconfigure.
   */
  const handleAssignSelectedEmails = async (entries: EmailScheduleEntry[], email: string) => {
    if (!token || !isSuperuser || entries.length === 0) return;
    const address = email.trim();
    if (!EMAIL_RE.test(address)) {
      setError("Enter a valid approver or evaluator email address.");
      return;
    }
    setError("");
    setEmailNotice("");
    let assigned = 0;
    const held: string[] = [];
    const skipped: string[] = [];
    try {
      // One at a time: each re-reads its row, and two steps of one submission share columns.
      for (const entry of entries) {
        const label = `${entry.formTitle} #${entry.itemId}`;
        const item = pendingItems.find((current) => current.Title === entry.formTitle && current.Id === entry.itemId);
        if (!item) {
          skipped.push(`${label}: not loaded`);
          continue;
        }
        const configSource = itemLayerConfigsRef.current[getPendingItemKey(item)] || formLayerConfigsRef.current[item.Title];
        const activeLayers = getActiveLayers(configSource, item.SelectedBranch);
        if (!activeLayers.length) {
          skipped.push(`${label}: its workflow could not be read`);
          continue;
        }
        try {
          const result = await saveStepAssignment(item, activeLayers, {
            layer: entry.layer,
            email: address,
            reason: "Reviewer set from Email schedule",
          });
          assigned += 1;
          if (result.held) held.push(label);
        } catch (assignError) {
          skipped.push(`${label}: ${assignError instanceof Error ? assignError.message : "could not be saved"}`);
        }
      }
      const parts = [`${assigned} of ${entries.length} now go to ${address}`];
      if (held.length) parts.push(`email held by the routing check for ${held.join(", ")}`);
      if (skipped.length) parts.push(`not changed: ${skipped.join("; ")}`);
      setEmailNotice(`Reviewer set: ${parts.join(". ")}.`);
    } finally {
      await refreshEmailColumns(entries);
    }
  };

  return (
    // One screen. On a wide screen the shell has no top or bottom bar, only the
    // page padding (~64px); the header, stage pills and filters above the panes
    // are ours, so the panes get a usable minimum rather than whatever is left.
    // The two panes below scroll inside themselves, so the page does not.
    <div style={isWide ? { height: "calc(100dvh - 64px)", minHeight: 760 } : undefined}>
      <div style={{ maxWidth: 1400, margin: "0 auto", height: isWide ? "100%" : undefined, display: "flex", flexDirection: "column" }}>
        <PageHeader
          title="All submissions"
          description="Every submission across all forms."
          aside={
            <Box sx={{ display: "flex", alignItems: "center", gap: 1, flexWrap: "wrap" }}>
              {isSuperuser && (
                <Button
                  variant={showUnanswered ? "contained" : "outlined"}
                  size="small"
                  aria-pressed={showUnanswered}
                  onClick={() => { setShowEmailSchedule(false); setShowRoutingChecks(false); setShowRecordKeeping(false); setShowUnanswered((current) => !current); }}
                  sx={{ textTransform: "none", fontWeight: 700, borderRadius: `${si.radius}px` }}
                >
                  {showUnanswered ? "Back to submissions" : "Not answered"}
                </Button>
              )}
              {isSuperuser && (
                <Button
                  variant={showEmailSchedule ? "contained" : "outlined"}
                  size="small"
                  aria-pressed={showEmailSchedule}
                  onClick={() => { setShowUnanswered(false); setShowRoutingChecks(false); setShowRecordKeeping(false); setShowEmailSchedule((current) => !current); }}
                  sx={{ textTransform: "none", fontWeight: 700, borderRadius: `${si.radius}px` }}
                >
                  {showEmailSchedule ? "Back to submissions" : "Email schedule"}
                </Button>
              )}
              {isSuperuser && (
                <Button
                  variant={showRoutingChecks ? "contained" : "outlined"}
                  size="small"
                  aria-pressed={showRoutingChecks}
                  onClick={() => { setShowUnanswered(false); setShowEmailSchedule(false); setShowRecordKeeping(false); setShowRoutingChecks((current) => !current); }}
                  sx={{ textTransform: "none", fontWeight: 700, borderRadius: `${si.radius}px` }}
                >
                  {showRoutingChecks ? "Back to submissions" : "Routing checks"}
                </Button>
              )}
              {isSuperuser && (
                <Button
                  variant={showRecordKeeping ? "contained" : "outlined"}
                  size="small"
                  aria-pressed={showRecordKeeping}
                  onClick={() => { setShowUnanswered(false); setShowEmailSchedule(false); setShowRoutingChecks(false); setShowRecordKeeping((current) => !current); }}
                  sx={{ textTransform: "none", fontWeight: 700, borderRadius: `${si.radius}px` }}
                >
                  {showRecordKeeping ? "Back to submissions" : "Record keeping"}
                </Button>
              )}
              <SapViewSwitch current="all" />
            </Box>
          }
        />

        {error && (
          <Box role="alert" sx={{ backgroundColor: editorial.errorSoft, borderRadius: `${si.radiusSm}px`, p: 1.5, color: editorial.error, mb: 2, ...siType.body }}>
            {error}
          </Box>
        )}
        {emailNotice && (
          <Box role="status" sx={{ backgroundColor: editorial.successSoft, borderRadius: `${si.radiusSm}px`, p: 1.5, color: editorial.success, mb: 2, ...siType.body }}>
            {emailNotice}
          </Box>
        )}

        {/* Lifecycle tabs: what needs doing, not which layer type the item sits on */}
        <Box sx={{ display: "flex", gap: 1.5, flexWrap: "wrap", alignItems: "flex-start", justifyContent: "space-between" }}>
          <Box sx={{ minWidth: 0, maxWidth: "100%" }}>
            <PillTabs
              aria-label="Submission stage"
              value={stageFilter}
              onChange={setStageFilter}
              tabs={LIFECYCLE_STAGES.map((stage) => ({
                value: stage,
                label: lifecycleLabel(stage),
                count: categoryItems.filter((item) => getItemLifecycleStage(item) === stage).length,
              }))}
            />
          </Box>
          {/* Workflow type: a filter, not a structural split */}
          <Box sx={{ display: "flex", gap: 1, alignItems: "center", mb: 2 }}>
            <Box component="span" sx={{ ...siType.subtext, fontWeight: 600, color: editorial.muted }}>Workflow type</Box>
            <Select
              size="small"
              value={workflowTypeFilter}
              onChange={(e) => setWorkflowTypeFilter(e.target.value as "all" | "approval" | "evaluation")}
              sx={{ ...pillSelectSx, backgroundColor: editorial.panel }}
              SelectDisplayProps={{ "aria-label": "Workflow type" }}
            >
              <MenuItem value="all">All</MenuItem>
              <MenuItem value="approval">Approval</MenuItem>
              <MenuItem value="evaluation">Evaluation</MenuItem>
            </Select>
          </Box>
        </Box>

        <SubmissionFilterPanel
          filters={filters}
          setFilters={setFilters}
          formTypeOptions={formTypeOptions}
          publishProfileOptions={availableProfiles}
          formVersionOptions={formVersionOptions}
          fieldCatalog={fieldCatalog}
          showStage={false}
          fieldDataLoading={answersLoading}
          total={pendingItems.length}
          filtered={filteredItems.length}
        />

        {/* Reject Reason Dialog */}
        {showRejectDialog && (
          <div
            style={{
              position: "fixed", inset: 0, background: "rgba(0,0,0,0.4)", zIndex: 1000,
              display: "flex", alignItems: "center", justifyContent: "center",
            }}
            onClick={() => setShowRejectDialog(false)}
          >
            <div
              style={{
                background: C.cardBg, borderRadius: si.radiusSheet, padding: 24, width: 420, maxWidth: "90vw",
                boxShadow: si.shadow,
              }}
              onClick={e => e.stopPropagation()}
            >
              <div style={{ fontSize: 17, fontWeight: 700, color: C.textPrimary, marginBottom: 4 }}>Reject submission</div>
              <div style={{ fontSize: 12.5, color: C.textSecond, marginBottom: 16 }}>
                Provide a reason for rejecting this submission.
              </div>
              <textarea
                value={rejectionReason}
                onChange={e => setRejectionReason(e.target.value)}
                placeholder="Why is this being rejected?"
                rows={4}
                autoFocus
                style={{
                  width: "100%", padding: "10px 14px", borderRadius: si.radiusSm, border: "none", background: editorial.skySoft,
                  fontSize: 13.5, color: C.textPrimary, resize: "vertical", outline: "none",
                  fontFamily: "inherit", boxSizing: "border-box",
                }}
              />
              <div style={{ display: "flex", gap: 10, marginTop: 16, justifyContent: "flex-end" }}>
                <button
                  onClick={() => { setShowRejectDialog(false); setRejectionReason(""); }}
                  style={{
                    padding: "9px 18px", borderRadius: 999, border: "none",
                    background: editorial.skySoft, color: C.textSecond, fontSize: 13.5, fontWeight: 600, cursor: "pointer",
                  }}
                >
                  Cancel
                </button>
                <button
                  onClick={() => {
                    handleReject(rejectionReason);
                    setShowRejectDialog(false);
                    setRejectionReason("");
                  }}
                  disabled={!rejectionReason.trim() || actionLoading}
                  style={{
                    padding: "9px 18px", borderRadius: 999, border: "none",
                    background: rejectionReason.trim() && !actionLoading ? C.red : C.border,
                    color: rejectionReason.trim() && !actionLoading ? editorial.white : C.textMuted,
                    fontSize: 13.5, fontWeight: 600, cursor: rejectionReason.trim() && !actionLoading ? "pointer" : "not-allowed",
                  }}
                >
                  Reject submission
                </button>
              </div>
            </div>
          </div>
        )}

        <ConfirmDialog
          open={Boolean(deleteTarget)}
          title="Delete this submission permanently?"
          body={
            <>
              {/* The row is still named. That is not friction -- it is the
                  difference between confirming an action and confirming THIS
                  action, and it costs the reader nothing. */}
              <Box component="span" sx={{ display: "block", fontWeight: 700, color: editorial.ink }}>
                {deleteTarget?.Title}
              </Box>
              <Box component="span" sx={{ display: "block", mt: 0.5 }}>
                Submitted by {deleteTarget?.SubmittedBy || "Unknown"} on{" "}
                {formatDateTime(deleteTarget?.SubmittedAt)} · Item ID {deleteTarget?.Id}
              </Box>
              <Box component="span" sx={{ display: "block", mt: 1 }}>
                This also removes its generated PDFs, signature images, uploaded files and matrix
                rows. It cannot be undone.
              </Box>
            </>
          }
          confirmLabel={deleteLoading ? "Deleting…" : "Delete permanently"}
          destructive
          busy={deleteLoading}
          onConfirm={() => void handleDeleteSubmission()}
          onClose={() => { setDeleteTarget(null); }}
        />

        <ConfirmDialog
          open={bulkDeleteOpen}
          title={`Delete ${checkedItems.length} submission${checkedItems.length === 1 ? "" : "s"} permanently?`}
          body={
            <>
              <Box component="span" sx={{ display: "block" }}>
                Each one is removed with its generated PDFs, signature images, uploaded files and
                matrix rows. It cannot be undone.
              </Box>
              <Box component="span" sx={{ display: "block", mt: 1 }}>
                Export them first if you might need a record.
              </Box>
            </>
          }
          confirmLabel={`Delete ${checkedItems.length}`}
          destructive
          busy={Boolean(bulkProgress)}
          onConfirm={() => {
            setBulkDeleteOpen(false);
            void runBulk("Deleting", "Deleted", (item) => handleDeleteSubmission(item));
          }}
          onClose={() => setBulkDeleteOpen(false)}
        />

        <PdfPreviewDialog
          open={Boolean(pdfPreview)}
          url={pdfPreview?.url ?? ""}
          filename={pdfPreview?.filename ?? ""}
          siteUrl={SP_SITE_URL}
          buildPaperDesign={pdfPreview?.item && token ? () => buildPaperDesignPdf(pdfPreview.item as PendingItem, token) : undefined}
          onClose={() => setPdfPreview(null)}
        />

        {showEmailSchedule && (
          <EmailSchedulePanel
            entries={emailScheduleEntries}
            onOpen={openScheduledEmailItem}
            onSendSelected={handleSendSelectedEmails}
            onRescheduleSelected={handleRescheduleSelectedEmails}
            onAssignSelected={handleAssignSelectedEmails}
          />
        )}

        {showRecordKeeping && token && <RecordKeepingPanel token={token} />}
        {showUnanswered && (
          <UnansweredRequestsPanel
            entries={unansweredEntries}
            progress={unansweredProgress}
            onResend={handleResendUnanswered}
            onChangeReviewer={openUnansweredItem}
          />
        )}
        {showRoutingChecks && (
          <RoutingChecksPanel lines={routingCheckLines} onOpen={openRoutingCheckItem} />
        )}

        {/* Items + Detail Grid */}
        <div style={{ display: showEmailSchedule || showRoutingChecks || showRecordKeeping || showUnanswered ? "none" : "grid", gridTemplateColumns: isWide ? "260px minmax(0,1.6fr) minmax(0,1fr)" : "minmax(0,1fr)", gap: 16, flex: isWide ? 1 : undefined, minHeight: 0 }}>
          {/* Form tree: pick a form to narrow the list, or All submissions for every form. */}
          <SapPanel label="Forms" sx={{ minHeight: 0, maxHeight: isWide ? undefined : 280 }}>
            <Box sx={{ overflow: "auto", flex: 1, minHeight: 0 }}>
              <SapFormTree
                forms={treeForms}
                selected={filters.formType}
                onSelect={(title) => setFilters(applyFormTypeChange(filters, title))}
              />
            </Box>
          </SapPanel>
          {/* Items List */}
          <Card pad="none" clip sx={{ display: "flex", flexDirection: "column", minHeight: 0 }}>
            <div style={{ padding: "12px 16px", display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
              {showGroupIndex ? (
                <>
                  <span style={{ ...siType.cardTitle, color: C.textPrimary }}>
                    Events ({submissionGroups.length})
                  </span>
                  <span style={{ fontSize: 11.5, color: C.textSecond }}>Most responses first</span>
                </>
              ) : (
                <>
                  <span style={{ ...siType.cardTitle, color: C.textPrimary, minWidth: 0 }}>
                    {selectedGroup !== null && (
                      <button
                        type="button"
                        onClick={() => setSelectedGroup(null)}
                        style={{ border: "none", background: "none", padding: 0, marginRight: 8, color: C.purple, fontSize: 12.5, fontWeight: 600, cursor: "pointer", textDecoration: "underline" }}
                      >
                        All events
                      </button>
                    )}
                    {selectedGroup ? `${selectedGroup} — ` : selectedGroup === "" ? "Not in an event — " : ""}
                    {lifecycleLabel(stageFilter)} ({filteredItems.length})
                  </span>
                  <Select
                    size="small"
                    value={listSort}
                    onChange={(e) => setListSort(e.target.value as ListSort)}
                    sx={pillSelectSx}
                    SelectDisplayProps={{ "aria-label": "Sort submissions" }}
                  >
                    {(Object.keys(LIST_SORT_LABELS) as ListSort[]).map((key) => (
                      <MenuItem key={key} value={key}>{LIST_SORT_LABELS[key]}</MenuItem>
                    ))}
                  </Select>
                </>
              )}
            </div>
            {checkedItems.length > 0 && (
              <Box
                role="toolbar"
                aria-label="Actions for ticked submissions"
                sx={{
                  display: "flex", alignItems: "center", flexWrap: "wrap", gap: 1,
                  mx: 1.5, mb: 1, px: 1.5, py: 1,
                  // Card corners, not a pill: in the narrow list column the
                  // bar wraps to two lines, and a two-line pill reads as a blob.
                  borderRadius: `${si.radius}px`,
                  backgroundColor: editorial.sky,
                }}
              >
                <Box component="span" sx={{ ...siType.cardTitle, color: editorial.navyDeep, mr: 1, fontVariantNumeric: "tabular-nums" }}>
                  {bulkProgress
                    ? `${bulkProgress.label} ${bulkProgress.done + 1} of ${bulkProgress.total}…`
                    : `${checkedItems.length} selected`}
                </Box>
                {(isAdmin || isSuperuser) && (
                  <Button size="small" variant="contained" startIcon={<ReplayIcon />} disabled={Boolean(bulkProgress)}
                    onClick={() => void runBulk("Sending", "Workflow email sent for", (item) => handleForceResend(item))}>
                    Resend email
                  </Button>
                )}
                {(isAdmin || isSuperuser) && (
                  <Button size="small" variant="text" startIcon={<DescriptionIcon />} disabled={Boolean(bulkProgress)}
                    onClick={() => void runBulk("Rebuilding PDF", "PDF rebuilt for", (item) => handleRegeneratePdf(item))}>
                    Rebuild PDFs
                  </Button>
                )}
                <Button size="small" variant="text" startIcon={<FileDownloadOutlined />} disabled={Boolean(bulkProgress)} onClick={() => void exportChecked()}>
                  Export
                </Button>
                <Button size="small" variant="text" startIcon={<DeleteIcon />} disabled={Boolean(bulkProgress)}
                  onClick={() => setBulkDeleteOpen(true)} sx={{ color: editorial.error }}>
                  Delete
                </Button>
                <Button size="small" variant="text" disabled={Boolean(bulkProgress)} onClick={() => setCheckedKeys(new Set())} sx={{ ml: "auto" }}>
                  Clear
                </Button>
              </Box>
            )}
            <div style={isWide ? { flex: 1, minHeight: 0, overflow: "auto" } : { maxHeight: 600, overflow: "auto" }}>
            {!showGroupIndex && filteredItems.length > 0 && (
              <div
                role="presentation"
                style={{
                  display: "grid", gridTemplateColumns: LIST_COLUMNS, columnGap: 12,
                  width: "100%", minWidth: TABLE_MIN_WIDTH, position: "sticky", top: 0, zIndex: 1,
                  padding: "8px 16px", background: C.cardBg,
                  ...siType.micro, color: C.textSecond,
                }}
              >
                <span>
                  <Checkbox
                    size="small"
                    checked={pageAllChecked}
                    indeterminate={!pageAllChecked && pageSomeChecked}
                    onChange={togglePageChecked}
                    slotProps={{ input: { "aria-label": "Select every submission on this page" } }}
                    sx={{ p: 0.25, minWidth: 0, minHeight: 0 }}
                  />
                </span>
                <span>Submission</span>
                <span>Submitted by</span>
                <span>Version and layer</span>
                <span>Status</span>
                <span style={{ textAlign: "right" }}>Actions</span>
              </div>
            )}
              {showGroupIndex ? (
                /*
                  The index. A group with no instance behind it is the historical
                  case — links handed out before instances existed were never
                  recorded, so it shows the name and count with no date and no
                  link, because there never was one.
                */
                submissionGroups.length === 0 ? (
                  <StatusPanel
                    tone="empty"
                    title="No submissions"
                    body={hasActiveFilters(filters) ? "Nothing matches the filters you have set." : "There is nothing in this view yet."}
                    primary={hasActiveFilters(filters) ? { label: "Clear filters", onClick: () => setFilters(EMPTY_SUBMISSION_FILTERS) } : undefined}
                  />
                ) : (
                  submissionGroups.map((group) => {
                    const state = group.instance ? instanceState(group.instance) : null;
                    return (
                      <button
                        key={group.value || "__ungrouped__"}
                        type="button"
                        onClick={() => setSelectedGroup(group.value)}
                        style={{
                          display: "block", width: "100%", textAlign: "left", border: "none",
                          background: "none", borderRadius: si.radius,
                          padding: "13px 16px", cursor: "pointer", font: "inherit",
                        }}
                      >
                        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                          <span style={{ flex: 1, minWidth: 0, fontSize: 13.5, fontWeight: 600, color: group.value ? C.textPrimary : C.textMuted }}>
                            {group.value || "Not in an event"}
                          </span>
                          <span style={{ fontSize: 12.5, color: C.textSecond }}>
                            {group.count} {group.count === 1 ? "response" : "responses"}
                          </span>
                        </div>
                        <div style={{ fontSize: 11.5, color: C.textMuted, marginTop: 3 }}>
                          {group.instance
                            ? `${state === "open" ? "Open" : state === "expired" ? "Closed on its date" : "Closed"}${
                                group.instance.expiresAt
                                  ? ` · ${new Date(group.instance.expiresAt).toLocaleDateString()}`
                                  : ""
                              }`
                            : group.value
                              ? "No instance — filled in before this event was recorded"
                              : "Responses with nothing in the grouping field"}
                        </div>
                      </button>
                    );
                  })
                )
              ) : filteredItems.length === 0 ? (
                <StatusPanel
                    tone="empty"
                    title="No submissions"
                    body={hasActiveFilters(filters) ? "Nothing matches the filters you have set." : "There is nothing in this view yet."}
                    primary={hasActiveFilters(filters) ? { label: "Clear filters", onClick: () => setFilters(EMPTY_SUBMISSION_FILTERS) } : undefined}
                  />
              ) : (
                pagedItems.map((item) => {
                  const itemKey = getPendingItemKey(item);
                  const currentLayerNumber = Math.max(item.CurrentLayer || 0, item.CurrentApprovalLayer || 0) || 1;
                  const emailStatus = getWorkflowEmailStatus(item.WorkflowEmailLog, currentLayerNumber);
                  const emailSchedule = getScheduledWorkflowEmail(item.WorkflowEmailSchedule, currentLayerNumber);
                  const hasPendingEmailSchedule = emailSchedule?.status === "scheduled";
                  const isEvaluationItem = itemCurrentTypes[itemKey] === "evaluation";
                  const isSelected = selectedItem?.Id === item.Id && selectedItem.Title === item.Title;
                  const trainingTitle = getItemTrainingTitle(item);
                  const itemStatus = getItemStatus(item);
                  const overdue = itemOverdueDays(item);

                  const titleBlock = (
                    <div style={{ minWidth: 0, display: "flex", gap: 12, alignItems: "flex-start" }}>
                      <Box aria-hidden sx={{ width: 40, height: 40, borderRadius: "50%", flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "center", backgroundColor: editorial.sky, color: editorial.navyDeep, ...siType.cardTitle }}>
                        {(item.Title || "?").trim().charAt(0).toUpperCase()}
                      </Box>
                      <div style={{ minWidth: 0 }}>
                      <div style={{ ...siType.cardTitle, color: C.textPrimary, display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", overflowWrap: "anywhere" }}>
                        {item.Title}
                        {isTestRow(item as unknown as Record<string, unknown>) && (
                          <Chip label="Test run" size="small" sx={{ height: 20, ...siType.subtext, fontWeight: 600, backgroundColor: editorial.accentSoft, color: editorial.accentText }} />
                        )}
                      </div>
                      {trainingTitle && (
                        <div style={{
                          display: "inline-block", marginTop: 4, maxWidth: "100%",
                          fontSize: 11.5, fontWeight: 700, padding: "2px 9px", borderRadius: 12,
                          background: C.purplePale, color: C.purple, overflowWrap: "anywhere",
                        }}>
                          {trainingTitle}
                        </div>
                      )}
                      </div>
                    </div>
                  );

                  const submitterBlock = (
                    <div style={{ minWidth: 0 }}>
                      {isPersonEmail(item.SubmittedBy || "") ? (
                        <div style={{ fontSize: 13.5, color: C.textPrimary, overflowWrap: "anywhere" }}>{item.SubmittedBy}</div>
                      ) : (
                        <div
                          title="This person has no email set, so they are not emailed about the outcome. Approvals still follow the routing page."
                          style={{
                            display: "inline-block", fontSize: 11.5, fontWeight: 700, padding: "2px 9px", borderRadius: 12,
                            background: C.purplePale, color: C.purple,
                          }}
                        >
                          No email set
                        </div>
                      )}
                      <div style={{ fontSize: 12, color: C.textSecond, marginTop: 2 }}>{formatDateTime(item.SubmittedAt)}</div>
                    </div>
                  );

                  const versionBlock = (
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontSize: 11.5, color: C.textMuted, display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                        <span>v{item.FormVersion || "Legacy"}</span>
                      </div>
                      <div style={{ fontSize: 11.5, color: C.textMuted, marginTop: 3 }}>
                        {formatLayerProgress(item)}
                      </div>
                    </div>
                  );

                  const scheduleChip = isEvaluationItem && (isAdmin || isSuperuser) && (
                    <div
                      title={hasPendingEmailSchedule
                        ? `Scheduled for ${formatDateTime(emailSchedule.dueAt)}`
                        : emailStatus.status === "not_sent"
                        ? emailSchedule
                          ? `Scheduled for ${formatDateTime(emailSchedule.dueAt)}`
                          : "No evaluator email delivery has been recorded."
                        : `${emailStatus.recipient} • ${emailStatus.attempts} attempt${emailStatus.attempts === 1 ? "" : "s"} • ${formatDateTime(emailStatus.lastAttemptAt)}`}
                      style={{
                        display: "inline-flex", alignItems: "center", marginTop: 6, maxWidth: "100%",
                        fontSize: 11, fontWeight: 700, padding: "3px 8px", borderRadius: 12,
                        background: hasPendingEmailSchedule ? C.amberPale
                          : emailStatus.status === "sent" ? C.greenPale
                          : emailStatus.status === "failed" ? C.redPale
                            : emailSchedule ? C.amberPale : editorial.skySoft,
                        color: hasPendingEmailSchedule ? editorial.accentText
                          : emailStatus.status === "sent" ? editorial.success
                          : emailStatus.status === "failed" ? editorial.error
                            : emailSchedule ? editorial.accentText : C.textSecond,
                      }}
                    >
                      {hasPendingEmailSchedule && emailSchedule.heldForSummary ? `Held for morning summary ${formatDateTime(emailSchedule.dueAt)}`
                        : hasPendingEmailSchedule ? `📅 Sends for evaluation ${formatDateTime(emailSchedule.dueAt)}`
                        : emailStatus.status === "sent" && emailStatus.via === "summary" ? `Sent in a summary${emailStatus.lastAttemptAt ? ` ${formatDateTime(emailStatus.lastAttemptAt)}` : ""}`
                        : emailStatus.status === "sent" ? `Sent for evaluation${emailStatus.lastAttemptAt ? ` ${formatDateTime(emailStatus.lastAttemptAt)}` : ""}`
                        : emailStatus.status === "failed" ? "Workflow email failed"
                          : emailSchedule ? `📅 Sends for evaluation ${formatDateTime(emailSchedule.dueAt)}`
                            : "Evaluation send date not set"}
                    </div>
                  );

                  const statusBlock = (
                    <div style={{ minWidth: 0 }}>
                      <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                        <span
                          style={{
                            fontSize: 11.5, fontWeight: 600, padding: "2px 8px", borderRadius: 12,
                            background: itemStatus === "approved" ? C.greenPale
                              : itemStatus === "rejected" ? C.redPale : C.amberPale,
                            color: itemStatus === "approved" ? editorial.success
                              : itemStatus === "rejected" ? editorial.error : editorial.accentText,
                          }}
                        >
                          {getItemDisplayStatus(item)}
                        </span>
                        {overdue !== null && emailStatus.status === "sent" && (
                          <span
                            title={`Emailed to ${emailStatus.recipient} on ${formatDateTime(emailStatus.sentAt || emailStatus.lastAttemptAt)}`
                              + (emailStatus.reminders ? `, reminded ${emailStatus.reminders} time${emailStatus.reminders === 1 ? "" : "s"}` : "")
                              + ". No more reminders will be sent; contact them directly or reassign the step."}
                            style={{
                              fontSize: 11.5, fontWeight: 700, padding: "2px 8px", borderRadius: 12,
                              background: C.redPale, color: editorial.error,
                            }}
                          >
                            Overdue · {overdue} days
                          </span>
                        )}
                        {item.PdfUrl && (
                          // Opens the in-app viewer, where the paper-form design can be picked.
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setPdfPreview({
                                url: absoluteSharePointUrl(item.PdfUrl as string, SP_SITE_URL),
                                filename: `${item.Title}-${item.Id}.pdf`,
                                item,
                              });
                            }}
                            style={{
                              fontSize: 11, fontWeight: 600, padding: "3px 8px", borderRadius: 8, border: "none",
                              background: C.purplePale, color: C.purple, cursor: "pointer", fontFamily: "inherit",
                            }}
                          >
                            PDF
                          </button>
                        )}
                        {needsBranchPick(item) && (
                          <span
                            style={{
                              fontSize: 11, fontWeight: 700, padding: "2px 8px", borderRadius: 12,
                              background: C.amberPale, color: editorial.accentText,
                            }}
                          >
                            Branch not selected
                          </span>
                        )}
                      </div>
                      {scheduleChip}
                    </div>
                  );

                  const actionsBlock = (
                    <div style={{ display: "flex", gap: 6, alignItems: "center", justifyContent: "flex-end" }}>
                      {(isAdmin || isSuperuser) && (
                        <button
                          title="Send workflow email now"
                          aria-label={`Send workflow email now for ${item.Title} submission ${item.Id}`}
                          onClick={(event) => {
                            event.stopPropagation();
                            void handleForceResend(item);
                          }}
                          disabled={resendingItemKey === itemKey}
                          style={{
                            width: 32, height: 32, borderRadius: "50%", border: "none",
                            background: editorial.skySoft, color: C.purple, display: "inline-flex", alignItems: "center", justifyContent: "center",
                            cursor: resendingItemKey === itemKey ? "not-allowed" : "pointer",
                            opacity: resendingItemKey === itemKey ? 0.55 : 1,
                          }}
                        >
                          <ReplayIcon style={{ fontSize: 15 }} />
                        </button>
                      )}
                      {(isAdmin || isSuperuser) && (
                        <button
                          title={item.PdfUrl ? "Rebuild and replace PDF" : "Generate PDF"}
                          aria-label={`${item.PdfUrl ? "Rebuild" : "Generate"} PDF for ${item.Title} submission ${item.Id}`}
                          onClick={(event) => {
                            event.stopPropagation();
                            void handleRegeneratePdf(item);
                          }}
                          disabled={pdfRegeneratingItemKey === itemKey}
                          style={{
                            width: 32, height: 32, borderRadius: "50%", border: "none",
                            background: editorial.skySoft, color: C.purple, display: "inline-flex", alignItems: "center", justifyContent: "center",
                            cursor: pdfRegeneratingItemKey === itemKey ? "not-allowed" : "pointer",
                            opacity: pdfRegeneratingItemKey === itemKey ? 0.55 : 1,
                          }}
                        >
                          <DescriptionIcon style={{ fontSize: 15 }} />
                        </button>
                      )}
                      <button
                        title="Delete submission permanently"
                        aria-label={`Delete ${item.Title} submission ${item.Id}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          setDeleteTarget(item);
                        }}
                        disabled={deleteLoading}
                        style={{
                          width: 32, height: 32, borderRadius: "50%", border: "none",
                          background: editorial.errorSoft, color: C.red, display: "inline-flex", alignItems: "center", justifyContent: "center",
                          cursor: deleteLoading ? "not-allowed" : "pointer", opacity: deleteLoading ? 0.55 : 1,
                        }}
                      >
                        <DeleteIcon style={{ fontSize: 15 }} />
                      </button>
                    </div>
                  );

                  return (
                    <Box
                      key={itemKey}
                      onClick={() => loadItemDetails(item)}
                      sx={{
                        p: "12px 16px", width: "100%", minWidth: TABLE_MIN_WIDTH,
                        borderRadius: `${si.radius}px`,
                        cursor: "pointer",
                        backgroundColor: isSelected ? editorial.sky : "transparent",
                        "&:hover": { backgroundColor: isSelected ? editorial.sky : editorial.blueSoft },
                        display: "grid", gridTemplateColumns: LIST_COLUMNS, columnGap: "12px", alignItems: "start",
                      }}
                    >
                      <span onClick={(event) => event.stopPropagation()} style={{ display: "flex", alignItems: "center", minHeight: 28 }}>
                        <Checkbox
                          size="small"
                          checked={checkedKeys.has(itemKey)}
                          onChange={() => toggleChecked(itemKey)}
                          slotProps={{ input: { "aria-label": `Select ${item.Title} submission ${item.Id}` } }}
                          sx={{ p: 0.25, minWidth: 0, minHeight: 0 }}
                        />
                      </span>
                      {titleBlock}
                      {submitterBlock}
                      {versionBlock}
                      {statusBlock}
                      {actionsBlock}
                    </Box>
                  );
                })
              )}
            </div>
            {filteredItems.length > SUBMISSIONS_PER_PAGE && (
              <div style={{ padding: 12, display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
                <div style={{ fontSize: 12.5, color: C.textSecond }}>
                  Showing {(listPage - 1) * SUBMISSIONS_PER_PAGE + 1}-{Math.min(listPage * SUBMISSIONS_PER_PAGE, filteredItems.length)} of {filteredItems.length}
                </div>
                <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                  <button
                    onClick={() => setListPage((page) => Math.max(1, page - 1))}
                    disabled={listPage <= 1}
                    style={{
                      padding: "6px 14px", borderRadius: 999, border: "none",
                      background: editorial.skySoft, color: listPage <= 1 ? C.textMuted : C.textSecond,
                      fontSize: 12.5, fontWeight: 600, cursor: listPage <= 1 ? "not-allowed" : "pointer",
                    }}
                  >
                    Previous
                  </button>
                  <span style={{ fontSize: 12.5, color: C.textSecond }}>Page {listPage} of {totalListPages}</span>
                  <button
                    onClick={() => setListPage((page) => Math.min(totalListPages, page + 1))}
                    disabled={listPage >= totalListPages}
                    style={{
                      padding: "6px 14px", borderRadius: 999, border: "none",
                      background: editorial.skySoft, color: listPage >= totalListPages ? C.textMuted : C.textSecond,
                      fontSize: 12.5, fontWeight: 600, cursor: listPage >= totalListPages ? "not-allowed" : "pointer",
                    }}
                  >
                    Next
                  </button>
                </div>
              </div>
            )}
          </Card>

          {/* Detail Panel */}
          <Card pad="none" sx={{ overflow: "auto", minHeight: 0 }}>
            {!selectedItem ? (
              <div style={{ padding: 48, textAlign: "center", color: C.textMuted }}>Select an item to review</div>
            ) : (
              <>
                <div style={{ padding: 16 }}>
                  <div style={{ ...siType.cardTitle, color: C.textPrimary }}>{selectedItem.Title}</div>
                  <div style={{ fontSize: 13.5, color: C.textSecond, marginTop: 4 }}>
                    Submitted by {isPersonEmail(selectedItem.SubmittedBy || "") ? selectedItem.SubmittedBy : "someone with no email set (no outcome email is sent)"} • {formatDateTime(selectedItem.SubmittedAt)}
                  </div>
                  <div style={{ fontSize: 12.5, color: C.textMuted, marginTop: 2 }}>
                    Form version: {selectedItem.FormVersion || "Legacy"}
                  </div>
                  {token && (
                    <PublicSubmissionLinkRow
                      token={token}
                      listTitle={selectedItem.Title}
                      itemId={selectedItem.Id}
                      submittedBy={selectedItem.SubmittedBy || ""}
                    />
                  )}
                  {selectedCompany && (
                    <div style={{ fontSize: 12.5, color: C.purple, marginTop: 2, fontWeight: 600 }}>
                      Company: {selectedCompany}
                    </div>
                  )}
                  {selectedItem.SelectedBranch && (
                    <div style={{ fontSize: 12.5, color: C.purple, marginTop: 2, fontWeight: 500 }}>
                      Branch: {(() => {
                        const configSource = itemLayerConfigsRef.current[getPendingItemKey(selectedItem)]
                          || formLayerConfigsRef.current[selectedItem.Title];
                        const selectedBranchKey = selectedItem.SelectedBranch.trim().toLowerCase();
                        const branch = configSource?.manualBranches?.find((candidate) =>
                          [candidate.name, candidate.label].some((value) => value.trim().toLowerCase() === selectedBranchKey),
                        );
                        return branch?.label || selectedItem.SelectedBranch;
                      })()}
                    </div>
                  )}
                  {(isAdmin || isSuperuser) && (
                    <SubmissionCorrectionsPanel
                      corrections={readSubmissionCorrections(selectedItem.WorkflowAssignmentData)}
                      formatTime={formatDateTime}
                    />
                  )}
                  {(isAdmin || isSuperuser) && token && selectedActiveLayers.length > 0 && (
                    <LayerRecipientsPanel token={token} layers={selectedActiveLayers} fields={layerFields} />
                  )}
                  {isSuperuser && selectedActiveLayers.length > 0 && (
                    <WorkflowAssignmentEditor
                      layers={selectedActiveLayers}
                      currentLayerNumber={Math.max(
                        selectedItem.CurrentLayer || 0,
                        selectedItem.CurrentApprovalLayer || 0,
                      ) || 1}
                      layerStates={completedLayers}
                      rawAssignments={selectedItem.WorkflowAssignmentData}
                      saving={assignmentSaving}
                      onSave={async (input) => { await handleSaveWorkflowAssignment(input); }}
                      renderEmailHint={token ? (email, layerNumber) => (
                        <StandInHint
                          token={token}
                          email={email}
                          intro="After saving, it also goes to"
                          currentActors={parseValidEmailList(layerFields[`L${layerNumber}_Emails`] || layerFields[`L${layerNumber}_Email`])}
                        />
                      ) : undefined}
                    />
                  )}
                  {isSuperuser && selectedActiveLayers.length > 0 && (
                    <RoutingCheckPanel
                      verdicts={routingVerdicts}
                      checking={routingChecking}
                      fixingLayer={routingFixingLayer}
                      onCheck={() => void handleCheckRouting()}
                      onFix={(layerNumber) => void handleFixRouting(layerNumber)}
                      autoChecks={readRoutingChecks(selectedItem.WorkflowAssignmentData)}
                      layerTitles={Object.fromEntries(selectedActiveLayers.map((layer) => [layer.layerNumber, layer.title || ""]))}
                      formatTime={formatDateTime}
                    />
                  )}
                  {isSuperuser && currentLayerConfig && getItemStatus(selectedItem) === "pending" && (
                    <PaperEvaluationToggle
                      key={`${getPendingItemKey(selectedItem)}-${currentLayerConfig.layerNumber}`}
                      layerType={currentLayerConfig.type}
                      onPaper={isManualPaperWorkflowStatus(
                        // The full row read on opening is the reliable status; the list's is a lighter query.
                        completedLayers[currentLayerConfig.layerNumber]?.status
                          || selectedItem.layerStatuses?.[currentLayerConfig.layerNumber],
                      )}
                      paperMailbox={PAPER_TOGGLE_MAILBOX}
                      previousOnlineEmail={previousOnlineEmail(selectedItem.WorkflowAssignmentData, currentLayerConfig.layerNumber)}
                      busy={assignmentSaving || resendingItemKey === getPendingItemKey(selectedItem)}
                      onToggle={(toPaper, email) => void handleTogglePaperEvaluation(toPaper, email)}
                    />
                  )}
                  {(isAdmin || isSuperuser) && selectedActiveLayers.length > 0 && currentLayerConfig && (
                    <div style={{ marginTop: 12, padding: 14, borderRadius: si.radiusSm, background: C.purplePale }}>
                      <div style={{ fontSize: 12.5, fontWeight: 700, color: C.purple }}>Workflow email controls</div>
                      <div style={{ fontSize: 11.5, color: C.textSecond, marginTop: 3 }}>
                        {(() => {
                          const layerNumber = Math.max(selectedItem.CurrentLayer || 0, selectedItem.CurrentApprovalLayer || 0) || 1;
                          const delivery = getWorkflowEmailStatus(selectedItem.WorkflowEmailLog, layerNumber);
                          const schedule = getScheduledWorkflowEmail(selectedItem.WorkflowEmailSchedule, layerNumber);
                          if (schedule?.status === "scheduled" && schedule.heldForSummary) return `Held for the morning summary on ${formatDateTime(schedule.dueAt)}, because ${schedule.recipient} already has another email due then. Send now sends it on its own instead.`;
                          if (schedule?.status === "scheduled") return `Scheduled for ${formatDateTime(schedule.dueAt)}.`;
                          const reminded = delivery.status === "sent" && delivery.reminders
                            ? ` Reminded ${delivery.reminders} time${delivery.reminders === 1 ? "" : "s"}, last on ${formatDateTime(delivery.lastReminderAt || "")}.`
                            : "";
                          const overdue = itemOverdueDays(selectedItem);
                          const overdueNote = overdue !== null ? ` Overdue: waiting ${overdue} days with no more reminders due.` : "";
                          if (delivery.status === "sent" && delivery.via === "summary") return `Sent to ${delivery.recipient} in a summary${delivery.summarySize ? ` of ${delivery.summarySize}` : ""} on ${formatDateTime(delivery.sentAt || delivery.lastAttemptAt)}.${reminded}${overdueNote}`;
                          if (delivery.status === "sent") return `Sent to ${delivery.recipient} on ${formatDateTime(delivery.sentAt || delivery.lastAttemptAt)} (${delivery.attempts} attempt${delivery.attempts === 1 ? "" : "s"}).${reminded}${overdueNote}`;
                          if (delivery.status === "failed") return `Last send failed on ${formatDateTime(delivery.lastAttemptAt)}.`;
                          if (schedule) return `Scheduled for ${formatDateTime(schedule.dueAt)}.`;
                          return "No workflow email has been sent or scheduled.";
                        })()}
                      </div>
                      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginTop: 9 }}>
                        <input
                          type="email"
                          value={manualEmailRecipient}
                          onChange={(event) => setManualEmailRecipient(event.target.value)}
                          placeholder="approver@example.com"
                          aria-label="Manual workflow email recipient"
                          style={{
                            flex: "1 1 220px", minWidth: 190, padding: "7px 12px", borderRadius: 999,
                            border: "none", fontSize: 12, background: editorial.white,
                          }}
                        />
                        {currentLayerType === "evaluation" && (
                          <>
                            <input
                              type="datetime-local"
                              value={customEmailDate}
                              min={toDateTimeLocalValue(new Date())}
                              onChange={(event) => setCustomEmailDate(event.target.value)}
                              style={{ padding: "7px 12px", borderRadius: 999, border: "none", fontSize: 12, background: editorial.white }}
                            />
                            <button
                              onClick={() => void handleSaveCustomEmailDate()}
                              disabled={scheduleSaving || !customEmailDate}
                              style={{
                                padding: "7px 14px", borderRadius: 999, border: "none",
                                background: editorial.white, color: C.purple, fontSize: 11.5, fontWeight: 700,
                                cursor: scheduleSaving || !customEmailDate ? "not-allowed" : "pointer",
                                opacity: scheduleSaving || !customEmailDate ? 0.55 : 1,
                              }}
                            >
                              {scheduleSaving ? "Saving..." : "Set custom date"}
                            </button>
                          </>
                        )}
                        <button
                          onClick={() => void handleForceResend(selectedItem, manualEmailRecipient)}
                          disabled={resendingItemKey === getPendingItemKey(selectedItem) || !manualEmailRecipient.trim()}
                          style={{
                            padding: "7px 14px", borderRadius: 999, border: "none",
                            background: C.purple, color: editorial.white, fontSize: 11.5, fontWeight: 700,
                            cursor: resendingItemKey === getPendingItemKey(selectedItem) || !manualEmailRecipient.trim() ? "not-allowed" : "pointer",
                            opacity: resendingItemKey === getPendingItemKey(selectedItem) || !manualEmailRecipient.trim() ? 0.55 : 1,
                          }}
                        >
                          Send now or resend
                        </button>
                      </div>
                      {token && <StandInHint token={token} email={manualEmailRecipient} />}
                      <div style={{ fontSize: 11, color: C.textMuted, marginTop: 5 }}>
                        The address above replaces the current layer recipient for this submission before sending. Send now works after sent, scheduled, or failed email states.
                      </div>
                    </div>
                  )}
                </div>

                {needsBranchSelection && getItemStatus(selectedItem) === "pending" ? (
                  <>
                    <div style={{ padding: 16, maxHeight: 400, overflow: "auto" }}>
                      <div style={{ fontSize: 13.5, fontWeight: 700, color: C.textPrimary, marginBottom: 12 }}>
                        Submitted form details
                      </div>
                      <ReadOnlySubmissionPreview
                        surveyJson={surveyJson}
                        data={responseData}
                        accessToken={token}
                        fallbackData={responseData ?? undefined}
                        compact
                      />
                    </div>
                    <div style={{ padding: 24, textAlign: "center" }}>
                      <div style={{ width: 56, height: 56, borderRadius: "50%", background: C.purplePale, display: "flex", alignItems: "center", justifyContent: "center", margin: "0 auto 16px", fontSize: 24 }}>⑂</div>
                      <div style={{ fontSize: 15, fontWeight: 700, color: C.textPrimary, marginBottom: 4 }}>Select branch</div>
                      <div style={{ fontSize: 12.5, color: C.textSecond, marginBottom: 20, maxWidth: 360, margin: "0 auto 20px" }}>
                        Review the submitted form details, then assign the branch that should handle this approval/evaluation flow.
                      </div>
                      <div style={{ display: "flex", flexDirection: "column", gap: 8, maxWidth: 260, margin: "0 auto" }}>
                        {availableBranches.map((branch) => (
                          <button key={branch.name} onClick={() => handleSelectBranch(branch.name)} disabled={branchLoading}
                            style={{ padding: "12px 16px", borderRadius: 999, border: `1.5px solid ${C.purpleMid}`, background: C.cardBg, cursor: branchLoading ? "not-allowed" : "pointer", fontSize: 13.5, fontWeight: 600, color: C.purple, fontFamily: "inherit", opacity: branchLoading ? 0.6 : 1 }}
                            onMouseEnter={e => { if (!branchLoading) { e.currentTarget.style.borderColor = C.purple; e.currentTarget.style.background = C.purplePale; }}}
                            onMouseLeave={e => { if (!branchLoading) { e.currentTarget.style.borderColor = C.purpleMid; e.currentTarget.style.background = C.cardBg; }}}>
                            {branch.label || branch.name}
                          </button>
                        ))}
                      </div>
                      {branchLoading && <div style={{ marginTop: 12, fontSize: 11.5, color: C.textMuted }}>Saving branch selection...</div>}
                    </div>
                  </>
                ) : (
                  <>
                {selectedItemLocked ? (
                  <div style={{ padding: 32, textAlign: "center" }}>
                    <div style={{ width: 48, height: 48, borderRadius: "50%", background: C.amberPale, color: C.amber, display: "flex", alignItems: "center", justifyContent: "center", margin: "0 auto 14px" }}>
                      <LockIcon style={{ fontSize: 24 }} />
                    </div>
                    <div style={{ fontSize: 15, fontWeight: 700, color: C.textPrimary, marginBottom: 6 }}>Item locked</div>
                    <div style={{ fontSize: 12.5, color: C.textSecond, lineHeight: 1.6, maxWidth: 360, margin: "0 auto" }}>
                      This layer is assigned to {selectedLayerAccess?.assignedEmail || "another approver"}. Only that assignee can review or act on it unless a superuser overrides access.
                    </div>
                  </div>
                ) : (
                  <>
                <div style={{ padding: 16, maxHeight: 400, overflow: "auto" }}>
                  <ReadOnlySubmissionPreview
                    surveyJson={surveyJson}
                    data={responseData}
                    accessToken={token}
                    fallbackData={responseData ?? undefined}
                    compact
                  />
                </div>

                {/* Layer history: show completed layers for context */}
                {Object.keys(completedLayers).length > 0 && (
                  <div style={{ padding: "16px 16px 16px" }}>
                    <div style={{ fontSize: 13.5, fontWeight: 700, color: C.textPrimary, marginBottom: 8 }}>Layer history</div>
                    {Object.entries(completedLayers)
                      .sort(([a], [b]) => parseInt(a) - parseInt(b))
                      .map(([layerNum, layer]) => {
                        const isRejected = layer.status?.toLowerCase().includes("reject");
                        const isApproved = layer.status?.toLowerCase().includes("approv") || layer.status?.toLowerCase().includes("confirm");
                        return (
                          <div key={layerNum} style={{
                            display: "flex", alignItems: "center", gap: 8, padding: "6px 10px", marginBottom: 4,
                            borderRadius: 8, fontSize: 12.5,
                            background: isRejected ? C.redPale : isApproved ? C.greenPale : "transparent",
                          }}>
                            <span style={{
                              width: 8, height: 8, borderRadius: "50%", flexShrink: 0,
                              background: isRejected ? C.red : isApproved ? C.green : C.textMuted,
                            }} />
                            <span style={{ fontWeight: 600, color: C.textPrimary, minWidth: 16 }}>
                              L{layerNum}
                            </span>
                            <span style={{ color: isRejected ? C.red : isApproved ? editorial.success : C.textMuted, fontWeight: 500, minWidth: 80 }}>
                              {layer.status || "Pending"}
                            </span>
                            {layer.email && (
                              <span style={{ color: C.textSecond }}>{layer.email}</span>
                            )}
                            {layer.rejection && (
                              <span style={{ color: C.red, marginLeft: 4 }}>— {layer.rejection}</span>
                            )}
                            {layer.signedAt && (
                              <span style={{ color: C.textMuted, marginLeft: "auto" }}>
                                {formatDateTime(layer.signedAt)}
                              </span>
                            )}
                          </div>
                        );
                      })}
                  </div>
                )}

                {/* Evaluation Form: editable SurveyJS for evaluation layers */}
                {currentLayerType === "evaluation" && getItemStatus(selectedItem) === "pending" && !isCurrentLayerTerminal(selectedItem, completedLayers) && evalForm && (
                  <div style={{ padding: "16px 16px 16px" }}>
                    <div style={{ fontSize: 13.5, fontWeight: 700, color: C.textPrimary, marginBottom: 12 }}>
                      Evaluation form
                    </div>
                    <div className="approval-survey-preview">
                      <NativeFormView runtime={evalRuntime} />
                    </div>
                  </div>
                )}

                {currentLayerConfig?.type === "approval" &&
                  currentLayerConfig.confirmationType === "signature" &&
                  getItemStatus(selectedItem) === "pending" &&
                  !isCurrentLayerTerminal(selectedItem, completedLayers) && (
                    <div style={{ padding: "16px 16px 16px" }}>
                      <div style={{ fontSize: 13.5, fontWeight: 700, color: C.textPrimary, marginBottom: 10 }}>
                        Approval signature
                      </div>
                      <SignatureCapture value={approvalSignature} onChange={setApprovalSignature} disabled={actionLoading} />
                    </div>
                  )}

                <div style={{ padding: 16, display: "flex", gap: 12 }}>
                  {currentLayerType === "evaluation" && getItemStatus(selectedItem) === "pending" && !isCurrentLayerTerminal(selectedItem, completedLayers) ? (
                    <button onClick={handleEvaluationSubmit} disabled={actionLoading || (!!evalForm && !evalValid)}
                      style={{ flex: 1, padding: "12px 16px", borderRadius: 999, border: "none",
                        background: (!evalForm || evalValid) ? C.purple : C.border, color: editorial.white, fontWeight: 600,
                        cursor: (actionLoading || (!!evalForm && !evalValid)) ? "not-allowed" : "pointer", opacity: (actionLoading || (!!evalForm && !evalValid)) ? 0.6 : 1 }}>
                      {actionLoading ? "Submitting..." : evalForm && !evalValid ? "Fill required fields" : <><DescriptionIcon style={{ fontSize: 14, marginRight: 4 }} /> Submit evaluation</>}
                    </button>
                  ) : getItemStatus(selectedItem) === "pending" && !isCurrentLayerTerminal(selectedItem, completedLayers) ? (
                    <>
                      <button onClick={handleApprove} disabled={actionLoading || (currentLayerConfig?.type === "approval" && currentLayerConfig.confirmationType === "signature" && !approvalSignature)}
                        style={{ flex: 1, padding: "12px 16px", borderRadius: 999, border: "none",
                          background: C.green, color: editorial.white, fontWeight: 600,
                          cursor: actionLoading || (currentLayerConfig?.type === "approval" && currentLayerConfig.confirmationType === "signature" && !approvalSignature) ? "not-allowed" : "pointer",
                          opacity: actionLoading || (currentLayerConfig?.type === "approval" && currentLayerConfig.confirmationType === "signature" && !approvalSignature) ? 0.6 : 1 }}>
                        {currentLayerConfig?.type === "approval" && currentLayerConfig.confirmationType === "signature" && !approvalSignature ? "Signature required" : "Approve"}
                      </button>
                      <button onClick={() => setShowRejectDialog(true)} disabled={actionLoading}
                        style={{ flex: 1, padding: "12px 16px", borderRadius: 999,
                          border: `1px solid ${C.red}`, background: "transparent", color: C.red, fontWeight: 600,
                          cursor: actionLoading ? "not-allowed" : "pointer", opacity: actionLoading ? 0.6 : 1 }}>
                        <CloseIcon style={{ fontSize: 14, marginRight: 4 }} /> Reject
                      </button>
                    </>
                  ) : (
                    <div style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center", gap: 10, flexWrap: "wrap", color: C.textMuted, fontSize: 13.5 }}>
                      <span>
                        {getItemDisplayStatus(selectedItem)} — {selectedItem.PdfUrl ? (
                          <button
                            type="button"
                            onClick={() => setPdfPreview({
                              url: absoluteSharePointUrl(selectedItem.PdfUrl, SP_SITE_URL),
                              filename: `${selectedItem.Title}-${selectedItem.Id}.pdf`,
                              item: selectedItem,
                            })}
                            style={{ background: "none", border: "none", padding: 0, font: "inherit",
                              color: C.purple, fontWeight: 600, cursor: "pointer", textDecoration: "underline" }}
                          >View PDF</button>
                        ) : "No PDF available"}
                      </span>
                      {(isAdmin || isSuperuser) && (
                        <button
                          onClick={() => void handleRegeneratePdf(selectedItem)}
                          disabled={pdfRegeneratingItemKey === getPendingItemKey(selectedItem)}
                          style={{
                            padding: "7px 14px", borderRadius: 999, border: "none",
                            background: editorial.skySoft, color: C.purple, fontSize: 11.5, fontWeight: 700,
                            cursor: pdfRegeneratingItemKey === getPendingItemKey(selectedItem) ? "not-allowed" : "pointer",
                            opacity: pdfRegeneratingItemKey === getPendingItemKey(selectedItem) ? 0.55 : 1,
                          }}
                        >
                          {pdfRegeneratingItemKey === getPendingItemKey(selectedItem) ? "Rebuilding..." : "Rebuild PDF"}
                        </button>
                      )}
                    </div>
                  )}
                </div>
                  </>
                )}
                  </>
                )}
              </>
            )}
          </Card>
        </div>
      </div>

      {/* ── Success Animation Overlay ── */}
      {actionSuccess && (
        <div style={{ position: "fixed", inset: 0, background: editorial.paper, zIndex: 2000, display: "flex", alignItems: "center", justifyContent: "center" }}>
          <div style={{ textAlign: "center" }}>
            <div style={{ width: 80, height: 80, borderRadius: "50%", background: actionSuccess.type === "rejected" ? C.red : C.green, display: "flex", alignItems: "center", justifyContent: "center", margin: "0 auto 16px" }}>
              <span style={{ fontSize: 36, color: editorial.white, fontWeight: 700, display: 'inline-flex', alignItems: 'center' }}>
              {actionSuccess.type === "rejected" ? <CloseIcon style={{ fontSize: 36 }} /> : <CheckIcon style={{ fontSize: 36 }} />}
            </span>
            </div>
            <div style={{ fontSize: 20, fontWeight: 700, color: actionSuccess.type === "rejected" ? C.red : C.green }}>{actionSuccessTitle}</div>
            <div style={{ fontSize: 12.5, color: C.textMuted, marginTop: 8, fontWeight: 500 }}>{actionSuccess.message}</div>
            {actionSuccess.pdfUrl && (
              <button
                type="button"
                onClick={() => setPdfPreview({
                  url: absoluteSharePointUrl(actionSuccess.pdfUrl, SP_SITE_URL),
                  filename: `${selectedItem?.Title ?? "submission"}.pdf`,
                  item: selectedItem ?? undefined,
                })}
                style={{ display: "inline-block", marginTop: 16, padding: "8px 20px", borderRadius: 999, background: C.purple, color: editorial.white, fontSize: 13.5, fontWeight: 600, border: "none", cursor: "pointer" }}>
                <DescriptionIcon style={{ fontSize: 14, marginRight: 4 }} /> View PDF
              </button>
            )}
            <div style={{ marginTop: 12 }}>
              <button onClick={() => { setActionSuccess(null); setSelectedItem(null); }}
                style={{ padding: "8px 18px", borderRadius: 999, border: "none", background: editorial.skySoft, color: C.textSecond, fontSize: 12.5, cursor: "pointer", fontFamily: "inherit" }}>
                Back to submissions
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
