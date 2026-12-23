import { validateApiKey, setCorsHeaders } from "./_utils/auth.js";
import {
  getGraphToken,
  getSharePointToken,
  queryMasterFormByTitle,
  queryMasterFormBySlug,
  queryWebFormVersion,
  createListItem,
  updateListItemFields,
  getListColumns,
  listExistsGraph,
  ensureDocLibrary as ensureGraphDocLibrary,
  ensureListColumns,
  uploadFileToDriveItem,
  deleteListItem,
  deleteDocLibraryFile,
  queryListItemById,
  queryAllListItems,
} from "./_utils/graphClient.js";
import { logError, logWarn } from "./_utils/logger.js";
import {
  applyLockedValues,
  canAcceptSubmission,
  instanceState,
  loadInstanceByToken,
  INSTANCE_ID_FIELD,
} from "./_utils/formInstance.js";
import { bearerFromHeaders } from "./_utils/viewerIdentity.js";
import { isGuestSessionCurrent } from "./_utils/guestMembers.js";
import { looksLikeGuestToken, verifyGuestSession } from "./_utils/guestSession.js";
import { buildWorkflowReviewLink } from "./_utils/workflowLink.js";
import { linkTokenField, mintLinkToken } from "./_utils/linkToken.js";
import { resolveDepartmentApproverFromList } from "./_utils/departmentApproverLookup.js";
import {
  isDeferredAssignee,
  layerLabel,
  resolveLayerAssignee as resolveSharedLayerAssignee,
  type ResolutionContext,
  type ResolvableLayer,
  type ResolvedLayerActors,
} from "./_utils/resolveAssignee.js";
import { createApprovalDirectoryReader } from "./_utils/approvalDirectory.js";
import { standInEmailNote } from "./_utils/resolveAssignee.js";
import { hasEvaluationLayer, readHarvestConfig } from "./_utils/directoryHarvest.js";
import { harvestSubmitter } from "./_utils/directoryHarvestWrite.js";
import { LINK_COLUMNS, isPublicSubmitter } from "./_utils/publicSubmissionLink.js";
import {
  isRegisteredForm,
  linkNewPublicSubmission,
  relinkPublicSubmissions,
  setSubmissionLink,
} from "./_utils/publicSubmissionLinkWrite.js";
import { patchHyperlinkViaSPRest, ensureTextFieldViaSPRest } from "./_utils/sharepointRest.js";
import { isFormBuilderSuperuser, resolveHrFormsOwner } from "./_utils/hrFormsOwner.js";
import { isSuperuserOnlyForm } from "./_utils/superuserOnlyForms.js";
import { handleMintTestTicket, handleStampTestRun, handleDeleteTestRuns, recordTestRunStep, recordTestRunSteps } from "./_utils/testRunActions.js";
import { verifyTestTicket, testRunFieldsFor, testRunLayerFields, withTestRunStandInFor, isTestRow, type TestRunRedirect } from "./_utils/testRun.js";
import type { TestRunStep, TestRunStepStatus } from "./_utils/testRunTrail.js";
import { allocateReferenceNumber } from "./_utils/referenceCounter.js";
import { parseReferenceNumberConfig, REFERENCE_NO_FIELD } from "./_utils/referenceNumber.js";
import { lookupSubmitterName, resolveApplicantName, resolveTrainingTitle } from "./_utils/applicantName.js";
import {
  buildWorkflowActionEmail,
  buildLayerNeedsRoutingEmail,
  buildManualPaperWorkflowEmail,
  getApplicationBaseUrl,
  resolveHrFormSender,
  resolveManualPaperAddress,
  scheduleOrDeliverWorkflowEmail,
  type WorkflowEmailScheduleConfig,
} from "./_utils/workflowEmail.js";
import { expandDistributionList } from "./_utils/groupMembers.js";
import { createPreSendCheckCache } from "./_utils/preSendRoutingCheck.js";
import { gateFirstRequestEmail, type FirstRequestEmailGate } from "./_utils/preSendGate.js";
import {
  joinEmailList,
  parseValidEmailList,
  writeLayerRecipientFields,
  type NotifyRecipientMode,
} from "./_utils/layerRecipients.js";

// ─── Why SP REST is used for Image / Hyperlink columns ────────────────────────
// Graph can create the response item and upload files, but it is unreliable for
// updating SharePoint URL-backed fields such as Hyperlink/Picture/Image columns.
//
// SharePoint REST expects the field value object, not the primitive
// "url, description" string:
//
//   { "Signature": { "__metadata": { "type": "SP.FieldUrlValue" },
//                    "Url": "https://…/signature.png",
//                    "Description": "Signature" } }
// ─────────────────────────────────────────────────────────────────────────────

// Fallback when the client does not send one. Keep in step with
// PDPA_NOTICE_VERSION in src/utils/pdpa.ts.
const PDPA_NOTICE_VERSION = "PMW-PRIVACY-NOTICE-020126";
const PDPA_RETENTION_YEARS = Number(process.env.PDPA_RETENTION_YEARS || "7");
const LAYER_PENDING_STATUS = "Pending";
/**
 * Written when the directory has no answer for a layer. Mirrors
 * isNeedsRoutingStatus() in src/utils/submissionLifecycle.ts — the submission
 * is saved and flagged, never rejected, so an unlisted person cannot cost
 * somebody their form.
 */
const LAYER_NEEDS_ROUTING_STATUS = "Needs Routing";
const FORM_SUBMITTED_STATUS = "Submitted";
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const MALAYSIA_UTC_OFFSET_MINUTES = 8 * 60;

interface ApiFixedUserLayerAssignee {
  type: "user";
  value: string;
}

interface ApiFieldReferenceLayerAssignee {
  type: "field-reference";
  value: string;
}

interface ApiDepartmentApproverLayerAssignee {
  type: "department-approver";
  value: string;
  listName?: string;
  departmentColumn?: string;
  emailColumn?: string;
  nameColumn?: string;
  roleColumn?: string;
  roleValue?: string;
}

interface ApiMultiUserLayerAssignee {
  type: "users";
  value: string;
}

interface ApiDistributionListLayerAssignee {
  type: "distribution-list";
  value: string;
}

type ApiLayerAssignee =
  | ApiFixedUserLayerAssignee
  | ApiMultiUserLayerAssignee
  | ApiDistributionListLayerAssignee
  | ApiFieldReferenceLayerAssignee
  | ApiDepartmentApproverLayerAssignee;

interface ApiLayerConfigItem {
  layerNumber: number;
  type: "approval" | "evaluation";
  authMode: "365" | "public";
  assignee: ApiLayerAssignee;
  title?: string;
  publicToken?: string;
  emailSchedule?: WorkflowEmailScheduleConfig;
  submitterRoutingRules?: ApiEvaluationSubmitterRoutingRule[];
  surveyElements?: Record<string, unknown>[];
  manualPaperWhenSenderEmail?: boolean;
  notifyEmails?: string[];
  notifyRecipientMode?: NotifyRecipientMode;
}

interface ApiEvaluationSubmitterRoutingRule {
  id?: string;
  label?: string;
  emailField?: string;
  emailValue?: string;
  employeeIdField?: string;
  employeeIdValue?: string;
  userIdField?: string;
  userIdValue?: string;
  fullNameField?: string;
  fullNameValue?: string;
  action?: "assign-evaluator" | "manual-paper" | "send-to-configured-sender";
  evaluatorEmail?: string;
}

interface ApiLayerConfig {
  layers?: ApiLayerConfigItem[];
  manualBranches?: { layers?: ApiLayerConfigItem[] }[];
}

interface ApiMatrixColumn {
  name: string;
  title: string;
  cellType?: string;
  choices?: string[];
}

interface ApiMatrixFieldSpec {
  name: string;
  columns: ApiMatrixColumn[];
}

type ApiFieldKind = "text" | "note" | "number" | "boolean" | "dateTime" | "choice" | "multiChoice" | "url" | "file";

interface ApiFieldSpec {
  name: string;
  kind: ApiFieldKind;
}

interface ApiLocalDateTimeParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  millisecond: number;
}

interface ApiSubmissionSchema {
  fields: ApiFieldSpec[];
  matrices: ApiMatrixFieldSpec[];
}

interface ApiUploadContext {
  token: string;
  listTitle: string;
  uploadLibraryByUse: Record<string, string | null>;
  uploadDataUri: ApiUploadDataUri;
  uploadLibraryDeps: ApiUploadLibraryDeps;
  uploadedFiles: ApiUploadedFile[];
}

interface ApiUploadCandidate {
  content: string;
  name?: string;
}

interface ApiDataUri {
  base64: string;
  ext: string;
  rawSize: number;
}

interface ApiUrlFieldPatch {
  fieldName: string;
  url: string;
  description: string;
  graphValue: string;
}

interface ApiUploadedFile {
  libraryName: string;
  driveItemId: string;
  url: string;
}

interface ApiSubmissionBuildResult {
  fields: Record<string, unknown>;
  urlFieldPatches: ApiUrlFieldPatch[];
  uploadedFiles: ApiUploadedFile[];
}

interface ApiCreateResponseItemResult {
  id: string;
  usedFallback: boolean;
}

interface ApiCreatedListItemRef {
  listTitle: string;
  itemId: string;
}

type ApiUploadDataUri = (
  context: ApiUploadContext,
  fieldName: string,
  candidate: ApiUploadCandidate,
  index: number,
  use: "file" | "signature",
) => Promise<{ url: string; fileName: string }>;

interface ApiBuildSubmissionOptions {
  uploadDataUri?: ApiUploadDataUri;
  uploadLibraryDeps?: ApiUploadLibraryDeps;
}

interface ApiUploadLibraryDeps {
  listExistsGraph: typeof listExistsGraph;
  ensureDocLibrary: typeof ensureGraphDocLibrary;
}

interface ApiCreateResponseItemDeps {
  createListItem: typeof createListItem;
  updateListItemFields: typeof updateListItemFields;
  deleteListItem: typeof deleteListItem;
}

interface ApiUrlFieldPatchDeps {
  getSharePointToken: typeof getSharePointToken;
  patchHyperlinkViaSPRest: typeof patchHyperlinkViaSPRest;
}

const DEFAULT_UPLOAD_LIBRARY_DEPS: ApiUploadLibraryDeps = {
  listExistsGraph,
  ensureDocLibrary: ensureGraphDocLibrary,
};

const DEFAULT_CREATE_RESPONSE_ITEM_DEPS: ApiCreateResponseItemDeps = {
  createListItem,
  updateListItemFields,
  deleteListItem,
};

const DEFAULT_URL_FIELD_PATCH_DEPS: ApiUrlFieldPatchDeps = {
  getSharePointToken,
  patchHyperlinkViaSPRest,
};

class PublicSubmissionError extends Error {
  statusCode: number;

  constructor(message: string, statusCode: number) {
    super(message);
    this.name = "PublicSubmissionError";
    this.statusCode = statusCode;
  }
}

function getRetentionUntil(from: Date = new Date()): string {
  const retentionUntil = new Date(from);
  retentionUntil.setFullYear(retentionUntil.getFullYear() + PDPA_RETENTION_YEARS);
  return retentionUntil.toISOString();
}

function parseLayerConfig(value: unknown): ApiLayerConfig | null {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const parsed = JSON.parse(value) as ApiLayerConfig;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function parseJsonValue(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function parseJsonRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const parsed = parseJsonValue(value);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;
}

function stringifyValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

function sanitizeRawJsonValue(value: unknown): unknown {
  if (typeof value === "string") {
    return value.trim().startsWith("data:") ? "[uploaded file omitted]" : value;
  }
  if (Array.isArray(value)) return value.map(sanitizeRawJsonValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, next]) => [key, sanitizeRawJsonValue(next)]),
    );
  }
  return value;
}

function buildRawJson(value: Record<string, unknown>): string {
  const json = JSON.stringify(sanitizeRawJsonValue(value));
  return json.length > 250000 ? `${json.slice(0, 250000)}...[truncated]` : json;
}

function valueToText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const key of ["email", "Email", "value", "Value", "text", "Title"]) {
      const next = record[key];
      if (typeof next === "string" && next.trim()) return next.trim();
    }
  }
  return "";
}

function toFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function toBoolean(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return undefined;
  if (["true", "yes", "1", "accepted", "checked"].includes(normalized)) return true;
  if (["false", "no", "0", "declined", "unchecked"].includes(normalized)) return false;
  return undefined;
}

const LOCAL_ISO_DATE_TIME_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T\s](\d{2})(?::(\d{2}))?(?::(\d{2})(?:\.(\d{1,3}))?)?)?$/;
const EXPLICIT_TIMEZONE_RE = /(?:z|[+-]\d{2}:?\d{2})$/i;

function isValidLocalDateTimeParts(parts: ApiLocalDateTimeParts): boolean {
  const local = new Date(Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
    parts.millisecond,
  ));
  return (
    local.getUTCFullYear() === parts.year &&
    local.getUTCMonth() === parts.month - 1 &&
    local.getUTCDate() === parts.day &&
    local.getUTCHours() === parts.hour &&
    local.getUTCMinutes() === parts.minute &&
    local.getUTCSeconds() === parts.second
  );
}

function parseLocalIsoDateTime(value: string): ApiLocalDateTimeParts | null {
  const match = value.match(LOCAL_ISO_DATE_TIME_RE);
  if (!match) return null;

  const parts: ApiLocalDateTimeParts = {
    year: Number(match[1]),
    month: Number(match[2]),
    day: Number(match[3]),
    hour: Number(match[4] ?? "0"),
    minute: Number(match[5] ?? "0"),
    second: Number(match[6] ?? "0"),
    millisecond: Number((match[7] ?? "0").padEnd(3, "0").slice(0, 3)),
  };
  return isValidLocalDateTimeParts(parts) ? parts : null;
}

function localPartsFromParsedDate(date: Date): ApiLocalDateTimeParts {
  return {
    year: date.getFullYear(),
    month: date.getMonth() + 1,
    day: date.getDate(),
    hour: date.getHours(),
    minute: date.getMinutes(),
    second: date.getSeconds(),
    millisecond: date.getMilliseconds(),
  };
}

function malaysiaLocalPartsToUtcIso(parts: ApiLocalDateTimeParts): string {
  const localAsUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
    parts.millisecond,
  );
  return new Date(localAsUtc - MALAYSIA_UTC_OFFSET_MINUTES * 60_000).toISOString();
}

function toSharePointMalaysiaDateTime(value: unknown): string | undefined {
  const text = valueToText(value);
  if (!text) return undefined;

  if (EXPLICIT_TIMEZONE_RE.test(text)) {
    const time = Date.parse(text);
    return Number.isNaN(time) ? undefined : new Date(time).toISOString();
  }

  const localIsoParts = parseLocalIsoDateTime(text);
  if (localIsoParts) return malaysiaLocalPartsToUtcIso(localIsoParts);

  const time = Date.parse(text);
  if (Number.isNaN(time)) return undefined;
  return malaysiaLocalPartsToUtcIso(localPartsFromParsedDate(new Date(time)));
}

function toStringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map(valueToText).filter(Boolean);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return [];
    const parsed = parseJsonValue(trimmed);
    if (Array.isArray(parsed)) return parsed.map(valueToText).filter(Boolean);
    return [trimmed];
  }
  const text = valueToText(value);
  return text ? [text] : [];
}

function isMatrixType(type: string): boolean {
  return type === "dynamicmatrix" || type === "matrixdynamic" || type === "tableinput";
}

function isLayoutOrDisplayOnlyType(type: string): boolean {
  return [
    "alert", "chartdisplay", "columns", "countdown", "datatable", "divider",
    "html", "image", "pagebreak", "panel", "repeater", "spacer", "videoembed",
  ].includes(type);
}

function questionFieldKind(question: Record<string, unknown>): ApiFieldKind | null {
  const type = typeof question.type === "string" ? question.type : "";
  const inputType = typeof question.inputType === "string" ? question.inputType : "";
  if (!type || isLayoutOrDisplayOnlyType(type) || isMatrixType(type)) return null;
  if (question._expression || type === "expression" || type === "formula") return "number";

  if (type === "text" && inputType) {
    if (inputType === "number" || inputType === "range") return "number";
    if (inputType === "date" || inputType === "datetime-local") return "dateTime";
  }

  if (["number", "counter", "currency", "duration", "rating", "scorecard", "slider"].includes(type)) return "number";
  if (["date", "datetime"].includes(type)) return "dateTime";
  if (["boolean", "consent"].includes(type)) return "boolean";
  if (type === "checkbox") return "multiChoice";
  if (type === "dropdown" || type === "radiogroup") return "choice";
  if (type === "comment" || type === "jsoneditor" || type === "ranking") return "note";
  if (type === "signaturepad") return "url";
  if (type === "file" || type === "imageupload") return "file";

  return "text";
}

function collectSubmissionSchema(surveyJson: Record<string, unknown>): ApiSubmissionSchema {
  const fields: ApiFieldSpec[] = [];
  const matrices: ApiMatrixFieldSpec[] = [];
  const seenFields = new Set<string>();

  function addField(name: string, kind: ApiFieldKind): void {
    if (!name || seenFields.has(name)) return;
    seenFields.add(name);
    fields.push({ name, kind });
  }

  function walk(elements: unknown[]): void {
    for (const element of elements) {
      if (!element || typeof element !== "object") continue;
      const question = element as Record<string, unknown>;
      const type = typeof question.type === "string" ? question.type : "";
      const name = typeof question.name === "string" ? question.name.trim() : "";

      if (type === "panel" && Array.isArray(question.elements)) {
        walk(question.elements);
        continue;
      }

      if (name && isMatrixType(type)) {
        const columns = Array.isArray(question.columns)
          ? question.columns
              .filter((col): col is Record<string, unknown> => !!col && typeof col === "object")
              .map((col) => ({
                name: valueToText(col.name),
                title: valueToText(col.title),
                cellType: valueToText(col.cellType) || undefined,
                choices: Array.isArray(col.choices) ? col.choices.map(valueToText).filter(Boolean) : undefined,
              }))
              .filter((col) => col.name)
          : [];
        matrices.push({ name, columns });
        continue;
      }

      if (name) {
        const kind = questionFieldKind(question);
        if (kind) addField(name, kind);
      }

      if (Array.isArray(question.elements)) {
        walk(question.elements);
      }
    }
  }

  const pages = Array.isArray(surveyJson.pages) ? surveyJson.pages : [];
  for (const page of pages) {
    if (page && typeof page === "object" && Array.isArray((page as Record<string, unknown>).elements)) {
      walk((page as { elements: unknown[] }).elements);
    }
  }

  return { fields, matrices };
}

async function getPublishedFormSnapshot(
  token: string,
  formConfig: Record<string, unknown>,
  publishKey?: string,
): Promise<{ surveyJson: Record<string, unknown>; layerConfig?: unknown; publishKey?: string; publishLabel?: string; publishStatus?: string; publishExpiresAt?: string } | null> {
  const formTitle = valueToText(formConfig.Title);
  const targetVersion = valueToText(formConfig.CurrentVersion) || "1.0";
  if (!formTitle) return null;

  const row = (await queryWebFormVersion(token, formTitle, targetVersion, publishKey))?.fields;
  const parsed = parseJsonRecord(row?.SurveyJSON);
  const surveyJson = parsed?.surveyJson ?? parsed;
  return surveyJson && typeof surveyJson === "object" && !Array.isArray(surveyJson)
    ? {
        surveyJson: surveyJson as Record<string, unknown>,
        layerConfig: parsed?.layerConfig,
        publishKey: valueToText(parsed?.publishKey) || publishKey,
        publishLabel: valueToText(parsed?.publishLabel),
        publishStatus: valueToText(row?.PublishStatus),
        publishExpiresAt: valueToText(row?.PublishExpiresAt),
      }
    : null;
}

function isExpiredProfile(value: string): boolean {
  return value.trim() !== "" && Date.parse(value) <= Date.now();
}

function extractUploadCandidates(value: unknown): ApiUploadCandidate[] {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith("data:")) return [{ content: trimmed }];
    if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
      const parsed = parseJsonValue(trimmed);
      if (parsed !== undefined) return extractUploadCandidates(parsed);
    }
    return [];
  }
  if (Array.isArray(value)) {
    return value.flatMap(extractUploadCandidates);
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const content = record.content ?? record.data ?? record.fileContent;
    if (typeof content === "string" && content.trim().startsWith("data:")) {
      return [{ content, name: valueToText(record.name) || valueToText(record.fileName) || undefined }];
    }
  }
  return [];
}

function parseDataUri(value: string): ApiDataUri | null {
  const match = value.match(/^data:([a-zA-Z0-9.+-]+\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
  if (!match) return null;
  const mime = match[1];
  const base64 = match[2];
  const rawSize = Math.ceil((base64.length * 3) / 4);
  const ext = (mime.split("/").pop() || "bin").replace(/[^a-zA-Z0-9]/g, "") || "bin";
  return { base64, ext, rawSize };
}

async function resolveExistingUploadLibrary(
  context: ApiUploadContext,
  use: "file" | "signature",
): Promise<string> {
  const cached = context.uploadLibraryByUse[use];
  if (cached) return cached;
  if (cached === null) {
    throw new PublicSubmissionError(
      "Upload storage is not provisioned for this public form. Please republish the form before trying again.",
      409,
    );
  }

  const perFormLibrary = `${context.listTitle} Files`;
  const deps = context.uploadLibraryDeps;

  if (use === "signature") {
    try {
      const libraryName = await deps.ensureDocLibrary(context.token, "Signature Images");
      if (libraryName) {
        context.uploadLibraryByUse[use] = "Signature Images";
        return "Signature Images";
      }
    } catch (ensureError) {
      logWarn("api:submit-form", "System signature image library ensure failed; trying existing upload libraries", {
        listTitle: context.listTitle,
        errorMessage: ensureError instanceof Error ? ensureError.message.slice(0, 250) : String(ensureError).slice(0, 250),
      });
    }
  }

  const candidates = [perFormLibrary, "Documents", "Shared Documents"];
  for (const candidate of candidates) {
    if (await deps.listExistsGraph(context.token, candidate)) {
      context.uploadLibraryByUse[use] = candidate;
      return candidate;
    }
  }

  context.uploadLibraryByUse[use] = null;
  throw new PublicSubmissionError(
    "Upload storage is not provisioned for this public form. Please republish the form before trying again.",
    409,
  );
}

async function uploadDataUri(
  context: ApiUploadContext,
  fieldName: string,
  candidate: ApiUploadCandidate,
  index: number,
  use: "file" | "signature",
): Promise<{ url: string; fileName: string }> {
  const parsed = parseDataUri(candidate.content);
  if (!parsed) {
    throw new Error(`Invalid data URI for field "${fieldName}".`);
  }
  if (parsed.rawSize > MAX_UPLOAD_BYTES) {
    throw new Error(`Field "${fieldName}" upload exceeds the 10MB limit.`);
  }
  const libraryName = await resolveExistingUploadLibrary(context, use);
  const safeList = context.listTitle.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 60) || "form";
  const safeField = fieldName.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 60) || "upload";
  const originalName = candidate.name ? candidate.name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80) : "";
  const fileName = originalName || `${safeList}_${safeField}_${Date.now()}_${index}.${parsed.ext}`;
  const binary = new Uint8Array(Buffer.from(parsed.base64, "base64"));
  const uploaded = await uploadFileToDriveItem(context.token, libraryName, fileName, binary);
  if (uploaded.id) {
    context.uploadedFiles.push({ libraryName, driveItemId: uploaded.id, url: uploaded.webUrl });
  }
  return { url: uploaded.webUrl, fileName };
}

async function coerceFieldValue(
  context: ApiUploadContext,
  spec: ApiFieldSpec,
  value: unknown,
): Promise<unknown> {
  if (value === undefined || value === null) return undefined;

  if (spec.kind === "file") {
    const candidates = extractUploadCandidates(value);
    if (candidates.length > 0) {
      const uploads: string[] = [];
      for (let index = 0; index < candidates.length; index++) {
        const uploaded = await context.uploadDataUri(context, spec.name, candidates[index], index, "file");
        uploads.push(uploaded.url);
      }
      return uploads.length === 1 ? uploads[0] : JSON.stringify(uploads);
    }
    return stringifyValue(valueToText(value) || value);
  }

  // "url" kind (signaturepad) is handled separately in coerceUrlFieldPatch —
  // return undefined here so it doesn't end up in the main fields payload.
  if (spec.kind === "url") {
    return undefined;
  }

  switch (spec.kind) {
    case "number":
      return toFiniteNumber(value);
    case "boolean":
      return toBoolean(value);
    case "dateTime":
      return toSharePointMalaysiaDateTime(value);
    case "multiChoice":
      return toStringArray(value);
    case "choice":
      return valueToText(value) || undefined;
    case "note":
      return stringifyValue(value);
    case "text":
    default:
      return stringifyValue(valueToText(value) || value);
  }
}

function errorMessage(error: unknown, maxLength = 250): string {
  return error instanceof Error ? error.message.slice(0, maxLength) : String(error).slice(0, maxLength);
}

const TEST_RUN_STEP_STATUSES: TestRunStepStatus[] = ["pass", "fail", "warn", "skip", "pending"];

/**
 * Whitelists the shape and status of a `record-test-run-step` request body
 * before it ever reaches `appendTestRunStep`. That function writes whatever
 * it is given verbatim into the row's TestRunLog JSON; without this check, a
 * malformed or unrecognised `status` from the browser (a typo, a stale
 * client, or a request crafted by hand) would be stored as-is and later trip
 * up the panel's status-dot lookup, which only knows the five real statuses.
 */
function validateTestRunStepInput(value: unknown): Omit<TestRunStep, "at"> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.step !== "string" || !record.step.trim()) return null;
  if (typeof record.label !== "string" || !record.label.trim()) return null;
  if (typeof record.status !== "string" || !TEST_RUN_STEP_STATUSES.includes(record.status as TestRunStepStatus)) return null;
  if (record.detail !== undefined && typeof record.detail !== "string") return null;
  if (record.order !== undefined && (typeof record.order !== "number" || !Number.isFinite(record.order))) return null;
  return {
    step: record.step,
    label: record.label,
    status: record.status as TestRunStepStatus,
    detail: typeof record.detail === "string" ? record.detail : undefined,
    order: typeof record.order === "number" ? record.order : 0,
  };
}

function graphUrlFieldValue(url: string, description: string): string {
  const label = description.trim() || url;
  return `${url}, ${label}`;
}

async function coerceUrlFieldPatch(
  context: ApiUploadContext,
  spec: ApiFieldSpec,
  value: unknown,
): Promise<ApiUrlFieldPatch | null> {
  if (value === undefined || value === null) return null;

  const candidates = extractUploadCandidates(value);
  if (candidates.length > 0) {
    const uploaded = await context.uploadDataUri(context, spec.name, candidates[0], 0, "signature");
    return {
      fieldName: spec.name,
      url: uploaded.url,
      description: "Signature",
      graphValue: graphUrlFieldValue(uploaded.url, "Signature"),
    };
  }

  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const url = valueToText(record.Url) || valueToText(record.url);
    if (url) {
      return {
        fieldName: spec.name,
        url,
        description: valueToText(record.Description) || "Signature",
        graphValue: graphUrlFieldValue(url, valueToText(record.Description) || "Signature"),
      };
    }
  }

  const url = valueToText(value);
  if (!url) return null;
  return {
    fieldName: spec.name,
    url,
    description: "Signature",
    graphValue: graphUrlFieldValue(url, "Signature"),
  };
}

function coerceMatrixCellValue(value: unknown, column: ApiMatrixColumn): unknown {
  if (value === undefined || value === null) return undefined;
  switch (column.cellType) {
    case "number":
      return toFiniteNumber(value);
    case "boolean":
      return toBoolean(value);
    case "date":
    case "datetime":
      return toSharePointMalaysiaDateTime(value);
    case "checkbox":
      return Array.isArray(column.choices) && column.choices.length > 0
        ? toStringArray(value)
        : toBoolean(value);
    case "dropdown":
      return Array.isArray(value) ? toStringArray(value) : valueToText(value);
    case "text":
    default:
      return stringifyValue(valueToText(value) || value);
  }
}

async function buildSubmissionFields(
  token: string,
  listTitle: string,
  incomingBody: Record<string, unknown>,
  formConfig: Record<string, unknown>,
  schema: ApiSubmissionSchema,
  options: ApiBuildSubmissionOptions = {},
): Promise<ApiSubmissionBuildResult> {
  const context: ApiUploadContext = {
    token,
    listTitle,
    uploadLibraryByUse: {},
    uploadDataUri: options.uploadDataUri ?? uploadDataUri,
    uploadLibraryDeps: options.uploadLibraryDeps ?? DEFAULT_UPLOAD_LIBRARY_DEPS,
    uploadedFiles: [],
  };
  const fields: Record<string, unknown> = {
    SubmittedAt: new Date().toISOString(),
    FormVersion: valueToText(formConfig.CurrentVersion) || "1.0",
    PublishKey: valueToText(formConfig.CurrentPublishKey) || "production",
    FormID: valueToText(formConfig.FormID),
    SubmittedBy: "GUEST",
  };
  const rawJsonBody: Record<string, unknown> = { ...incomingBody };
  const urlFieldPatches: ApiUrlFieldPatch[] = [];

  for (const spec of schema.fields) {
    if (!(spec.name in incomingBody)) continue;
    if (spec.kind === "url") {
      const patch = await coerceUrlFieldPatch(context, spec, incomingBody[spec.name]);
      if (patch) {
        urlFieldPatches.push(patch);
        // ── Image column fields are excluded from the Graph create payload ──
        // They are written after item creation via SharePoint REST FieldUrlValue.
        // graphValue is retained on the patch for RawJSON reference only.
        rawJsonBody[spec.name] = patch.url;
      }
      continue;
    }
    const coerced = await coerceFieldValue(context, spec, incomingBody[spec.name]);
    if (coerced !== undefined) fields[spec.name] = coerced;
  }

  for (const matrix of schema.matrices) {
    const rawMatrix = incomingBody[matrix.name];
    const rawMatrixRecord =
      rawMatrix && typeof rawMatrix === "object" && !Array.isArray(rawMatrix)
        ? (rawMatrix as Record<string, unknown>)
        : null;
    const html =
      valueToText(incomingBody[`${matrix.name}_Response`]) ||
      valueToText(incomingBody[`${matrix.name}_Html`]) ||
      valueToText(rawMatrixRecord?.html);
    const json =
      valueToText(incomingBody[`${matrix.name}_Json`]) ||
      valueToText(rawMatrixRecord?.json) ||
      (Array.isArray(rawMatrixRecord?.rows) ? JSON.stringify(rawMatrixRecord.rows) : "");
    if (html) {
      fields[`${matrix.name}_Response`] = html;
      fields[`${matrix.name}_Html`] = html;
    }
    if (json) fields[`${matrix.name}_Json`] = json;
  }

  fields.RawJSON = buildRawJson(rawJsonBody);

  return { fields, urlFieldPatches, uploadedFiles: context.uploadedFiles };
}

async function getColumnKeyResolver(
  token: string,
  listTitle: string,
): Promise<(fieldName: string) => string | null> {
  const columns = await getListColumns(token, listTitle);
  const byName = new Map<string, string>();
  for (const column of columns) {
    byName.set(column.name.toLowerCase(), column.name);
    byName.set(column.displayName.toLowerCase(), column.name);
  }
  return (fieldName: string) => byName.get(fieldName.toLowerCase()) ?? null;
}

// Columns a list provisioned before a later feature simply does not have —
// multi-actor layers, and the note explaining why a layer could not be routed.
// Routing still works off L{n}_Email and L{n}_Status, so dropping these is far
// better than refusing the submission over a schema gap only an admin can
// close. Anchored so a form field that merely ends in "_Emails" is still
// reported as a genuine gap.
const OPTIONAL_LAYER_COLUMN_RE = /^(L\d+_(Emails|NotifyEmails|ActedBy)|RoutingNotes)$/;

function mapToExistingColumns(
  fields: Record<string, unknown>,
  resolveColumnKey: (fieldName: string) => string | null,
  listTitle: string,
  droppedFieldNames?: string[],
): Record<string, unknown> {
  const mapped: Record<string, unknown> = {};
  for (const [fieldName, value] of Object.entries(fields)) {
    const columnKey = resolveColumnKey(fieldName);
    if (!columnKey) {
      if (OPTIONAL_LAYER_COLUMN_RE.test(fieldName)) {
        logWarn("api:submit-form", "Multi-assignee layer column missing; republish to enable it", {
          listTitle,
          fieldName,
        });
        droppedFieldNames?.push(fieldName);
        continue;
      }
      logWarn("api:submit-form", "Submitted field missing from response list schema", { listTitle, fieldName });
      throw new PublicSubmissionError(
        `The public form field "${fieldName}" is not provisioned. Please republish the form before trying again.`,
        409,
      );
    }
    mapped[columnKey] = value;
  }
  return mapped;
}

function omitUrlPatchFields(
  fields: Record<string, unknown>,
  patches: ApiUrlFieldPatch[],
): Record<string, unknown> {
  if (patches.length === 0) return fields;
  const urlFieldNames = new Set(patches.map((patch) => patch.fieldName.toLowerCase()));
  return Object.fromEntries(
    Object.entries(fields).filter(([fieldName]) => !urlFieldNames.has(fieldName.toLowerCase())),
  );
}

function isGraphItemCreatePayloadFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const message = error.message;
  return (
    (message.includes("/items 400") && message.includes("invalidRequest")) ||
    (message.includes("/items 500") && message.includes("generalException"))
  );
}

function isCoreSubmissionField(fieldName: string): boolean {
  return (
    fieldName === "SubmittedAt" ||
    fieldName === "SubmittedBy" ||
    fieldName === "FormVersion" ||
    fieldName === "PublishKey" ||
    fieldName === "FormID" ||
    fieldName === REFERENCE_NO_FIELD ||
    fieldName === "RawJSON" ||
    fieldName === "PDPAConsent" ||
    fieldName === "PDPANoticeVersion" ||
    fieldName === "PDPAConsentAt" ||
    fieldName === "RetentionUntil" ||
    fieldName === "Status" ||
    fieldName === "FormStatus" ||
    fieldName === "CurrentLayer" ||
    fieldName === "CurrentApprovalLayer" ||
    /^L\d+_(Status|Email)$/.test(fieldName)
  );
}

function graphFieldValueFallback(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(valueToText).filter(Boolean).join("; ");
  if (value && typeof value === "object") {
    return valueToText(value) || stringifyValue(value);
  }
  return value;
}

async function patchFieldWithFallback(
  token: string,
  listTitle: string,
  itemId: string,
  fieldName: string,
  value: unknown,
  deps: Pick<ApiCreateResponseItemDeps, "updateListItemFields"> = DEFAULT_CREATE_RESPONSE_ITEM_DEPS,
): Promise<void> {
  try {
    await deps.updateListItemFields(token, listTitle, itemId, { [fieldName]: value });
    return;
  } catch (firstError) {
    const fallback = graphFieldValueFallback(value);
    if (Object.is(fallback, value)) {
      logWarn("api:submit-form", "Required field Graph patch failed", {
        listTitle,
        fieldName,
        errorMessage: firstError instanceof Error ? firstError.message.slice(0, 250) : String(firstError).slice(0, 250),
      });
      throw new PublicSubmissionError(`Could not save submitted field "${fieldName}". Please try again.`, 500);
    }
    try {
      await deps.updateListItemFields(token, listTitle, itemId, { [fieldName]: fallback });
      return;
    } catch (fallbackError) {
      logWarn("api:submit-form", "Required field Graph patch fallback failed", {
        listTitle,
        fieldName,
        errorMessage:
          fallbackError instanceof Error ? fallbackError.message.slice(0, 250) : String(fallbackError).slice(0, 250),
      });
      throw new PublicSubmissionError(`Could not save submitted field "${fieldName}". Please try again.`, 500);
    }
  }
}

async function createResponseItem(
  token: string,
  listTitle: string,
  fields: Record<string, unknown>,
  deps: ApiCreateResponseItemDeps = DEFAULT_CREATE_RESPONSE_ITEM_DEPS,
): Promise<ApiCreateResponseItemResult> {
  try {
    const result = await deps.createListItem(token, listTitle, fields);
    return { ...result, usedFallback: false };
  } catch (error) {
    if (!isGraphItemCreatePayloadFailure(error)) throw error;

    const coreFields = Object.fromEntries(
      Object.entries(fields).filter(([fieldName]) => isCoreSubmissionField(fieldName)),
    );
    const optionalFields = Object.entries(fields).filter(([fieldName]) => !isCoreSubmissionField(fieldName));

    logWarn("api:submit-form", "Full Graph item create failed; retrying core create then field patches", {
      listTitle,
      fieldCount: Object.keys(fields).length,
      optionalFieldCount: optionalFields.length,
    });

    const result = await deps.createListItem(token, listTitle, coreFields);
    let patched = 0;
    try {
      for (const [fieldName, value] of optionalFields) {
        await patchFieldWithFallback(token, listTitle, result.id, fieldName, value, deps);
        patched++;
      }
    } catch (patchError) {
      try {
        await deps.deleteListItem(token, listTitle, result.id);
      } catch (deleteError) {
        logWarn("api:submit-form", "Failed to delete partial response after field patch failure", {
          listTitle,
          itemId: result.id,
          patched,
          errorMessage: errorMessage(deleteError),
        });
      }
      throw patchError;
    }
    return { ...result, usedFallback: true };
  }
}

async function applyUrlFieldPatches(
  listTitle: string,
  itemId: string,
  patches: ApiUrlFieldPatch[],
  resolveColumnKey: (fieldName: string) => string | null,
  deps: ApiUrlFieldPatchDeps = DEFAULT_URL_FIELD_PATCH_DEPS,
): Promise<void> {
  if (patches.length === 0) return;

  const resolvedPatches = patches.map((patch) => {
    const columnKey = resolveColumnKey(patch.fieldName);
    if (!columnKey) {
      logWarn("api:submit-form", "Signature field missing from response list schema", {
        listTitle,
        fieldName: patch.fieldName,
      });
      throw new PublicSubmissionError(
        `The public form signature field "${patch.fieldName}" is not provisioned. Please republish the form before trying again.`,
        409,
      );
    }
    return { patch, columnKey };
  });

  let sharePointToken: string;
  try {
    sharePointToken = await deps.getSharePointToken();
  } catch (tokenError) {
    logWarn("api:submit-form", "SharePoint REST token unavailable for URL field patch", {
      listTitle,
      errorMessage: errorMessage(tokenError),
    });
    throw new PublicSubmissionError("Could not authenticate to save signature image. Please try again.", 500);
  }

  for (const { patch, columnKey } of resolvedPatches) {
    try {
      await deps.patchHyperlinkViaSPRest(sharePointToken, listTitle, itemId, columnKey, patch.url, patch.description);
    } catch (patchError) {
      logWarn("api:submit-form", "SharePoint REST FieldUrlValue update failed", {
        listTitle,
        fieldName: patch.fieldName,
        errorMessage: errorMessage(patchError),
      });
      throw new PublicSubmissionError(`Could not save uploaded image link to "${patch.fieldName}". Please try again.`, 500);
    }
  }
}

async function cleanupUploadedFiles(token: string, uploadedFiles: ApiUploadedFile[]): Promise<void> {
  for (const uploaded of uploadedFiles) {
    try {
      await deleteDocLibraryFile(token, uploaded.libraryName, uploaded.driveItemId);
    } catch (deleteError) {
      logWarn("api:submit-form", "Failed to delete uploaded file after public submission failure", {
        libraryName: uploaded.libraryName,
        driveItemId: uploaded.driveItemId,
        errorMessage: errorMessage(deleteError),
      });
    }
  }
}

async function cleanupPartialSubmission(
  token: string,
  listTitle: string,
  parentId: string,
  uploadedFiles: ApiUploadedFile[],
  childItemRefs: ApiCreatedListItemRef[],
): Promise<void> {
  for (const child of [...childItemRefs].reverse()) {
    try {
      await deleteListItem(token, child.listTitle, child.itemId);
    } catch (deleteError) {
      logWarn("api:submit-form", "Failed to delete matrix child item after public submission failure", {
        listTitle: child.listTitle,
        itemId: child.itemId,
        errorMessage: errorMessage(deleteError),
      });
    }
  }

  try {
    await deleteListItem(token, listTitle, parentId);
  } catch (deleteError) {
    logWarn("api:submit-form", "Failed to delete partial response after public submission failure", {
      listTitle,
      itemId: parentId,
      errorMessage: errorMessage(deleteError),
    });
  }

  await cleanupUploadedFiles(token, uploadedFiles);
}

function toResolvedActors(email: string, name: string): ResolvedLayerActors {
  const trimmed = email.trim();
  return { email: trimmed, name, emails: trimmed ? [trimmed] : [] };
}

/**
 * Resolves one layer's actors through the shared resolver, supplying the Graph
 * flavoured ports.
 *
 * `error` means the layer is misconfigured — the submission cannot proceed, so
 * it is rethrown. `parked` means the directory simply has no answer yet, which
 * is an everyday state while the org chart is still being filled in: the
 * submission is kept and the layer is flagged for an admin to route once.
 */
async function resolveLayerAssignee(
  token: string,
  layer: ApiLayerConfigItem,
  formBody: Record<string, unknown>,
  context: ResolutionContext,
  layerConfig: ApiLayerConfig | null,
): Promise<ResolvedLayerActors & { parkedReason?: string }> {
  const directory = createApprovalDirectoryReader(token, { layerConfig });
  const resolved = await resolveSharedLayerAssignee(
    layer as ResolvableLayer,
    formBody,
    {
      lookupDepartmentApprover: (target, submittedData) =>
        resolveDepartmentApproverFromList(
          token,
          target.assignee as ApiDepartmentApproverLayerAssignee,
          submittedData,
          layerLabel(target),
        ),
      expandDistributionList: (_target, address) => expandDistributionList(token, address),
      lookupPerson: directory.lookupPerson,
      lookupSwitchedOff: directory.lookupSwitchedOff,
      lookupSubject: directory.lookupSubject,
      lookupRoleHolder: directory.lookupRoleHolder,
    },
    {
      context,
      emptyDistributionListError: (label, address) =>
        `${label}: no members could be read from the distribution list ${address}. `
        + "Check the address and that Group.Read.All is granted to the app registration.",
    },
  );
  if (resolved.error) throw new Error(resolved.error);
  return {
    email: resolved.email,
    name: resolved.name,
    emails: resolved.emails,
    deliverTo: resolved.deliverTo,
    parkedReason: resolved.parked?.reason,
  };
}

function normalizedRoutingValue(value: unknown): string {
  return valueToText(value).trim().toLowerCase();
}

function lookupSubmittedField(formBody: Record<string, unknown>, fieldName: string | undefined): string {
  if (!fieldName) return "";
  if (Object.prototype.hasOwnProperty.call(formBody, fieldName)) return valueToText(formBody[fieldName]);
  const normalizedField = fieldName.toLowerCase().replace(/[^a-z0-9]+/g, "");
  const key = Object.keys(formBody).find((candidate) =>
    candidate.toLowerCase().replace(/_x[0-9a-f]{4}_/g, "").replace(/[^a-z0-9]+/g, "") === normalizedField
  );
  return key ? valueToText(formBody[key]) : "";
}

function matchingSubmitterRule(
  layer: ApiLayerConfigItem,
  formBody: Record<string, unknown>,
): ApiEvaluationSubmitterRoutingRule | null {
  for (const rule of layer.submitterRoutingRules ?? []) {
    const expectedEmail = normalizedRoutingValue(rule.emailValue);
    const expectedEmployeeId = normalizedRoutingValue(rule.employeeIdValue);
    const expectedUserId = normalizedRoutingValue(rule.userIdValue);
    const expectedFullName = normalizedRoutingValue(rule.fullNameValue);
    if (!expectedEmail && !expectedEmployeeId && !expectedUserId && !expectedFullName) continue;

    if (expectedEmail) {
      const submittedBy = normalizedRoutingValue(formBody.SubmittedBy);
      const fieldEmail = normalizedRoutingValue(lookupSubmittedField(formBody, rule.emailField));
      if (submittedBy !== expectedEmail && fieldEmail !== expectedEmail) continue;
    }

    if (expectedEmployeeId) {
      const employeeId = normalizedRoutingValue(lookupSubmittedField(formBody, rule.employeeIdField));
      if (employeeId !== expectedEmployeeId) continue;
    }

    if (expectedUserId) {
      const userId = normalizedRoutingValue(lookupSubmittedField(formBody, rule.userIdField));
      if (userId !== expectedUserId) continue;
    }

    if (expectedFullName) {
      const fullName = normalizedRoutingValue(lookupSubmittedField(formBody, rule.fullNameField));
      if (fullName !== expectedFullName) continue;
    }

    return rule;
  }
  return null;
}

function normalizeEmail(value: string): string {
  return value.trim().toLowerCase();
}

function manualPaperStatusForLayer(layer: ApiLayerConfigItem): string {
  return layer.type === "evaluation" ? "Manual Evaluation Required" : "Manual Approval Required";
}

function isManualPaperLayerStatus(value: unknown): boolean {
  const normalized = valueToText(value).trim().toLowerCase();
  return normalized === "manual evaluation required" || normalized === "manual approval required";
}

function isNeedsRoutingLayerStatus(value: unknown): boolean {
  return valueToText(value).trim().toLowerCase() === LAYER_NEEDS_ROUTING_STATUS.toLowerCase();
}

/**
 * Adds one line to the item's routing notes without losing what is there.
 *
 * The notes are what an admin reads when a submission needs a hand, and they
 * now carry two kinds of line: why a layer could not be routed, and who was
 * added to the directory. Both matter, so neither overwrites the other.
 */
function appendRoutingNote(formBody: Record<string, unknown>, note: string): void {
  if (!note) return;
  const existing = valueToText(formBody.RoutingNotes);
  formBody.RoutingNotes = existing ? `${existing}\n${note}` : note;
}

/**
 * Adds the submitter to the Approval Directory when this form asks for it and
 * they are not listed yet, and says so on the submission.
 *
 * Runs *after* routing, deliberately. Routing parks on a person it cannot
 * find, which is what should happen — the guessed row is a question for an
 * admin, not an answer to route on. Harvesting first would resolve the layer
 * to a guessed HOD and send somebody's appraisal off on it unreviewed.
 *
 * Answers "" for a form that was never switched on, a person already listed,
 * or any failure: a directory that will not cooperate is never allowed to cost
 * a submission.
 */
async function harvestDirectoryRow(
  token: string,
  formBody: Record<string, unknown>,
  layerConfig: ApiLayerConfig | null,
): Promise<string> {
  const config = readHarvestConfig(layerConfig);
  if (!config || !hasEvaluationLayer(layerConfig)) return "";

  try {
    const result = await harvestSubmitter({
      token,
      config,
      data: formBody,
      submittedBy: valueToText(formBody.SubmittedBy),
    });
    return result?.note ?? "";
  } catch (error) {
    logWarn("api:submit-form", "Directory harvest failed", {
      errorMessage: error instanceof Error ? error.message : String(error),
    });
    return "";
  }
}

/** The parked reason recorded for one layer, for the routing notice to quote. */
function routingReasonForLayer(formBody: Record<string, unknown>, layerNumber: number): string {
  const prefix = `Layer ${layerNumber}: `;
  const line = valueToText(formBody.RoutingNotes)
    .split(/\r?\n/)
    .find((entry) => entry.startsWith(prefix));
  return line ? line.slice(prefix.length) : "the layer could not be routed automatically";
}

function shouldUseManualPaperForSender(layer: ApiLayerConfigItem, email: string): boolean {
  if (layer.manualPaperWhenSenderEmail === false) return false;
  const sentinel = normalizeEmail(resolveManualPaperAddress());
  return !!sentinel && normalizeEmail(email) === sentinel;
}

async function applyLayerConfigWorkflow(
  token: string,
  formBody: Record<string, unknown>,
  layerConfig: ApiLayerConfig | null,
  testRun?: { testEmail: string; onBehalfOf?: string },
): Promise<void> {
  const manualBranches = layerConfig?.manualBranches ?? [];
  if (manualBranches.length > 0) {
    formBody.FormStatus = FORM_SUBMITTED_STATUS;
    formBody.Status = FORM_SUBMITTED_STATUS;
    formBody.CurrentLayer = 0;
    formBody.CurrentApprovalLayer = 0;
    appendRoutingNote(formBody, await harvestDirectoryRow(token, formBody, layerConfig));
    return;
  }

  const layers = layerConfig?.layers ?? [];
  if (layers.length === 0) {
    appendRoutingNote(formBody, await harvestDirectoryRow(token, formBody, layerConfig));
    return;
  }

  // A test run puts every step on the tester instead. See testRunLayerFields.
  if (testRun) {
    Object.assign(formBody, testRunLayerFields(
      layers.map((layer) => layer.layerNumber),
      testRun.testEmail,
      LAYER_PENDING_STATUS,
      testRun.onBehalfOf,
    ));
    formBody.FormStatus = FORM_SUBMITTED_STATUS;
    formBody.CurrentLayer = layers[0]?.layerNumber ?? 1;
    formBody.CurrentApprovalLayer = formBody.CurrentLayer;
    return;
  }

  // Chain routing needs an identity the form body does not carry. Public
  // submissions record "GUEST", which the resolver treats as unusable and
  // parks on rather than guessing.
  const context: ResolutionContext = { submitterEmail: valueToText(formBody.SubmittedBy) };
  const parkedReasons: string[] = [];

  for (const layer of layers) {
    const layerNumber = layer.layerNumber;
    const matchedRule = matchingSubmitterRule(layer, formBody);
    if (matchedRule?.action === "manual-paper" || matchedRule?.action === "send-to-configured-sender") {
      const sender = matchedRule.action === "send-to-configured-sender" ? resolveHrFormSender() : "";
      formBody[`L${layerNumber}_Status`] = manualPaperStatusForLayer(layer);
      writeLayerRecipientFields(formBody, layer, sender ? [sender] : []);
      continue;
    }

    // A layer routing from the previous layer's actor cannot be resolved yet —
    // nobody has acted. It is left empty and resolved when it becomes current.
    if (isDeferredAssignee(layer.assignee)) {
      formBody[`L${layerNumber}_Status`] = LAYER_PENDING_STATUS;
      writeLayerRecipientFields(formBody, layer, []);
      continue;
    }

    const resolved = matchedRule?.action === "assign-evaluator"
      ? toResolvedActors(valueToText(matchedRule.evaluatorEmail), "")
      : await resolveLayerAssignee(token, layer, formBody, context, layerConfig);

    if ("parkedReason" in resolved && resolved.parkedReason) {
      parkedReasons.push(`Layer ${layerNumber}: ${resolved.parkedReason}`);
      formBody[`L${layerNumber}_Status`] = LAYER_NEEDS_ROUTING_STATUS;
      writeLayerRecipientFields(formBody, layer, []);
      // No actors, but there can still be somewhere worth telling. A list that
      // could not be expanded is written to the notify column only, so the team
      // hears about the submission without anyone gaining the right to act.
      const deliverTo = parseValidEmailList(resolved.deliverTo);
      if (deliverTo.length > 0) {
        formBody[`L${layerNumber}_NotifyEmails`] = joinEmailList(deliverTo);
      }
      continue;
    }

    formBody[`L${layerNumber}_Status`] = shouldUseManualPaperForSender(layer, resolved.email)
      ? manualPaperStatusForLayer(layer)
      : LAYER_PENDING_STATUS;
    writeLayerRecipientFields(formBody, layer, resolved.emails);
  }

  if (parkedReasons.length > 0) {
    // Kept on the item so the admin who routes it can see why, without having
    // to re-derive it from a directory that may have changed since.
    formBody.RoutingNotes = parkedReasons.join("\n");
  }
  appendRoutingNote(formBody, await harvestDirectoryRow(token, formBody, layerConfig));
  formBody.FormStatus = FORM_SUBMITTED_STATUS;
  formBody.CurrentLayer = layers[0]?.layerNumber ?? 1;
  formBody.CurrentApprovalLayer = formBody.CurrentLayer;
}

async function sendManualPaperWorkflowEmail(
  token: string,
  params: {
    listTitle: string;
    responseItemId: string | number;
    submittedBy: string;
    recipient: string | string[];
    layer: ApiLayerConfigItem;
    totalLayers: number;
    referenceNo: string;
    applicantName: string;
    testRun?: TestRunRedirect;
  },
): Promise<void> {
  await scheduleOrDeliverWorkflowEmail(
    token,
    buildManualPaperWorkflowEmail({
      formTitle: params.listTitle,
      submittedBy: params.submittedBy,
      responseItemId: params.responseItemId,
      layer: params.layer.layerNumber,
      totalLayers: params.totalLayers,
      recipient: params.recipient,
      layerType: params.layer.type,
      layerTitle: params.layer.title,
      surveyElements: params.layer.surveyElements,
      referenceNo: params.referenceNo,
      applicantName: params.applicantName,
    }),
    {
      listTitle: params.listTitle,
      responseItemId: params.responseItemId,
      layer: params.layer.layerNumber,
      testRun: params.testRun,
    },
    params.layer.type === "evaluation" ? params.layer.emailSchedule : undefined,
    {
      layer: params.layer.layerNumber,
      layerType: params.layer.type,
      totalLayers: params.totalLayers,
      reviewLink: "",
      submittedBy: params.submittedBy,
    },
  );
}

interface ApiRequest {
  body: Record<string, unknown>;
  method: string;
  headers: Record<string, string | string[] | undefined>;
}

interface ApiResponse {
  status(code: number): ApiResponse;
  json(data: Record<string, unknown>): void;
  setHeader(name: string, value: string): void;
  end(): void;
}

/**
 * The verified address of a guest member submitting a public form, or "".
 *
 * Answers "" for every failure — no token, an expired one, a member who has
 * since been disabled — because a submission must never be refused over this.
 * The worst case is a row that records "GUEST", which is exactly what every
 * public submission recorded before guest members existed.
 */
async function resolveGuestSubmitter(
  headers: Record<string, string | string[] | undefined>,
  graphToken: string,
): Promise<string> {
  try {
    const bearer = bearerFromHeaders(headers);
    if (!looksLikeGuestToken(bearer)) return "";
    const claims = verifyGuestSession(bearer);
    if (!claims) return "";
    if (!(await isGuestSessionCurrent(graphToken, claims.email, claims.tokenVersion))) return "";
    return claims.email;
  } catch {
    return "";
  }
}

export default async function handler(req: ApiRequest, res: ApiResponse) {
  setCorsHeaders(res);

  if (req.method === "OPTIONS") return res.status(200).end();

  const auth = validateApiKey(req.headers as Record<string, string | string[] | undefined>);
  if (!auth.valid) return res.status(401).json({ error: auth.reason });
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

  if (req.method === "POST" && (req.body as Record<string, unknown>)?.action === "mint-test-ticket") {
    try {
      const appToken = await getGraphToken();
      const result = await handleMintTestTicket(req.body as Record<string, unknown>, {
        resolveOwner: resolveHrFormsOwner,
        resolveListTitleForSlug: async (slug) => {
          const form = await queryMasterFormBySlug(appToken, slug);
          const title = form?.fields?.Title;
          return typeof title === "string" && title.trim() ? title.trim() : null;
        },
        ensureColumn: (token, listTitle, column) => ensureTextFieldViaSPRest(token, listTitle, column, column),
        mayTestForm: async (token, listTitle) => !isSuperuserOnlyForm(listTitle) || isFormBuilderSuperuser(token),
      });
      return res.status(result.status).json(result.payload);
    } catch (error) {
      logError("api:submit-form", "Failed to mint a test ticket", error);
      return res.status(500).json({ error: "Could not start a test run." });
    }
  }

  // Flags a row the signed-in submission path already wrote directly to
  // SharePoint (it never goes through the guest flow below, which stamps
  // IsTest/TestEmail at create time). The ticket is re-verified here against
  // the server's own signing key — never trusted from the caller — so this
  // can only ever mark a row that a real mint-test-ticket call produced.
  if (req.method === "POST" && (req.body as Record<string, unknown>)?.action === "stamp-test-run") {
    try {
      const token = await getGraphToken();
      const result = await handleStampTestRun(token, req.body as Record<string, unknown>, {
        resolveListTitleForSlug: async (slug) => {
          const form = await queryMasterFormBySlug(token, slug);
          const title = form?.fields?.Title;
          return typeof title === "string" && title.trim() ? title.trim() : null;
        },
        readItem: queryListItemById,
        updateFields: updateListItemFields,
      });
      return res.status(result.status).json(result.payload);
    } catch (error) {
      logError("api:submit-form", "Failed to stamp test run", error);
      return res.status(500).json({ error: "Could not mark this submission as a test run." });
    }
  }

  // Resolves the response list a slug's form actually writes to — the same
  // lookup `handleStampTestRun` already uses. Shared by both actions below so
  // that neither one ever takes a list name straight from the caller: a token
  // scoped to one form must not be able to reach a different form's list by
  // simply naming it in the request body.
  const resolveListTitleForSlug = async (token: string, slug: string): Promise<string | null> => {
    const form = await queryMasterFormBySlug(token, slug);
    const title = form?.fields?.Title;
    return typeof title === "string" && title.trim() ? title.trim() : null;
  };

  // Destructive: an item id from the browser, gated on `isTestRow` inside
  // `handleDeleteTestRuns` so this can never delete a production submission,
  // and on a slug-resolved list so a caller cannot reach a different form's
  // list by naming it directly (the app-only Graph token below can reach
  // every list on the site).
  if (req.method === "POST" && (req.body as Record<string, unknown>)?.action === "delete-test-runs") {
    try {
      const token = await getGraphToken();
      const result = await handleDeleteTestRuns(req.body as Record<string, unknown>, {
        resolveOwner: resolveHrFormsOwner,
        resolveListTitleForSlug: (slug) => resolveListTitleForSlug(token, slug),
        // Pages through the full list rather than stopping at Graph's first
        // page — "Clear all test runs" must not silently leave rows behind
        // on a busy response list.
        listRows: (listTitle) => queryAllListItems(token, listTitle),
        deleteRow: (_delegatedToken, listTitleForDelete, id) => deleteListItem(token, listTitleForDelete, id),
      });
      return res.status(result.status).json(result.payload);
    } catch (error) {
      logError("api:submit-form", "Failed to delete test runs", error);
      return res.status(500).json({ error: "Could not delete these test runs." });
    }
  }

  // The browser records the one step it alone can perform — rendering the
  // submission PDF. Gated the same way as the neighbouring test-run actions:
  // an HR Forms Owner, a slug-resolved list (never the caller's own
  // `listTitle`), and only ever against a row already flagged IsTest.
  if (req.method === "POST" && (req.body as Record<string, unknown>)?.action === "record-test-run-step") {
    const body = req.body as Record<string, unknown>;
    const delegatedToken = String(body.delegatedToken ?? "").trim();
    if (!delegatedToken) return res.status(401).json({ error: "Sign in to record a test run step." });

    const owner = await resolveHrFormsOwner(delegatedToken);
    if (!owner) return res.status(403).json({ error: "Only an HR Forms Owner can record a test run step." });

    const slug = String(body.slug ?? "").trim();
    const itemId = String(body.itemId ?? "").trim();
    const step = validateTestRunStepInput(body.step);
    if (!slug || !itemId || !step) {
      return res.status(400).json({ error: "A response row and a valid step are required to record a test run step." });
    }

    try {
      const token = await getGraphToken();
      const targetListTitle = await resolveListTitleForSlug(token, slug);
      if (!targetListTitle) return res.status(400).json({ error: "This form could not be found." });

      const item = await queryListItemById(token, targetListTitle, itemId);
      if (!item || !isTestRow(item.fields)) {
        return res.status(400).json({ error: "That submission is not a test run." });
      }
      await recordTestRunStep(token, targetListTitle, itemId, step, {
        readItem: queryListItemById,
        updateFields: updateListItemFields,
      });
      return res.status(200).json({ ok: true });
    } catch (error) {
      logError("api:submit-form", "Failed to record test run step", error);
      return res.status(500).json({ error: "Could not record this test run step." });
    }
  }

  // Public submissions are filed under "GUEST". These two actions let an HR
  // Forms Owner tie them back to people in the Approval Directory: a one-off
  // re-scan of everything already submitted, and a correction on one row. Both
  // take the admin's SharePoint token (the app-only principal cannot add the
  // link columns to a form's list) and refuse any list that is not a
  // registered form.
  if (
    req.method === "POST"
    && ["relink-public-submissions", "set-submission-link"].includes(String((req.body as Record<string, unknown>)?.action))
  ) {
    const body = req.body as Record<string, unknown>;
    const delegatedToken = String(body.delegatedToken ?? "").trim();
    if (!delegatedToken) return res.status(401).json({ error: "Sign in to link public submissions." });
    const owner = await resolveHrFormsOwner(delegatedToken);
    if (!owner) return res.status(403).json({ error: "Only an HR Forms Owner can link public submissions." });

    try {
      const appToken = await getGraphToken();
      const targetList = String(body.listTitle ?? "").trim();
      if (targetList && !(await isRegisteredForm(appToken, targetList))) {
        return res.status(400).json({ error: "That is not a registered form." });
      }

      if (body.action === "relink-public-submissions") {
        const summary = await relinkPublicSubmissions({
          appToken,
          spToken: delegatedToken,
          onlyListTitle: targetList || undefined,
        });
        return res.status(200).json({ ok: true, ...summary });
      }

      const itemId = String(body.itemId ?? "").trim();
      if (!targetList || !/^\d+$/.test(itemId)) {
        return res.status(400).json({ error: "A form and a submission are required." });
      }
      const result = await setSubmissionLink({
        appToken,
        spToken: delegatedToken,
        listTitle: targetList,
        itemId,
        person: String(body.person ?? ""),
      });
      return res.status(result.ok ? 200 : 400).json(result);
    } catch (error) {
      logError("api:submit-form", "Failed to link public submissions", error);
      return res.status(500).json({ error: "Could not link public submissions." });
    }
  }

  const {
    listTitle,
    formVersion,
    publishKey,
    body: formBody,
    matrixData,
    pdpaConsent,
    pdpaNoticeVersion,
    pdpaConsentedAt,
    retentionUntil,
  } = req.body as {
    listTitle?: string;
    formVersion?: string;
    publishKey?: string;
    body?: Record<string, unknown>;
    matrixData?: Record<string, { rows: Record<string, unknown>[]; columns: ApiMatrixColumn[] }>;
    pdpaConsent?: boolean;
    pdpaNoticeVersion?: string;
    pdpaConsentedAt?: string;
    retentionUntil?: string;
  };
  const instanceToken =
    typeof (req.body as Record<string, unknown>)?.instanceToken === "string"
      ? ((req.body as Record<string, unknown>).instanceToken as string)
      : "";

  if (!listTitle || typeof listTitle !== "string") {
    return res.status(400).json({ error: "Missing or invalid listTitle" });
  }
  if (!formBody || typeof formBody !== "object") {
    return res.status(400).json({ error: "Missing or invalid body" });
  }
  if (pdpaConsent !== true) {
    return res.status(400).json({ error: "PDPA consent is required before submitting this form." });
  }

  let tokenForCleanup = "";
  let uploadedFilesForCleanup: ApiUploadedFile[] = [];
  let cleanupHandled = false;

  try {
    const token = await getGraphToken();
    tokenForCleanup = token;

    const formConfig = (await queryMasterFormByTitle(token, listTitle))?.fields;

    if (!formConfig) {
      return res.status(404).json({ error: "Form not found" });
    }
    if (formConfig.IsPublic === false) {
      return res.status(403).json({ error: "Form is not public" });
    }

    const testTicket = verifyTestTicket((req.body as Record<string, unknown>)?.testTicket, valueToText(formConfig.Slug));

    // A test-only form takes submissions from a Form Builder Superuser, or
    // from a test run a superuser started — never from anybody else holding
    // the link. Checked before anything is uploaded or written.
    if (isSuperuserOnlyForm(formConfig.Title) && !testTicket) {
      const delegatedToken = String((req.body as Record<string, unknown>)?.delegatedToken ?? "").trim();
      if (!delegatedToken || !(await isFormBuilderSuperuser(delegatedToken))) {
        return res.status(404).json({ error: "Form not found" });
      }
    }

    const testRedirect: TestRunRedirect | undefined = testTicket ? { testEmail: testTicket.testEmail } : undefined;
    const trailDeps = { readItem: queryListItemById, updateFields: updateListItemFields };

    const targetVersion = typeof formVersion === "string" && formVersion.trim()
      ? formVersion.trim()
      : valueToText(formConfig.CurrentVersion) || "1.0";
    const targetPublishKey = typeof publishKey === "string" && publishKey.trim()
      ? publishKey.trim()
      : valueToText(formConfig.CurrentPublishKey) || "production";
    formConfig.CurrentVersion = targetVersion;
    formConfig.CurrentPublishKey = targetPublishKey;

    const publishedSnapshot = await getPublishedFormSnapshot(token, formConfig, targetPublishKey);
    if (!publishedSnapshot) {
      logError("api:submit-form", "Published form schema unavailable", undefined, { listTitle });
      return res.status(500).json({ error: "Internal server error. Please try again." });
    }
    if (publishedSnapshot.publishStatus === "off") {
      return res.status(403).json({ error: "This published form profile is turned off." });
    }
    if (isExpiredProfile(publishedSnapshot.publishExpiresAt || "")) {
      return res.status(403).json({ error: "This published form profile has expired." });
    }
    if (publishedSnapshot.layerConfig) {
      formConfig.LayerConfig = JSON.stringify(publishedSnapshot.layerConfig);
    }
    const surveyJson = publishedSnapshot.surveyJson;

    /*
      The instance gate.

      Everything here is settled against the record, never the request body.
      A body that names an instance is a claim; this is where it is checked,
      and it runs BEFORE any file is uploaded so a refusal cannot orphan one.
    */
    let instanceFields: Record<string, unknown> = {};
    let effectiveBody = formBody;
    if (instanceToken) {
      const instance = await loadInstanceByToken(token, instanceToken);
      if (!instance) {
        return res.status(404).json({ error: "This link is not valid." });
      }
      /*
        A token issued for one form must not be usable on another. Without
        this, anyone holding any instance link could name a different list in
        the body and submit through a window that was never opened for it.
      */
      if (instance.formTitle !== listTitle) {
        return res.status(403).json({ error: "This link is not for this form." });
      }
      if (!canAcceptSubmission(instance)) {
        const state = instanceState(instance);
        return res.status(403).json({
          error:
            state === "expired"
              ? "This form closed on its closing date and is no longer accepting responses."
              : "This form has been closed and is no longer accepting responses.",
          instanceState: state,
        });
      }
      /*
        Sign-in, on the path where it can be checked. M365 staff never reach
        this endpoint — they write to SharePoint directly — so an unidentified
        caller here is genuinely anonymous.
      */
      if (instance.requireSignIn && !(await resolveGuestSubmitter(req.headers, token))) {
        return res.status(401).json({ error: "Please sign in to fill in this form." });
      }

      const locked = applyLockedValues(formBody, instance);
      effectiveBody = locked.data;
      instanceFields = { [INSTANCE_ID_FIELD]: instance.id };
      if (locked.overridden.length > 0) {
        // Worth a line in the log: it is either a stale tab or someone editing
        // a read-only field, and the two look identical from here.
        logWarn("api:submit-form", "Locked instance answers were overwritten from the record", {
          listTitle,
          fields: locked.overridden.join(","),
        });
      }
    }

    const schema = collectSubmissionSchema(surveyJson);
    const submission = await buildSubmissionFields(token, listTitle, effectiveBody, formConfig, schema);
    uploadedFilesForCleanup = submission.uploadedFiles;
    const submissionBody = submission.fields;

    const consentedAt =
      typeof pdpaConsentedAt === "string" && !Number.isNaN(Date.parse(pdpaConsentedAt))
        ? pdpaConsentedAt
        : new Date().toISOString();
    const retentionDate =
      typeof retentionUntil === "string" && !Number.isNaN(Date.parse(retentionUntil))
        ? retentionUntil
        : getRetentionUntil(new Date(consentedAt));

    submissionBody.PDPAConsent = "Accepted";
    submissionBody.PDPANoticeVersion = pdpaNoticeVersion || PDPA_NOTICE_VERSION;
    submissionBody.PDPAConsentAt = consentedAt;
    submissionBody.RetentionUntil = retentionDate;

    // IsTest/TestEmail land on the row as it is created rather than in a later
    // patch that could fail after the mail has already gone out.
    if (testTicket) Object.assign(submissionBody, testRunFieldsFor(testTicket));

    const parsedLayerConfig = parseLayerConfig(formConfig.LayerConfig);
    await applyLayerConfigWorkflow(token, submissionBody, parsedLayerConfig, testTicket ?? undefined);

    /*
      Stamp a signed-in guest member's own address over the literal "GUEST".

      This is what makes their "what you have sent" page possible: without it a
      public submission records a word rather than a person, and there is no way
      back from it. Historical rows recorded before guest members existed stay
      unattributable — nothing was lost, it simply was never recorded.

      **Deliberately after `applyLayerConfigWorkflow`, never before.** That
      function resolves approval routing from `SubmittedBy`, and treats "GUEST"
      as unusable — parking a layer rather than guessing at an approver. Setting
      a real address first would quietly switch that on for external people:
      chain layers would start resolving against a directory that has never
      heard of them, and a form assigned to "the submitter" would email a
      contractor as though they were staff. Routing keeps the behaviour it has
      today; only the stored row learns who sent it.

      The address comes from the session token, never from the request body.
      This endpoint is public — a body field naming the submitter would let
      anybody file a submission under somebody else's name.
    */
    const guestSubmitter = await resolveGuestSubmitter(req.headers, token);
    if (guestSubmitter) submissionBody.SubmittedBy = guestSubmitter;

    const resolveColumnKey = await getColumnKeyResolver(token, listTitle);

    /*
      Which instance this response came through, stamped at create time for the
      same reason IsTest is: a later patch could fail after the row exists,
      leaving a response that belongs to an instance with no way to tell.

      Guarded like ReferenceNo, because an unrecognised column fails the whole
      create. The column is provisioned when the instance is made, so a missing
      one means it was removed afterwards — the submission is still worth more
      than the stamp, so it goes through and the loss is logged.
    */
    if (Object.keys(instanceFields).length > 0) {
      if (resolveColumnKey(INSTANCE_ID_FIELD)) Object.assign(submissionBody, instanceFields);
      else
        logWarn("api:submit-form", "Instance submission has nowhere to record its instance", {
          listTitle,
        });
    }

    // Claimed after the column check rather than before it: a list provisioned
    // before reference numbers existed has nowhere to put one, and burning a
    // number on a submission that cannot store it would leave a permanent gap
    // for no benefit. Republishing the form adds the column.
    let referenceNo = "";
    const referenceConfig = parseReferenceNumberConfig(formConfig.ReferenceConfig);
    if (referenceConfig.enabled) {
      if (resolveColumnKey(REFERENCE_NO_FIELD)) {
        referenceNo = await allocateReferenceNumber({
          formTitle: listTitle,
          config: referenceConfig,
          isTest: Boolean(testTicket),
        });
        submissionBody[REFERENCE_NO_FIELD] = referenceNo;
      } else {
        logWarn("api:submit-form", "Reference numbers are on but the response list has no ReferenceNo column", {
          listTitle,
        });
      }
    }

    // The first reviewer's link opens this submission and no other, so the value
    // that binds it is written as part of the record itself rather than patched
    // in afterwards. A response list provisioned before this existed has nowhere
    // to put it — republishing the form adds the column — and the link then goes
    // out unbound rather than carrying a `k` the record could not store, which
    // would refuse the very reviewer it was sent to.
    const firstWorkflowLayer = parsedLayerConfig?.layers?.[0];
    let firstLayerLinkToken = "";
    if (
      firstWorkflowLayer
      && String(firstWorkflowLayer.authMode || "") === "public"
      && String(firstWorkflowLayer.publicToken || "").trim()
      && resolveColumnKey(linkTokenField(Number(firstWorkflowLayer.layerNumber)))
    ) {
      firstLayerLinkToken = mintLinkToken();
      submissionBody[linkTokenField(Number(firstWorkflowLayer.layerNumber))] = firstLayerLinkToken;
    }

    // Image column fields (urlFieldPatches) are excluded from the Graph create
    // payload — they have never been writable via Graph PATCH on Image columns.
    const createBody = omitUrlPatchFields(submissionBody, submission.urlFieldPatches);
    const droppedFieldNames: string[] = [];
    const writableBody = mapToExistingColumns(createBody, resolveColumnKey, listTitle, droppedFieldNames);

    const result = await createResponseItem(token, listTitle, writableBody);
    const parentId = result.id;

    if (testTicket) {
      // These are all already known by the time the row exists, so they are
      // folded into one read/write instead of one round trip per step — a
      // rehearsal that fanned this out one-at-a-time could plausibly add
      // enough extra Graph calls to trip the serverless function timeout.
      const postCreateSteps: Omit<TestRunStep, "at">[] = [
        {
          step: "ticket",
          label: "Test ticket validated",
          status: "pass",
          detail: `Issued by ${testTicket.issuedBy}`,
          order: 1,
        },
        {
          step: "answers",
          label: "Answers accepted",
          status: "pass",
          order: 2,
        },
        referenceConfig.enabled
          ? {
              step: "reference",
              label: "Reference number allocated",
              status: "pass",
              detail: referenceNo || undefined,
              order: 3,
            }
          : {
              step: "reference",
              label: "Reference number allocated",
              status: "skip",
              detail: "This form does not use reference numbers",
              order: 3,
            },
        {
          step: "row",
          label: "Response row created",
          status: "pass",
          detail: `Item ${parentId}`,
          order: 4,
        },
        {
          step: "fields",
          label: "All answers stored",
          status: droppedFieldNames.length > 0 ? "warn" : "pass",
          detail: droppedFieldNames.length > 0 ? droppedFieldNames.join(", ") : undefined,
          order: 5,
        },
      ];
      if (parsedLayerConfig?.layers) {
        for (const layer of parsedLayerConfig.layers) {
          const n = layer.layerNumber;
          const addresses = parseValidEmailList(
            submissionBody[`L${n}_NotifyEmails`] || submissionBody[`L${n}_Email`],
          );
          postCreateSteps.push({
            step: `layer-${n}-routing`,
            label: `Layer ${n} routed`,
            status: "pass",
            detail: addresses.length > 0 ? addresses.join(", ") : undefined,
            order: 10 * n,
          });
        }
      }
      await recordTestRunSteps(token, listTitle, String(parentId), postCreateSteps, trailDeps);
    }

    let childItemIds: Record<string, number[]> = {};
    const childItemRefs: ApiCreatedListItemRef[] = [];
    try {
      // ── Write Image/Hyperlink columns via SharePoint REST AFTER item creation ──
      try {
        await applyUrlFieldPatches(listTitle, parentId, submission.urlFieldPatches, resolveColumnKey);
        if (testTicket) {
          await recordTestRunStep(token, listTitle, String(parentId), {
            step: "attachments",
            label: "Attachments and signature stored",
            status: submission.urlFieldPatches.length === 0 ? "skip" : "pass",
            order: 6,
          }, trailDeps);
        }
      } catch (attachError) {
        if (testTicket) {
          await recordTestRunStep(token, listTitle, String(parentId), {
            step: "attachments",
            label: "Attachments and signature stored",
            status: "fail",
            detail: errorMessage(attachError),
            order: 6,
          }, trailDeps);
        }
        throw attachError;
      }

      if (testTicket && (!matrixData || Object.keys(matrixData).length === 0)) {
        await recordTestRunStep(token, listTitle, String(parentId), {
          step: "matrix",
          label: "Matrix rows written",
          status: "skip",
          order: 7,
        }, trailDeps);
      }

      if (matrixData && parentId) {
       try {
        const matrixSpecs = new Map(schema.matrices.map((matrix) => [matrix.name, matrix]));
        for (const [fieldName, data] of Object.entries(matrixData)) {
          const matrixSpec = matrixSpecs.get(fieldName);
          if (!matrixSpec) {
            logWarn("api:submit-form", "Matrix data missing from published schema", { listTitle, fieldName });
            throw new PublicSubmissionError(
              `The public form matrix field "${fieldName}" is not provisioned. Please republish the form before trying again.`,
              409,
            );
          }
          const childListDisplayName = `${listTitle} Matrix ${fieldName.replace(/[^a-zA-Z0-9_ -]/g, "").trim()}`;
          const rows = data.rows;
          const columns = matrixSpec.columns;
          if (!Array.isArray(rows) || rows.length === 0) continue;

          let canWriteParentSnapshot = true;
          try {
            await ensureListColumns(token, childListDisplayName, [
              { name: "ParentFormTitle", displayName: "ParentFormTitle", type: "text" },
              { name: "ParentFormVersion", displayName: "ParentFormVersion", type: "text" },
              { name: "ParentSubmittedAt", displayName: "ParentSubmittedAt", type: "dateTime" },
              { name: "ParentSubmittedBy", displayName: "ParentSubmittedBy", type: "text" },
            ]);
          } catch (e) {
            canWriteParentSnapshot = false;
            logWarn("api:submit-form", "Matrix child parent snapshot columns unavailable", {
              listTitle: childListDisplayName,
              errorMessage: e instanceof Error ? e.message : String(e),
            });
          }

          const childIds: number[] = [];
          for (let i = 0; i < rows.length; i++) {
            const row = rows[i];
            const fields: Record<string, unknown> = {
              ParentResponseId: Number(parentId),
              RowIndex: i,
            };
            if (canWriteParentSnapshot) {
              fields.ParentFormTitle = listTitle;
              fields.ParentFormVersion = valueToText(submissionBody.FormVersion);
              fields.ParentSubmittedAt = valueToText(submissionBody.SubmittedAt);
              fields.ParentSubmittedBy = valueToText(submissionBody.SubmittedBy);
            }
            for (const col of columns) {
              if (col.name && row[col.name] !== undefined) {
                const value = coerceMatrixCellValue(row[col.name], col);
                if (value !== undefined) fields[col.name] = value;
              }
            }
            // A cell SharePoint refuses (a date or number it cannot read) must not fail the
            // submission: retry without the typed cells, then with only the row's place.
            // The response item's `<question>_Json` keeps the full row, and the views fill from it.
            const typedNames = new Set(columns.filter((col) => col.name && !["", "text", "comment"].includes(String(col.cellType ?? ""))).map((col) => col.name));
            const attempts = [
              fields,
              Object.fromEntries(Object.entries(fields).filter(([key]) => !typedNames.has(key))),
              { ParentResponseId: fields.ParentResponseId, RowIndex: fields.RowIndex },
            ];
            let saved = false;
            let lastError: unknown;
            for (const [attempt, attemptFields] of attempts.entries()) {
              try {
                const item = await createListItem(token, childListDisplayName, attemptFields);
                if (item.id) {
                  childIds.push(Number(item.id));
                  childItemRefs.push({ listTitle: childListDisplayName, itemId: item.id });
                }
                if (attempt > 0) logWarn("api:submit-form", "Matrix child item saved without some cells", { fieldName, rowIndex: i, attempt });
                saved = true;
                break;
              } catch (e) {
                lastError = e;
              }
            }
            if (!saved) {
              logWarn("api:submit-form", "Matrix child item write failed", {
                fieldName,
                rowIndex: i,
                errorMessage: lastError instanceof Error ? lastError.message : String(lastError),
              });
              throw new PublicSubmissionError(`Could not save matrix field "${fieldName}". Please try again.`, 500);
            }
          }
          if (childIds.length > 0) {
            childItemIds[fieldName] = childIds;
          }
        }

        if (Object.keys(childItemIds).length > 0) {
          const updateFields: Record<string, string> = {};
          for (const [fieldName, ids] of Object.entries(childItemIds)) {
            updateFields[`${fieldName}_RowIds`] = JSON.stringify(ids);
          }
          try {
            await updateListItemFields(token, listTitle, parentId, updateFields);
          } catch (e) {
            logWarn("api:submit-form", "Failed to update parent with matrix row ids", {
              parentId,
              errorMessage: e instanceof Error ? e.message : String(e),
            });
            throw new PublicSubmissionError("Could not save matrix row references. Please try again.", 500);
          }
        }

        if (testTicket) {
          await recordTestRunStep(token, listTitle, String(parentId), {
            step: "matrix",
            label: "Matrix rows written",
            status: "pass",
            order: 7,
          }, trailDeps);
        }
       } catch (matrixError) {
        if (testTicket) {
          await recordTestRunStep(token, listTitle, String(parentId), {
            step: "matrix",
            label: "Matrix rows written",
            status: "fail",
            detail: errorMessage(matrixError),
            order: 7,
          }, trailDeps);
        }
        throw matrixError;
       }
      }
    } catch (postCreateError) {
      cleanupHandled = true;
      await cleanupPartialSubmission(token, listTitle, parentId, submission.uploadedFiles, childItemRefs);
      throw postCreateError;
    }

    const firstLayer = parsedLayerConfig?.layers?.[0];
    if (firstLayer) {
      // The notification may fan out to several evaluators and/or a shared
      // mailbox; L{n}_Email is only the primary actor.
      const savedRecipients = parseValidEmailList(
        submissionBody[`L${firstLayer.layerNumber}_NotifyEmails`]
        || submissionBody[`L${firstLayer.layerNumber}_Email`],
      );
      const appBaseUrl = getApplicationBaseUrl();
      const formSlug = valueToText(formConfig.Slug);
      const submittedBy = valueToText(submissionBody.SubmittedBy) || "Public respondent";
      const totalLayers = parsedLayerConfig?.layers?.length ?? 1;
      const reviewLink = buildWorkflowReviewLink({
        baseUrl: appBaseUrl,
        layerType: firstLayer.type,
        authMode: firstLayer.authMode,
        publicToken: firstLayer.publicToken,
        formSlug,
        responseItemId: parentId,
        layerNumber: firstLayer.layerNumber,
        linkToken: firstLayerLinkToken,
      });
      const firstEmailSchedule = firstLayer.type === "evaluation" ? firstLayer.emailSchedule : undefined;
      // Before step 1 is asked, a checked form's step is compared with routing
      // (preSendGate.ts). The submission is saved whatever it says; at worst
      // the request email waits.
      const gate = await gateFirstRequestEmail(token, {
        params: { formTitle: listTitle, itemId: String(parentId), layer: firstLayer.layerNumber, trigger: "submission" },
        cache: createPreSendCheckCache(token),
        rowFields: submissionBody,
        recipients: savedRecipients,
        primary: submissionBody[`L${firstLayer.layerNumber}_Email`],
        deferred: !!firstEmailSchedule && firstEmailSchedule.mode !== "immediate",
        retry: {
          context: { listTitle, responseItemId: parentId, layer: firstLayer.layerNumber, testRun: testRedirect },
          details: { layerType: firstLayer.type, totalLayers, reviewLink, submittedBy },
        },
        logScope: "api:submit-form",
      }).catch((): FirstRequestEmailGate => ({ send: false }));
      const recipients = gate.send ? gate.recipients : [];
      const stepFields = gate.send ? gate.fields : submissionBody;
      const recipient = recipients.length === 1 ? recipients[0] : recipients;
      if (recipients.length > 0) {
        try {
          // Whose request this is, per the form's own name field — the subject
          // line names the applicant, not the mailbox that pressed submit.
          const applicantName = resolveApplicantName(submissionBody);
          if (isNeedsRoutingLayerStatus(stepFields[`L${firstLayer.layerNumber}_Status`])) {
            // Parked: there is nobody to action it, so the notice says so
            // rather than handing out a link the access check would refuse.
            await scheduleOrDeliverWorkflowEmail(
              token,
              buildLayerNeedsRoutingEmail({
                formTitle: listTitle,
                submittedBy,
                responseItemId: parentId,
                layer: firstLayer.layerNumber,
                totalLayers,
                recipient,
                layerType: firstLayer.type,
                reason: routingReasonForLayer(submissionBody, firstLayer.layerNumber),
                referenceNo,
                applicantName,
              }),
              { listTitle, responseItemId: parentId, layer: firstLayer.layerNumber, testRun: testRedirect },
              undefined,
              {
                layer: firstLayer.layerNumber,
                layerType: firstLayer.type,
                totalLayers,
                reviewLink: "",
                submittedBy,
              },
            );
          } else if (isManualPaperLayerStatus(stepFields[`L${firstLayer.layerNumber}_Status`])) {
            await sendManualPaperWorkflowEmail(token, {
              listTitle,
              responseItemId: parentId,
              submittedBy,
              recipient,
              layer: firstLayer,
              totalLayers,
              referenceNo,
              applicantName,
              testRun: testRedirect,
            });
          } else {
            // Says who on the email is standing in for the step's own person.
            const standInNote = await standInEmailNote(
              withTestRunStandInFor(createApprovalDirectoryReader(token), submissionBody),
              gate.send ? gate.primary : undefined,
              recipients,
              firstLayer.type,
            ).catch(() => undefined);
            await scheduleOrDeliverWorkflowEmail(
              token,
              buildWorkflowActionEmail({
                formTitle: listTitle,
                submittedBy,
                responseItemId: parentId,
                layer: firstLayer.layerNumber,
                totalLayers,
                recipient,
                layerType: firstLayer.type,
                reviewLink,
                referenceNo,
                applicantName,
                standInNote,
                trainingTitle: resolveTrainingTitle(submissionBody),
                submitterName: await lookupSubmitterName(createApprovalDirectoryReader(token), submittedBy),
              }),
              {
                listTitle,
                responseItemId: parentId,
                layer: firstLayer.layerNumber,
                testRun: testRedirect,
              },
              firstEmailSchedule,
              {
                layer: firstLayer.layerNumber,
                layerType: firstLayer.type,
                totalLayers,
                reviewLink,
                submittedBy,
              },
              // Only a real action email may wait for a summary; a parked or paper
              // notice says something different and goes out as it is.
              { mayHoldForSummary: true },
            );
          }
          if (testTicket) {
            await recordTestRunStep(token, listTitle, String(parentId), {
              step: `layer-${firstLayer.layerNumber}-email`,
              label: `Layer ${firstLayer.layerNumber} email sent`,
              status: "pass",
              detail: `to ${testTicket.testEmail}`,
              order: 10 * firstLayer.layerNumber + 1,
            }, trailDeps);
          }
        } catch (emailError) {
          logWarn("api:submit-form", "Initial workflow email delivery failed", {
            listTitle,
            itemId: parentId,
            layer: firstLayer.layerNumber,
            errorMessage: emailError instanceof Error ? emailError.message : String(emailError),
          });
          if (testTicket) {
            await recordTestRunStep(token, listTitle, String(parentId), {
              step: `layer-${firstLayer.layerNumber}-email`,
              label: `Layer ${firstLayer.layerNumber} email sent`,
              status: "fail",
              detail: errorMessage(emailError),
              order: 10 * firstLayer.layerNumber + 1,
            }, trailDeps);
          }
        }
      }
    }

    // Tie a public submission to the person it came from, now that it is
    // safely stored. After the fact and best-effort: routing, mail and access
    // have already been decided from "GUEST" and are untouched. Skipped on a
    // list without the link columns (a form not republished since they were
    // added) rather than reading the directory for nothing.
    if (
      !testTicket
      && isPublicSubmitter(submissionBody.SubmittedBy)
      && resolveColumnKey(LINK_COLUMNS.email)
    ) {
      await linkNewPublicSubmission({
        token,
        listTitle,
        itemId: parentId,
        data: submissionBody,
        layerConfig: parsedLayerConfig,
      });
    }

    return res.status(200).json({ success: true, id: parentId, childItemIds, referenceNo });
  } catch (err) {
    if (!cleanupHandled && tokenForCleanup && uploadedFilesForCleanup.length > 0) {
      await cleanupUploadedFiles(tokenForCleanup, uploadedFilesForCleanup);
    }
    if (err instanceof PublicSubmissionError) {
      logWarn("api:submit-form", err.message, { listTitle });
      return res.status(err.statusCode).json({ error: err.message });
    }
    logError("api:submit-form", "Failed to submit public form", err);
    return res.status(500).json({ error: "Internal server error. Please try again." });
  }
}

export const __test__ = {
  applyLayerConfigWorkflow,
  applyUrlFieldPatches,
  buildSubmissionFields,
  collectSubmissionSchema,
  createResponseItem,
  graphUrlFieldValue,
  omitUrlPatchFields,
  resolveExistingUploadLibrary,
};
