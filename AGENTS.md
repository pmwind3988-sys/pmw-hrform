# AGENTS.md — pmw-hrform

## Structure
- **Single app at root**. All commands run from root.
- Entry: `src/main.tsx` → `msalInstance.initialize()` → `BrowserRouter` → `AuthProvider` → `App.tsx`
- Theme: `src/theme/index.ts` (MUI custom, `#0078D4` primary / `#6264A7` secondary). MUI v9 — **`Grid`** (not Grid2), **`slotProps`** replaces `PaperProps`.
- **Sub-instructions** (keep updated if paths change):
  `src/utils/AGENTS.md`, `src/components/builder/AGENTS.md`, `src/pages/AGENTS.md`,
  `api/AGENTS.md`, `src/components/auth/AGENTS.md`, `src/components/dashboard/AGENTS.md`,
  `src/native/AGENTS.md`, `src/components/reviewer/AGENTS.md`
- **Only context**: `src/contexts/DashboardContext.tsx` — provided by `App.tsx` around every shelled route, consumed by `DashboardPage`, `FormsPage`, `MySubmissionsPage`, `ProfilePage` and `AppearancePage`; everything else uses local `useState`.

## Commands
```bash
npm run dev        # Vite dev server (port 3000) — frontend only; /api/* will 404
npm run dev:api    # vercel dev — runs BOTH Vite frontend + API routes locally
npm run build      # tsc -b && vite build — FAILS on any new TS error
npm run lint       # ESLint flat config (many pre-existing warnings)
npx vitest run     # ~77 unit tests in src/utils/__tests__/FormBuilderEngine.test.ts, ~300ms
```
- `npm run build` is the **only** reliable check before commit. `lsp_diagnostics` catches TS errors too.
- `build_errors.txt` / `build_status.txt` are stale artifacts gitignored after `git rm --cached` — ignore them.
- `vitest.config.ts` at root — includes `src/**/*.test.ts`. No setup files, no MSW.

## Stack
- **React 19** + **TypeScript ~6.0.2** (`verbatimModuleSyntax`, `erasableSyntaxOnly: true` — no runtime `enum`/`namespace`, `noUnusedLocals`, `noUnusedParameters`)
- **Vite 8** with `@vitejs/plugin-react` (Oxc-based, React Compiler NOT enabled). `define: { global: 'globalThis' }`.
- `buffer` polyfill: `globalThis.Buffer = Buffer` in `main.tsx` (needed by some SP responses)
- **MUI v9**, `@azure/msal-react`/`@azure/msal-browser`, **react-router-dom v7**
- **SurveyJS v2.5** (`survey-core`, `survey-react-ui`) — Custom form builder (NOT SurveyJS Creator). CSS imported in `main.tsx`.
- **Native form engine** (`src/native/`, no dependencies) — a second renderer for the *same* published SurveyJSON, evaluated at `/native/:formId`. Parallel to SurveyJS, not a replacement: `/form/:formId` is unchanged and is still the only route that submits. See `src/native/AGENTS.md`.
- `@react-pdf/renderer` — generates PDF on client side. `src/utils/generateFormPdf.ts` handles PDF creation flow.
- `react-dnd` v16 (HTML5 backend) — drag-drop canvas in form builder.
- **API**: Vercel serverless functions in `api/` — **not Express**. Graph API client (`api/_utils/graphClient.ts`) for all list operations. No SP REST SDK — raw `fetch` to `graph.microsoft.com`.
- **API auth**: Frontend-facing API routes require `X-Api-Key` matching `API_SECRET_KEY`. The scheduled `workflow-email-cron` route accepts Vercel's `Authorization: Bearer CRON_SECRET` header or the normal API key for manual verification.
- **Security**: CORS restricted, CSP set, API auth enforced, error messages sanitized server-side, `encodeURIComponent` on all Graph API path params.
- Other notable deps: `dompurify` (HTML sanitization), `qrcode`, `libphonenumber-js`.

## CI
- `.github/workflows/ci.yml`: `npm ci` → `npm run build` → **`npx vitest run`** (build AND tests both gate the pipeline).
- Runs on `pull_request` + `push` to `main`/`master` (ubuntu-latest, Node 20).

## Gotchas

### Formula / Calculated Fields
- Formulas convert to `type: "text", readOnly: true` with a custom `_expression` property in SurveyJSON (SurveyJS native `expression` conflicts with manual evaluation).
- **CSP blocks `new Function()`**: The published form runs under SharePoint's CSP which blocks `unsafe-eval`. Use `safeEvalArithmetic()` (recursive descent parser in `FormBuilderEngine.ts`) instead of `new Function()` or `eval()`. If a formula shows 0 and the console shows an `EvalError`, this is the cause.
- **Expression blank on load**: `buildQuestionTree` reads `_expression` (new format) first, falls back to `expression` (old/native format). If both are missing, expression shows `""` in the builder.

### DynamicMatrix — Separate SharePoint List
- `dynamicmatrix` fields provision **child lists** named `{FormTitle} Matrix {FieldName}` (NOT just `_Html`/`_Json` columns on the main list).
- Child list columns: `ParentResponseId` (Number), `RowIndex` (Number), plus per-matrix-column fields mapped by cellType.
- `_Html`/`_Json` columns still created for backward compatibility but child list is primary storage.
- **`_Json` is the complete copy; the child list may be short.** A child row SharePoint refuses is retried without its typed cells (date/number/choice), then with only `ParentResponseId`/`RowIndex` — on both submit paths (`writeMatrixChildItems`, `api/submit-form.ts`) — and never stops the rows after it. Readers (`fillMissingMatrixCells`, `formSubmissionLayout` `matrixRows`) fill blanks and missing rows from `_Json` by `RowIndex`, and read `_Json` alone when there are no child rows. The Training Needs Analysis date box blocks Submit on a half-typed date (`focusPartialNeedsDate`), because a browser reports one as empty.

### SurveyJS Custom Widget Registration Pattern
```
Serializer.addClass("widgetname", [...props], () => new QuestionModel(""), "questionparent")
  → ElementFactory.Instance.registerElement("widgetname", ...)
  → ReactQuestionFactory.Instance.registerQuestion("widgetname", ...)
```
Used by: `SignaturePad` (`src/utils/SignaturePad.tsx`) and `DynamicMatrix` (`src/utils/DynamicMatrix.tsx`).

### Department Approver Lookup
- Use the SharePoint list name `Department Approver Directory` for department-to-approver mappings.
- Recommended columns: `Department` (single line text, exact form value), `ApproverEmail` (single line text), `ApproverName` (single line text), `ApproverRole` (choice/text; default layer role value is `HOD`).
- Approval layer assignee type `department-approver` reads the submitted department field, filters the directory by exact `Department` and `ApproverRole`, then writes the resolved email into `L{n}_Email`.
- This design avoids Microsoft Graph tenant user search and does not require `User.Read.All`.

### Layer Assignees — Several People, Distribution Lists, Shared Mailboxes
A layer's `assignee` can now resolve to more than one person, and the mail can go somewhere other than the assignee:

| `assignee.type` | `value` | Resolves to |
|---|---|---|
| `user` | one email | that person |
| `users` | comma/semicolon/newline separated emails | all of them |
| `distribution-list` | a DL / mail-enabled group address | its members, expanded via Graph |
| `field-reference` | a form field name | the submitted email |
| `department-approver` | a department field name | the directory lookup |

- **Any one of them completes the layer.** The first approval/evaluation wins; the other links go stale via the existing `CurrentLayer` / terminal-status checks. There is no per-person quorum.
- **Response columns** (all additive — `L{n}_Email` keeps its old meaning and every legacy reader still works):
  - `L{n}_Email` (text) — the **primary** actor. Unchanged.
  - `L{n}_Emails` (note) — every address allowed to act, `"; "` joined. Note, not text, because an expanded DL overruns 255 chars.
  - `L{n}_NotifyEmails` (note) — where the notification was actually delivered.
  - `L{n}_ActedBy` (text) — which of the allowed addresses decided, rejections included. The PDF prefers this over `L{n}_Email`.
  - `L{n}_ActedByName` / `L{n}_ActedByPosition` (text) — the name and post the decision is signed with, read from the signer's `Approval Directory` row by `api/evaluate.ts` **at the moment of signing**, so a later promotion does not rewrite the record. Printed as the "Approved By / Evaluated By / Rejected By" sign-off on the reviewer page, its Previous Layers list and the PDF (`src/utils/signOff.ts` holds the wording). Patched separately and allowed to fail: a form published before these columns prints the layer title as the position until it is republished.
- **Access checks read `L{n}_Emails`**, falling back to `L{n}_Email` for submissions predating these columns — see `isLayerActor()` in `src/utils/layerRecipients.ts` (mirrored at `api/_utils/layerRecipients.ts`; keep the two in sync).
- **Resolution itself lives in one place**: `src/utils/resolveAssignee.ts`, mirrored verbatim at `api/_utils/resolveAssignee.ts` (a test asserts the two stay identical apart from the header). It is pure — the directory lookup and distribution-list expansion arrive as `ports`, because the browser goes over SP REST and `/api/expand-group` while the serverless routes use Graph. It **returns** failures as `error` rather than throwing, so the two submit paths can abort while the dashboard just displays them. Previously this logic existed three times over and had drifted; do not add a fourth copy.
- **Notification split**: `BaseLayer.notifyEmails` lists mailboxes that receive the layer email but **can never act**. `notifyRecipientMode: "notify-only"` sends to those mailboxes *instead of* the assignee — the shared-mailbox case, where the approval still belongs to and is recorded against the evaluator.
- **DL expansion needs `Group.Read.All` as a *Microsoft Graph* Application permission** (admin consent) on `SYSTEM_CLIENT_ID` — not SharePoint. It runs on the `getGraphToken()` token; the SharePoint token is a separate acquisition and granting it there does nothing. Without it Graph returns 403 and submission fails with a configuration error rather than silently assigning nobody. Members come from `/groups/{id}/transitiveMembers`, so nested groups flatten; disabled accounts are skipped.
- The browser cannot expand a DL (delegated token lacks the permission), so `DynamicFormPage` and `ApprovalDashboard` call `POST /api/expand-group` with a **form slug + layer number**, never an address — the server reads the address off that layer's published config. Keeps the route from being a general membership lookup for anyone holding `VITE_API_SECRET_KEY`.
- **Reassigning a layer replaces the whole actor set**, not just the primary — otherwise former co-assignees keep access.
- **Forms published before this change** have none of the three new columns. Both submit paths drop them silently (`OPTIONAL_LAYER_COLUMN_RE` in `api/submit-form.ts` and `src/pages/DynamicFormPage.tsx`) instead of failing the submission — the notification still fans out because it is computed in memory, but the access check falls back to `L{n}_Email` until the form is republished.

### Acting on someone's behalf (PA for the CEO)
- **Set by HR only, per person**: `DelegateEmails` on the person's `Approval Directory` row ("Can act on their behalf" in `DirectoryPersonDialog`, `;`-separated, also a CSV column). Not per form, so it covers every form at once. The routing page's "Add them" button creates the column.
- **Assigning**: the shared resolver's `resolveLayerAssignee` runs `addStandIns` after every resolution, so a step that lands on the CEO also lists their PA in `L{n}_Emails` / `L{n}_NotifyEmails` — the PA is emailed, sees it in Waiting for me, and passes `isLayerActor`. Any one of them completes the step. Distribution lists are skipped; an unreadable directory routes exactly as before (best effort, never fails a submission).
- **No per-submission record of who is a stand-in.** Stand-ins are read from the directory whenever it matters (`standInPrincipal`, `standInEmailNote`, `LayerRecipientsPanel`), so forms published before this need no new column to route to a PA.
- **Signing**: `api/evaluate.ts` checks the signed-in signer against the step's primary (`L{n}_Email`) row and, for a stand-in, stamps `L{n}_OnBehalfOf` (note, JSON `{email,name,position}` — `readOnBehalfOf` / `serializeOnBehalfOf` in `layerRecipients.ts`) on its own best-effort patch. The PA signs with their own name and post; the record never pretends the CEO signed. A public link names nobody, so it records no on-behalf. The next chain step routes from the person stood in for, not the PA (`resolveDeferredNextLayer` in `api/evaluate.ts`, `resolutionContextFromItem`).
- **Printing**: `onBehalfOfLine` ("On behalf of X, Position") on the reviewer page, My Submissions, both PDF designs. The paper PDF puts it **absolutely inside the signature slot**, one line, ellipsised — it must not move any line or add a page (checked word-by-word against a render).
- **Emails** carry a `callout` saying both were asked and either can act (`describeStandIns`), on the server paths (submit, evaluate, cron) and the browser's `triggerApprovalNotification`.
- **All Submissions**: `LayerRecipientsPanel` shows each step's person, stand-ins and who decided on whose behalf. Reassigning a step or "Send now" to a new address takes **the new person's** stand-ins (`withDirectoryStandIns`) and drops everyone else, including the old PA; a scheduled email keeps its date and follows the new set. `StandInHint` previews this under both address boxes.
- The routing check reports in-flight submissions routed before a PA was added as a mismatch; its Fix adds the PA. The same module now also runs automatically before a request email for the Training Evaluation Form; see "Routing check before a request email".

### Switched-off approvers are passed by
- A `chain` step that lands on somebody switched off in the `Approval Directory` (`IsActive` = No) goes to **whoever is above them**, several in a row if need be (`passSwitchedOff`, `resolveAssignee.ts`, both copies). The person passed by does not use up a hop: the line behaves as though the people below them reported to the person above. The explanation says "Skipped X, who is switched off."
- **Nobody confirmed above them** (blank approver, or the switched-off row is unconfirmed): the step's fallback, else `Needs Routing`. A loop parks too.
- **Deleting a person is different.** An address with no row is still routed to on the requested hop, because the top of a line often is not listed, so a deleted approver would keep getting requests. "Remove" on the Routing page (`RemovePersonDialog`, rules in `src/utils/approverHandover.ts`, tested) therefore moves everybody below onto the person above, or whoever the admin picks, and removes the row only if every move saved. Whoever takes over from their own approver goes to the top of the line. A row deleted in SharePoint itself gets none of this. Switching off moves nothing; the dialog, the save message and the People list only say who takes over.
- Readers expose this as `lookupSwitchedOff`, apart from `lookupPerson` (which still answers null for them). **Every caller of the shared resolver must pass the port**; without it a switched-off approver looks unlisted and is mailed.
- Only the reporting line: named people, field answers, `Department Approver Directory` lookups and stand-ins are not checked against `IsActive`. A switched-off **submitter** (or previous approver) still has nothing to route from and parks.
- Requests already waiting do not move by themselves. "Check routing" shows them as a mismatch and Fix moves them; for the Training Evaluation Form the check before each request email does it. `traceApprovalChain` / `findDirectoryProblems` follow the same rule.

### Correcting a sent submission (`/form/:formId?edit=<item id>`)
- Opens the published form with every saved answer filled in (`answersFromItem`, `src/utils/submissionEdit.ts`; a table comes from its `_Json` copy, applied with `runtime.reset` once the form exists). Saving writes **only the changed answers** back onto the same item (`saveSubmissionEdit` in `DynamicFormPage.tsx`), deletes and rewrites a changed table's child rows, and returns before routing, reference numbering and every email: the step already waiting sees the new answers when opened. The finished screen says only "Your submission was updated".
- **Only the submitter, signed in, while no step is decided** (`editRefusal`: `SubmittedBy` must equal the signed-in account; any `L{n}_SignedAt` or decided `L{n}_Status` refuses). Checked on open and again at save. A page-level check, not a SharePoint permission: staff with edit rights on the list could already edit an item there.
- Signed-in path only (delegated token); no public-link edit. An answer the form no longer sends (a hidden question) keeps its saved value.
- **Every correction is recorded**, in the same write as the new answers: `WorkflowAssignmentData.corrections` (who, when, each changed answer before and after, values clipped at `MAX_CORRECTION_VALUE_LENGTH`). Never trimmed; the parser on both sides keeps it through every routing-check and reassignment rewrite. A list without the `WorkflowAssignmentData` column refuses the save rather than change answers untraced. A changed table's old child rows are deleted only after that write.
- **Shown** as "Corrected by the submitter on …" (`correctionNotice`, `src/utils/submissionCorrections.ts`) on the reviewer page (the server sends only `SubmissionCorrections`, never the whole column), on both PDF designs (standard: a "Corrected by Submitter" cell; paper: the trace line; `generatePdfBlob` reads it off the item), and in full before/after in All Submissions (`SubmissionCorrectionsPanel`).

### Audit records
What an auditor can be handed, and where it comes from:
- **One submission**: its PDF (sign-offs with name, post, on behalf of, time; any correction), the All Submissions detail panel (corrections before/after, recipients, email log, routing checks), and SharePoint's own version history of the row.
- **Many submissions**: All Submissions → tick rows → Export. `exportChecked` re-reads each ticked row in full (4 at a time) and writes one line per submission (`auditExportRow`, `src/utils/submissionAuditExport.ts`, tested): reference, submitter, consent and notice version, retention date, corrections, and per step status, decider name/email/post, on behalf of, time (Malaysia) and rejection reason. A row that cannot be read is exported from its summary and named in a message.
- **Version history**: publishing a form turns it on for the response list and its table lists with at least `RECORD_VERSION_LIMIT` (500) versions (`ensureListVersioning`, `formBuilderSP.ts`): rows are rewritten by every step, email and daily routing check, so SharePoint's default 50 would push the row as first submitted out of its history. All Submissions → "Record keeping" (`RecordKeepingPanel`, superuser) checks every form list plus `Master Form`, `Web Form Versions`, `Form Builder Log` and can turn it on (needs Manage Lists on the site).
- **Form design changes**: the builder's audit log (`Form Builder Log`). **Emails**: `WorkflowEmailLog`. **Guest learning views**: `Learning Access Log`.

### Per-Submission Workflow Overrides
- `/admin/submissions` and `/admin/approvals` are the same internal workflow workspace and both require HR Forms Owner + `superuser`.
- Assigned approvers/evaluators act through `/eval/...`; that reviewer page is separate from the internal workflow workspace.
- Item-specific assignee metadata is stored in the response item's `WorkflowAssignmentData` Note column. `L{n}_Email` remains authoritative for routing and access checks.
- Reassigning a layer also updates any existing `WorkflowEmailSchedule` recipient for that layer without changing its due date. Completed layers cannot be changed.

### "Waiting for me" queue, review window, daily summary email, email schedule
Evaluators with a class of trainees used to get one email per submission and had to go back to their inbox for each one.
- **`/reviews` (`ReviewQueuePage`, Forms → Waiting for me, everyone)** lists every step assigned to the signed-in account, longest-waiting first. Built server-side by `GET /api/evaluate?action=my-queue` (an action, not a new function — 12-function cap) from the **verified Graph token**, never a request field. Rules live in `api/_utils/reviewQueue.ts` (`queueEntryForViewer`, pure, tested).
- **It is a list, never a gate.** Each row opens the ordinary reviewer page for that signed-in step, and `api/evaluate.ts` re-checks assignment (`isLayerActor`), layer and status as for an emailed link. Each refusal in `queueEntryForViewer` mirrors one the reviewer page makes, so the list never offers a step the page would refuse.
- **Left off:** public (`authMode: "public"`) steps — only their emailed `k` link opens them; test rows and superuser-only forms; parked steps (`Needs Routing`, `Manual … Required`); and a step whose `WorkflowEmailSchedule` entry is still `scheduled` for a future date. That last one is deliberate: the Training Evaluation asks the HOD three months after the course, and listing it earlier would ask for an evaluation before there is anything to evaluate.
- `pickLayerByNumber` moved to `api/_utils/layerPick.ts` (re-exported from `evaluate.ts`) so the queue and the reviewer page agree on which step a number means on a branched form.
- **Review window** (`src/components/reviewer/ReviewWindow.tsx`): a row opens `EvaluationPage` inside an MUI `Dialog`, passing slug/item/step through its `embedded` prop instead of the address bar (signed-in only — the page ignores `useParams` then, and leaves `document.title` alone). The page is loaded with a dynamic `import()` like `App.tsx`'s routes, because pages do not import each other statically.
  - **Only the X closes it.** The `Dialog` has no `onClose`, so a backdrop click or Escape does nothing; the X asks "Close without submitting?" until a decision is recorded. `disableEnforceFocus` is deliberate: the signing pad (`src/native/fields.tsx`) portals to `body`, and a focus lock would keep pulling focus out of it.
  - After a decision the finished screen shows **Back to the list**; closing either way refreshes the list under a progress bar (rows dimmed, `aria-busy`), and the decided step is filtered out client-side in case SharePoint still reports it as waiting.
- **Daily summary**: `workflow-email-cron` defers due entries whose stored link is the **signed-in** shape (`isSignedInReviewLink`) and that are not test runs. After the scan, those due for the same set of addresses (`digestRecipientKey`) and numbering ≥2 go out as **one** email (`buildWorkflowDigestEmail`) linking to `/reviews`; a lone one keeps its normal email. Every bundled row is claimed first and gets its own `WorkflowEmailLog`/schedule record afterwards, sent or failed, exactly as if mailed alone. Summaries not sent before `DELIVERY_BUDGET_MS` stay `scheduled` for the next run (the scan budget dropped to 40s to leave room).
- **Holding an instant email** (`api/_utils/workflowSummaryHold.ts`): the action email for a signed-in step, sent at submission (`submit-form`) or after an approval (`evaluate`), is held when the **same addresses already have another email due by the next run** (00:00 UTC, `nextDigestRunAt` — keep in step with `vercel.json`'s cron). It is written as a `scheduled` entry due at that run with `heldForSummary: true`, and goes out inside the summary. Nothing else due → it is sent at once, as before. The check reads only four columns per list, own form first, and gives up after `HOLD_CHECK_BUDGET_MS` (4s) by sending at once — a slow check must never be why a reviewer is not told. Callers opt in with `scheduleOrDeliverWorkflowEmail(..., { mayHoldForSummary })`; routing/paper notices and the admin "Send now or resend" (`send-email` → `deliverWorkflowEmail`) never hold.
- **Summary deliveries are recorded per row**: `WorkflowEmailLog[n]` gains `via: "summary"` and `summarySize`. Absent = sent on its own.
- **Email schedule view** (All Submissions → "Email schedule", superuser): `compileEmailSchedule` (`src/utils/emailScheduleOverview.ts`, tested) sorts every loaded row's schedule into Needs attention (failed / stopped after 5) · Next run (in a summary, with its size and whether held, or alone) · Scheduled later · Already sent (alone / in a summary of N). The panel opens on **Next 3 months** (`isUpcoming`: the next run plus anything dated within `UPCOMING_MONTHS`), sorted by date, because a Training Evaluation is due three months on and a "next run" default hid nearly all of it. Its grouping copies the cron's; `isSignedInReviewLink`, `recipientKey`, `nextDigestRunAt` are mirrored from api/ — keep them in step. It covers only the rows the page has loaded.
- **No reviewer / Set reviewer**: the view "No reviewer" lists every unsent entry with nobody to send to (`noReviewer`: the schedule names no valid address, or the step is `Needs Routing`). Without this a blank-address email failed every morning until it stopped at 5; a parked one waited for Reconfigure. Ticking rows (any unsent row is `assignable`) and "Set reviewer" runs `saveStepAssignment` per row, the same save as Reconfigure this submission (whole actor set replaced, stand-ins added, schedule keeps its date, a parked step starts), one row at a time. "Sort by" (status / due date / form / submitter) applies to every view.
- **Send selected now**: `POST /api/workflow-email-cron` `{ action: "send-selected", items: [{formTitle,itemId,layer}] }` with `X-SharePoint-Token` proving a Form Builder superuser (`isFormBuilderSuperuser`). Regroups exactly like the morning run (one person's signed-in items → one summary, the rest alone), skips sent / moved-on / stale-test rows and says why. Max 50 per call. Sending one alone, resending and changing the date stay on the submission's own "Workflow email controls".
- **Not bundled:** immediate emails for a person with nothing else due that morning, public-link and test-run emails — they always go individually.

### Follow-up flag, reminders, Overdue
Reviewers missed the one request email and steps sat untouched for days.
- **Every "please act" email** (the action email from submit/evaluate/cron/browser, the daily summary, a reissued link, a reminder) goes at **high importance with an Outlook follow-up flag due in 3 days** (`followUp: true` on `WorkflowEmailMessage` → `followUpMessageFields` in `sendGraphEmail`; the browser passes `followUp` through `/api/send-email`). Outcome, routing and paper notices are not flagged. Exchange keeps the flag inside the tenant; an outside mail system may drop it.
- **Reminders** (`api/_utils/workflowReminder.ts`, pure, tested): the daily run reminds on **day 3 and day 7** after the step's request email (Malaysian calendar days, `REMINDER_DAYS`), never a third. Eligibility is `queueEntryForViewer` for the step's primary — so never a decided, parked, public-link or not-yet-due step. Signed-in reminders join that person's **daily summary** (lines say "waiting N days"; a lone reminder goes as its own "Reminder:" email). Test runs are reminded too, to the tester alone. Only emails sent on/after `REMINDERS_FROM` (the ship date) are reminded.
- The count is `reminders` / `lastReminderAt` on the step's `WorkflowEmailLog` entry, **claimed before sending**. Any fresh send of the step rebuilds that entry (`recordWorkflowEmailAttempt`), restarting the clock; a summary that carries a reminder must not record it as a delivery.
- **Training and submitter on request emails**: the action email, a reminder and each daily-summary line show the course (`resolveTrainingTitle`, the form's `trainingTitle` question, in both `applicantName.ts` copies) and print "Submitted by" as "Name (address)" from the submitter's Approval Directory row (`lookupSubmitterName`, best effort: unlisted or unreadable → the address alone). Every send path passes both: submit-form, evaluate, cron, link reissue and the browser's `triggerApprovalNotification`.
- **Overdue** in All Submissions: an open step whose email went out `OVERDUE_AFTER_DAYS` (7, `src/utils/workflowEmailLog.ts` — keep in step with `REMINDER_DAYS`) or more days ago shows a red "Overdue · N days" chip; the Workflow email controls say how often it was reminded.

### Not answered (All Submissions, superuser)
- "Not answered" beside "Email schedule" lists every open step whose request email went out `UNANSWERED_AFTER_DAYS` (10, `src/utils/unansweredRequests.ts`, tested) or more days ago with no decision, longest-waiting first, showing days overdue, who it waits on, when it was sent and reminders sent. Decided, parked (`Needs Routing`, paper), never-emailed, closed and test rows are left out. Covers only the rows the page has loaded.
- **Resend** (one row, or ticked rows) runs `handleForceResend` one at a time, so the routing check, hold handling and refusal of a step that moved on all apply. **Several ticked rows for the same people go as ONE email**: `POST /api/workflow-email-cron` `{ action: "resend-unanswered" }` (superuser, `X-SharePoint-Token`) groups signed-in steps by recipients (`bundlableResendStep` / `groupByRecipients` / `buildResendSummaryEmail`, `api/_utils/workflowResend.ts`, tested), runs the routing check (`send-now`) and logs each row as `via: "summary"`. Public-link, test-run and lone rows come back in `alone` and get the single resend as before. **Both resend emails wear the Memphis sticker banner** (`hero` on `renderWorkflowEmail`, `WORKFLOW_EMAIL_HEROES`, pictures `public/email/hero-resend*.png`, artwork on the design canvas). `handleForceResend` passes `resend: { firstSentAt, daysWaiting }` when the step's email was already sent and no new address was typed, so `renderActionRequestEmail` sends the short "You haven't finished this form yet" version; a first send or a typed address stays the ordinary request. **Change reviewer** opens the submission's detail panel, where Reconfigure this submission reassigns the step.

### Routing check before a request email (Training Evaluation)
A step's people are saved when the step opens, and the Routing page can change afterwards, so an evaluation email used to go to someone routing no longer picks. Now, before a "please act" email goes out for the **Training Evaluation Form**, the server compares the step's saved people with what routing answers today. Same people: the email goes as planned. Different people: the step is corrected and the email goes to the right ones. Routing has no answer: the step is parked and the email is held, never sent to a guess. Nobody on the submitter's or approver's side is told; their decision is already recorded.
- **Which forms**: `ROUTING_CHECKED_FORM_TITLES` in `src/utils/routingCheckedForms.ts`, mirrored at `api/_utils/routingCheckedForms.ts`. Title match ignores case and spaces. Add a title there to switch another form on; nothing else changes.
- **Where it runs** (all call `checkBeforeSend`, `api/_utils/preSendRoutingCheck.ts`, through the shared mapping in `api/_utils/preSendGate.ts`): a new submission (`api/submit-form.ts`) and the move on after a decision (`api/evaluate.ts`), both via `gateFirstRequestEmail`; the daily run, its reminders and "Send selected now" (`api/workflow-email-cron.ts`); a reissued public link (`api/_utils/linkReissue.ts`, which stays silent on a hold); and the browser-driven sends through `/api/send-email` (`api/_utils/sendNowGate.ts`: signed-in submission, browser approval, admin "Send now or resend"). Each log entry names its `trigger` (`submission`, `step-advanced`, `daily-run`, `reminder`, `send-selected`, `send-now`, `link-reissue`).
- **Outcomes** (`RoutingCheckOutcome`): `match` send as planned; `corrected` the step's `L{n}_Email` / `_Emails` / `_NotifyEmails` are rewritten to the routed people (plus stand-ins) and the email goes to them; `left-alone` set by hand, never touched (decided from the row alone, before any other read, so an unreadable workflow cannot hold it); `not-checkable` waiting on an earlier step, already passed, already decided, already parked or on paper, so as before (every path still holds, never mails, a parked or paper step's action email; a step this check parked keeps its one `held-no-routing` line, whose `count` and `at` move on each later look instead of a `not-checkable` line being added); `held-no-routing` `L{n}_Status` becomes `Needs Routing`, the people are cleared, a line is added to `RoutingNotes` and the email is held; `held-check-failed` nothing changes and the email is held.
- **A failed read holds and retries, never sends unchecked.** Any error, including one escaping the check, is `held-check-failed`. A failed-check hold stays (or is left as) a `scheduled` entry, so the next daily run checks it again; a no-routing hold at submission or step advance writes no entry (the step is parked and waits for HR). The retry count is `count` on the log entry (not the schedule's `attempts`); at 5 (`FAILED_CHECKS_BEFORE_ATTENTION`) HR is emailed about it. A row that cannot be read at all is never logged, so it never reaches that notice.
- **Email schedule view** (`compileEmailSchedule`): "On hold: routing has no answer" while the step's status is `Needs Routing` (the status decides, not the log; it cannot be sent from there). "On hold: could not check, will retry" from the first failed check (latest log line for the step is `held-check-failed`), listed under Needs attention and selectable for "Send selected now" as a manual retry. A held entry never counts towards its recipient's summary.
- **Left alone**: a hand reassignment (`WorkflowAssignmentData` layer `source: "manual-override"`) is never changed. A different address typed into "Send now or resend" or the scheduled email's recipient is recorded as one (`typedAddressAssignment`, reason "Email sent to a different address"), or the check would put the routed person back. On a step still parked as `Needs Routing` both boxes refuse a typed address and point to Reconfigure, and the check keeps holding a parked step even when it was named by hand: the reviewer page turns a parked step away, so its link must not be mailed. Test runs (`isTestRow`) and forms not switched on skip the check and behave exactly as before. The check never fails a submission or a recorded decision; it only holds an email.
- **The log** is `WorkflowAssignmentData.checks` (`src/utils/workflowAssignmentData.ts`): one entry per check with outcome, trigger, saved and routed people, de-duplicated (a repeat of the same outcome bumps `count` instead of adding a line) and capped at the newest `MAX_ROUTING_CHECKS` (60). It lives in the existing note column on purpose: no new SharePoint column, so no republish and no provisioning. Shown as "Automatic checks" in the routing check panel (`RoutingCheckPanel.tsx`, wording in `src/utils/routingCheckLabels.ts`). One server log line per check carries no addresses. **All checks in one list**: All Submissions → "Routing checks" (`RoutingChecksPanel.tsx`, superuser, beside "Email schedule") flattens every loaded row's log newest first (`compileRoutingChecks`, `src/utils/routingCheckOverview.ts`, tested), with a result filter, a period (30 days by default) and a search; reads only, and like the Email schedule it covers only the rows the page has loaded.
- **Who is told about a hold**: the **HR forms mailbox** (`HR_FORM_EMAIL_FROM_ADDRESS`, via `resolveHrFormSender`), by one notice (`buildRoutingHoldNoticeEmail`) when a step is first held for having no routing answer, and not again while the same hold stands (it goes only when a new log line is written). A `held-check-failed` sends a notice only on its 5th failure in a row. Not flagged for follow-up. No mailbox configured, or the send failing, leaves the hold in place and is logged. Admin dashboard actions show `workflowEmailHoldMessage` (`src/utils/workflowEmailHoldMessage.ts`).
- **Releasing a hold**: a no-routing hold is released by All Submissions → "Reconfigure this submission" on the step, and by nothing else: fixing routing alone releases nothing (the step stays parked). Reconfigure is a hand reassignment, so later checks leave the step alone and the email goes out through the normal paths. A `held-check-failed` needs nothing: the daily run retries it each morning; a hand reassignment also gets past it.
- **Which workflow it reads**: the layer config the reviewer page would read for that submission's own form version and publish profile (`api/_utils/submissionLayerConfig.ts`, shared with `api/evaluate.ts`), not the form's current one. A row with a version but no publish key is read under the Master Form's current publish key, as the reviewer page does; with no key there either, the version's only row is used, and a version with rows for several profiles fails the check (`held-check-failed`) rather than guess.
- **Mirrored pairs (`src/utils/X.ts` and `api/_utils/X.ts`, identical below the header, each with an identity test; keep in step)**: `routingInspect`, `routingCheck`, `routingCheckedForms`, `workflowAssignmentData`, `evaluationSubmitterRouting`, `layerParkStatus`, `resolutionContext`, alongside `resolveAssignee`, `layerRecipients` and `superuserOnlyForms` above.
- **The manual "Check routing" / "Fix" in All Submissions uses the same module** (`routingInspect.ts`, so one set of rules). It now includes stand-ins on the public-link branch too, so a step saved as approver + PA no longer reads as a mismatch and Fix keeps the PA.
- **Limits**: a signed-in submission whose evaluation email is only *scheduled* (the browser writes the schedule and never calls `send-email`) is first checked at the daily run that would send it. `/api/send-email` checks only a request that carries the workflow context and the follow-up flag; anything else for a checked form sends as before. Test runs skip the check, so live proof is the first real daily run after deploy.
- **Before deploying**: the live Training Evaluation list must have `L{n}_Emails`, `L{n}_NotifyEmails` and `WorkflowAssignmentData`; without them every correction or hold fails to save and becomes a permanent "could not check". **After deploying**, watch `remainingForms` and `held` in the daily run's response on a morning with many evaluations due.

### Public-link submissions linked to people in `/admin/routing`

- A public submission still records `SubmittedBy = "GUEST"` and is routed exactly as before. **After** the row is saved, `api/submit-form.ts` best-effort names the Approval Directory person it came from and patches `LinkedUserEmail`, `LinkedEmployeeId`, `LinkedMatch` onto the row. Routing, mail and who may act never read these.
- Matching is `api/_utils/publicSubmissionLink.ts` (pure, tested): a staff number in the directory, trusted on its own (name is ignored); else a listed email; else a name only one row *with an email* has. A person with **no email** links only when staff number AND name (partial is fine, `namesAlike`) both match. Ambiguity links nobody.
- **Signed-in side**: `App.tsx` marks `Submission.linkedToMe` using the linked email, or the viewer's own staff number from the directory (`src/utils/linkedSubmission.ts`); My Submissions and the non-admin filter count it. A form's list needs the three columns — new publishes get them from `BASE_RESPONSE_COLUMNS`; older lists skip linking until republished or until the re-scan adds them.
- **Admin**: "Link public submissions" on `/admin/routing` runs `relink-public-submissions` (an action on `submit-form` — the 12-function cap) over earlier submissions that have no decision yet, adding the columns with the admin's delegated token. `PublicSubmissionLinkRow` in the submissions detail panel shows the link and can change or remove it (`set-submission-link`); a removed link is stored as `LinkedMatch = "none"` so a re-scan leaves it alone.

### Workflow check (`/admin/workflow-check`)
- One button that tries every step of every form's live publish profiles (and every branch) against today's directories, then lists per form and per step what is OK and what is not. **Reads only**: nothing is submitted, approved, evaluated or emailed. Form Builder users only (route `AdminGuard` + the page's own superuser check), reading with their own SharePoint token.
- Each step goes through the shared resolver once per situation that could change its answer: every department choice, every Approval Directory person as submitter (chain / role-holder from submitter), every exception rule, and the previous step's people for a previous-approver chain. Logic is pure and tested in `src/utils/workflowPreflight.ts`; the reads are `workflowPreflightLoad.ts`. The department lookup there mirrors `resolveDepartmentApproverEmail` (none / several / bad address parks) — keep them in step.
- **Mailbox and sign-in checks** ("the email would be delivered", "the reviewer can sign in and open this step") look each address up with the author's own `User.ReadBasic.All` (the people picker's grant), straight to Graph. Not through `/api/expand-group`'s `search`: the app registration has no `User.Read.All` (its roles are `Sites.Selected`, `Group.Read.All`, `Mail.Send`, `AuditLog.Read.All`), so the server's user search silently returns nobody and would mark every reviewer missing. A lookup that fails is "not confirmed", never "missing". Basic read cannot see `accountEnabled`, so a disabled account or shared mailbox is not caught. Delivery itself is proven only by the form's `WorkflowEmailLog` (last sent / last failed).
- `scripts/form-check/run-check.ts` runs the same check from a terminal over app-only Graph; `read-only-guard.mjs` makes every non-GET request (bar the token call) throw, so it cannot write or send mail.

### Forms section — SAP-style grids, submissions by form
- **Only the Forms section** (Available forms, My Submissions, All Submissions) uses the dense "SAP GUI" look: square outlined panels, gridlines, a grey toolbar strip, a status bar. Pieces live in `src/components/sap/`, tokens in `sapTheme.ts`. The shell and every other page keep the rounded system — do not spread these components elsewhere without asking.
- **Available forms (`FormsPage`) shows each form's submissions.** The top grid lists forms with Pending / In review / Approved / Rejected / Total counts; selecting one fills the lower grid with that form's rows (double-click or Enter opens `DetailModal`). Counts come from the context's `submissions`, so they cover what the account can see — its own rows for most people, everything for an admin — and always match the rows beneath. This reverses the earlier "deliberately not a dashboard" form list, at the owner's request.
- **The four states** come from `submissionState()` in `src/utils/formSubmissionSummary.ts` (tested). "In review" = a step has cleared (`currentLayer > 1`); step 1 still waiting is "Pending". The stored status is not used for this — routing writes "In Review" on assignment, so it would mark every open row in review. `bucketSubmissions` still folds both into "pending" for headline tiles — the two are deliberately different granularities.
- **All Submissions stays the admin's whole-list option.** `ApprovalDashboard` gained a form tree (`SapFormTree`) on the left, driving `filters.formType` through `applyFormTypeChange`; categories are headings, not filters, because the list filters one form at a time. `?form=<title>` opens it on that form (the "Open in All submissions" link from Available forms).
- **`SapViewSwitch` ("By form | All submissions")** is only drawn for `canUseFormBuilder`, the same gate as `/admin/submissions`.

### Superuser-only (test) forms
- Forms named in `SUPERUSER_ONLY_FORM_TITLES` (`src/utils/superuserOnlyForms.ts`, mirrored at `api/_utils/superuserOnlyForms.ts` — a test keeps them identical) exist for testing. Currently: `ZZ TEST RUN`. Matched by title, case- and space-insensitive.
- **Hidden** for anyone who is not HR Forms Owner + `superuser` (`canUseFormBuilder`): `App.tsx` drops them from `visibleLists`, which removes them from the dashboard, Forms, My Submissions and the submissions fetch in one place. `ResponseViewer` also requires the superuser group for them. Guest members' `guest-my-submissions` skips them.
- **Refused server-side**: `form-config` answers 404 (and `private, no-store`) unless the caller sends a SharePoint token in `Authorization` that resolves to a superuser (`isFormBuilderSuperuser` in `api/_utils/hrFormsOwner.ts`), or a valid `testTicket` for that form. `submit-form` applies the same rule using `delegatedToken`/`testTicket` in the body. Minting a test ticket for one of these forms also requires a superuser, since a ticket opens the form to whoever holds its link.
- `DynamicFormPage` sends a non-superuser through `form-config` instead of reading SharePoint directly, so the server decides.
- **Every step of a test run is assigned to the tester.** Both submit paths (and starting a branch in All Submissions) write `TestEmail` as every step's actor instead of routing, so the tester is the one who opens, approves and evaluates each step. Runs started before this change still carry the real people, so `/eval` and `/approval` also admit the row's `TestEmail` - but only when the page's `X-SharePoint-Token` proves that same person is a Form Builder Superuser (`api/_utils/testRunReviewer.ts`). `IsTest`/`TestEmail` sit on a row a submitter can edit, so without the superuser check anyone could mark their own request a test and approve it.
- **Rehearsing a stand-in** (Test workflow → "Act on behalf of"): the ticket carries `onBehalfOf`; every step's `L{n}_Email` is that address and `L{n}_Emails`/`_NotifyEmails` add the tester, so the tester is that person's PA for the run. No directory row changes: `withTestRunStandInFor` (api) / `withTestRunStandIn` (browser) wrap the directory reader so the principal reads back naming the tester in `delegateEmails`, which makes the email's "either of you" sentence and `L{n}_OnBehalfOf` at signing come out as for a real PA. Who is stood in for is read off the row (`testRunStandInPrincipals`), never a column. Mail still goes only to the tester; a made-up principal is never contacted and signs as its address with no post. Not applied when a branch is started from All Submissions (that goes to the tester alone).
- **Simulate submission** (builder → Test workflow): mints the same test ticket and opens `/form/{slug}?testTicket=…&simulate=1`. The form fills itself with `sampleAnswersFor` (signature pads signed with `SAMPLE_SIGNATURE`; file uploads never invented), ticks consent and submits once, then offers a link to step 1. A form that needs a real file stops with the gaps highlighted instead of retrying. `simulate` is ignored without a test ticket, so a real link cannot submit itself.
- **Not covered**: `/eval/...` links (only the people the workflow routed to receive them), and the user's own SharePoint permissions — anyone with read access on the `ZZ TEST RUN` list can still open it in SharePoint itself. Restrict the list's permissions there if that matters.

### Auth & MSAL
- Auth state machine in `App.tsx`: `checking → loading → ready/wrong_tenant/error` or `guest/choice`.
- Auth decision persisted in `localStorage` (`pmw_hr_auth_decision`). Post-login redirect in `sessionStorage` (`pmw_post_login_redirect`).
- Admin detection via SharePoint group `_HR_ Forms Owners`.
- Form builder access is narrower: user must be an HR Forms Owner **and** a member of SharePoint group `superuser`. Only this subset can see or open `/admin/builder[/:formTitle]`.
- `handleRedirectPromise()` uses **3s timeout** (`Promise.race`) — fix for hung redirects in private/incognito. DO NOT remove.
- Clears `sessionStorage` keys `msal.interaction.status` + `msal.login.error` before `loginRedirect()` — DO NOT remove.
- Required env vars validated at startup in `main.tsx`: `VITE_AZURE_CLIENT_ID`, `VITE_AZURE_TENANT_ID`, `VITE_SP_SITE_URL`.

### SharePoint REST (Dual Client Pattern)
```
Dashboard: App.tsx → createSpClient(msalInstance, accounts) → src/utils/sharepointClient.ts (MSAL-aware)
Builder:   AdminFormBuilder.tsx → raw token → src/utils/formBuilderSP.ts (standalone, 30min digest cache)
```
- **OData**: `odata=nometadata` — responses use `data.value` not `data.d.results`.
- **Graph API** (server-side): `api/_utils/graphClient.ts` — uses client credentials flow, raw `fetch`. Exports: `queryListItems`, `createListItem`, `updateListItemFields`, `deleteListItem`, `queryListItemById`, `getListId`, etc.
- **Tier query pattern**: Separate lightweight SP queries for optional columns (CurrentLayer, CurrentApprovalLayer, EvaluationData, PdfUrl). 400 errors caught silently.
- **PATCH (SP REST)**: Use `spPatch()` which sends `X-HTTP-Method: MERGE` with `IF-MATCH: *`.

### DynamicFormPage Submission Flow
- `onCompleting` handler prevents SurveyJS auto-complete (`options.allowComplete = false`), captures data, sets `submitStatus: "loading"`.
- A separate `useEffect` on `submitStatus` triggers `doSubmitForm()`. This split prevents async submission from blocking the survey's complete cycle.
- `onComplete` is intentionally NOT registered.

### Career / Job Application System
- **Public careers page**: `src/pages/CareersPage.tsx` — lists open jobs from "Internal Job Listing" SP list (status === "New").
- **Job apply flow**: `src/pages/JobApplyPage.tsx` — form with file uploads, sends PDF + application data to `POST /api/job-apply`. Resume (required single file) and Supporting Documents (optional, max 5, 10MB each) are separate upload sections.
- **API routes**:
  - `api/jobs-list.ts` — public: lists active jobs with live applicant counts (computed from "Job Applications" list)
  - `api/job-apply.ts` — creates application list item, updates count, sends email. **Blocking**: count update and email are mandatory; failure returns 500 with specific error. Duplicate check always runs; `forceApply` bypass only works when `submittedByEmail !== applicantEmail`.
  - `api/job-admin.ts` — admin: list/update/delete applications, CRUD for job listings. All IDs validated as numeric before Graph `$filter` usage.
- **Email**: Uses Graph API `sendMail`. HR form workflow emails use `HR_FORM_EMAIL_FROM_ADDRESS`; job application emails use `JOB_APPLICATION_EMAIL_FROM_ADDRESS`; both fall back to `EMAIL_FROM_ADDRESS` for compatibility. Sender env vars must be mail-enabled users with `Mail.Send` application permission (admin-granted). Job application notifications also require `HR_RECRUITMENT_EMAIL`.
- **Applicant count**: Computed live from "Job Applications" list grouped by `JobListingID`. Also stored as `Application_x0020_Count` on the job listing item.
- **Career portal access (public vs. internal)**: HR Forms Owners toggle it from the dashboard header menu → *Career Portal Access* (`src/components/dashboard/CareerPortalAccessDialog.tsx`, `src/hooks/useCareerPortalAccess.ts`).
  - Stored as the `career-portal-access` item in the `AdminPanelSettings` SP list, `SettingValue` = `public` | `internal` (`api/_utils/careerPortalAccess.ts`). Default and every fallback is **public** — a missing setting must not close a portal nobody closed.
  - The `SettingValue` column is created with the **admin's delegated token**, not the app-only Graph principal, which gets `403 accessDenied` on column creation. See the app-only note in `api/AGENTS.md`.
  - Enforced server-side, not by routing: `api/jobs-list.ts` and `api/job-apply.ts` require an `Authorization: Bearer <Microsoft Graph token>` while the portal is internal, and answer `403 { code: "career-portal-private" }` otherwise. `/career-portal*` stays in `isPublicRoutePath` so signed-in visitors keep skipping the dashboard profile load.
  - **The identity proof is a Graph token, not a SharePoint one** (`resolveTenantIdentity`): `/_api/web/currentuser` 403s for staff with no permissions on the HR SharePoint site — the people `RestrictedAccessScreen` exists for — and they must still get into an internal-only portal. Validated by tenant (`tid` claim) *and* a live `graph.microsoft.com/v1.0/me` call; the claim alone is attacker-controlled text, the Graph call is what proves the signature.
  - **Both endpoints ask `resolveSignedInViewer`, not `resolveTenantIdentity` directly**, so an HR-issued portal account counts as signed in. They must stay in step: if `jobs-list` admits someone `job-apply` refuses, that person reads the whole opening and only discovers they cannot apply after writing a cover letter.
  - `job-apply` keeps taking the **SharePoint** token in the request *body* (that is what writes the item, and it decides `isPublicSubmission`). The Graph token rides in the header and only answers "are you signed in". Two tokens, two jobs — do not merge them.
  - The career pages send the identity token via `acquireCareerPortalToken()` and render `CareerPortalPrivateGate` on `isCareerPortalPrivateError(err)`. The client gate is presentation only — the API is the control.
  - `acquireCareerPortalToken` uses `instance.acquireTokenSilent` directly, **never** `acquireAccessTokenSilentOrRedirect`: that helper redirects to Microsoft when the silent call fails, which would throw a visitor off a career page they were reading — including a guest on a portal that is fully public. Failing quietly to `""` is the point.
  - Every caller of `fetchJobs` / `fetchJob` / `fetchCareersPortalData` must pass the token, `DashboardPage`'s carousel included, or it 403s once the portal is closed.
  - A private portal responds per-caller, so `jobs-list` switches its `Cache-Control` to `private, no-store`.

### Guest members (Google sign-in, no Microsoft identity)

- **What they are.** Anyone with a Google account. They sign themselves in, become a **permanent** member — there is no expiry column on the record at all — and land in the `Guest Members` list, one item per person, Title = the Google-verified address, lowercased.
- **This replaced HR-issued portal accounts** (login ID + password, generated once on a hand-over panel), which are deleted in full: the scrypt account hashing, the lockout counters, the enumeration-timing defences, the `portal-*` actions and the credential dialogs. Holders lost access on the deploy and sign in with Google instead. Their access-log history was left untouched. The `Internal Accounts` list is **not** deleted by the application — removing an HR records list is a decision made outside the software. `_utils/passwordHash.ts` is what survived, because the learning hub's content locks still store a password.
- **Nobody is refused at the door, and that is the whole design.** `guest-sign-in` admits any verified Google identity. What a member may *reach* is decided separately, in two stages: `profileComplete` (they have said who they are) and `learningApproved` (an HR Forms Owner said yes). Signing in is open; the library is not.
- **The Google token is never trusted from the browser.** `_utils/googleIdentity.ts` verifies it against Google's published JWKS — RS256 only (the algorithm is ours to fix, never the token's to nominate), issuer, `exp`/`iat` with 60s of skew, `email_verified`, and **`aud` against our own client ID**. That last one is the load-bearing check: a token issued for somebody else's Google app is validly signed and utterly useless as proof that its holder meant to sign in here. Keys are cached to Google's `max-age`, and a stale set is preferred to no sign-in.
- **`INTERNAL_SESSION_SECRET` must never be `API_SECRET_KEY`**, unchanged from the portal accounts. The latter ships to every browser as `VITE_API_SECRET_KEY`; signing sessions with a public value would let anyone holding the bundle mint a token for any address. Sign-in answers 503 below 32 characters rather than signing with something weak.
- **Sessions are stateless HMAC tokens** (`pmwg1.<base64url payload>.<sig>`), carrying the member's `tokenVersion`. The prefix changed from `pmwp1` deliberately: a token minted by the deleted password system must fail at the door, not resolve to a person. A disable or an approval change bumps that version and retires every token already issued. `isGuestSessionCurrent` enforces it and caches member state 60s, so a revocation takes effect within about a minute rather than instantly.
- **`Title` is indexed at provisioning, and there is no scan fallback.** This is the one place the portal-account code could not simply be renamed. It coped with SharePoint's ~5,000-item filter threshold by scanning up to 2,000 items, under a comment reading *"this is not a list that grows with use"* — true for hand-issued accounts, false the moment sign-up is public. Past a couple of thousand members that fallback cannot cover its own list, and a real member is intermittently told they do not exist. `ensureFieldIndexedViaSPRest` removes the cause; the scan is gone because a scan that cannot cover the list turns "SharePoint is unreachable" into "you have no account".
- **Guest members reach `/member`, `/learning` (once approved) and the public routes, nothing else.** `App.tsx` renders a **separate route table** for `pageState === "member"` rather than threading a flag through the main one — an allowlist cannot leak a route added later, which twenty individually-guarded routes eventually would. The profile form is rendered *instead of* that table, not as a route inside it, so no path reaches anything while it is outstanding.
- **`acquireLearningIdentityToken` and `acquireCareerPortalToken` are the client-side choke points**, unchanged in shape: both return the stored guest token when there is one, before touching MSAL, so every learning and careers page works for guest members with no change of its own.
- **`resolveLearnerViewer` returns a status, not `Learner | null`.** A guest can fail to be a learner three different ways — sign in, finish your profile, wait for HR — and each needs a different thing said to them. Collapsing them into `null` sent a member who was merely awaiting approval back to a sign-in screen they had already used, which reads as the app being broken. The three codes are `learning-sign-in-required`, `guest-profile-incomplete`, `guest-awaiting-approval`.
- **View rows namespace guests apart** via `guestViewerKey` (`learning-views|guest|{email}`), so somebody who is both a staff member and a self-registered guest at the same address counts as two viewers rather than silently merging.
- **Every guest route is an `action` on `/api/learning-materials`**, taking over the slots the `portal-*` actions vacated — `guest-sign-in`, `guest-me`, `guest-save-profile`, `guest-departments`, `guest-my-submissions`, and the admin `guest-*` set. Vercel's Hobby plan caps a deployment at 12 serverless functions, `api/` is at exactly 12, and the limit bites *after* a successful build with nothing in the build log. `api/_utils/deploymentLimits.test.ts` fails the suite instead.
- **Managed at `/admin/guest-members`** (`AdminGuestMembersPage.tsx`), HR Forms Owner-only. It is an approvals queue, not a credential factory: approve or revoke learning, disable or re-enable an account. Nothing on it creates a member — members create themselves. **Paged with a search box**, because the list grows on its own; `guest-list-members` answers `provisioned: false` instead of erroring when the list is missing, which renders the "Set up" state.
- **Approval is withheld until the profile is complete.** Granting the library to a row with no name and no department defeats the point of the log it will be written into, so the switch is disabled until then.
- **The department dropdown reads the `Department Approver Directory`** HR already maintains, so a member's department is the same string the approval routing understands. That directory lists *PMW's own* departments — a genuinely external contractor may find nothing that fits and pick the nearest wrong one. An "Other, please specify" escape hatch is the fix if that becomes common; it is not built. An unreadable directory falls back to a free-text field rather than blocking sign-up.
- **`guest-my-submissions` walks the form registry**, because every HR form writes to a response list of its own and there is no single table of submissions to filter. One read per form, capped, on a member's own request only. **History starts at launch**: public form submissions used to record the literal text `GUEST` as the submitter, with nothing tying them to a person, so earlier submissions cannot appear and never will. Job applications are unaffected — they already store the applicant's address.
- **`submit-form` stamps a guest member's own address over "GUEST"** — from the session token in the `Authorization` header, never from the request body, because that endpoint is public and a body field naming the submitter would let anybody file under somebody else's name. It is stamped **after** `applyLayerConfigWorkflow`, and that ordering is load-bearing: routing treats "GUEST" as unusable and parks a layer rather than guessing at an approver, so setting a real address first would start resolving chain layers against a directory that has never heard of these people, and would email a contractor as though they were staff. Routing keeps today's behaviour; only the stored row learns who sent it.

### Named access log (guest members only)

- **`Learning Access Log`, append-only**, one row per view: Title = the member's Google address, plus `ViewerName`, `ViewerPosition`, `ViewerDepartment`, `MaterialId`, `MaterialName`, `ViewedAt`. Nothing in `learningAccessLog.ts` updates or deletes a row — an audit trail editable from the screen that displays it is not evidence.
- **M365 staff are never written here.** Their views stay behind the one-way hash that only answers "how many distinct people". The split is the product decision, not an oversight — see `PDPA_COMPLIANCE.md`. Folding the two lists together would quietly extend named tracking to every employee.
- **Name, position and department are stamped into each row, not looked up on read.** A guest member may edit their own profile. If the log showed current values it would be rewritable by the person it is about — change your job title and the record of what you opened last year changes with it.
- **`MaterialName` is stored, not looked up on read**, because the log has to still say "Ali opened Fire Safety Briefing on 3 March" after that file is renamed or deleted.
- **`recordAccessLogEntry` never throws.** It runs on the view-recording path, and a log that cannot be written must not be why somebody's video stops working. A missing row is a gap in a report; a thrown error would be an error dialog over a file that played perfectly.
- **The notice moved into the product.** A portal account holder was told about this log out loud, at hand-over. A member who signed themselves up has had no such conversation, so `GuestMemberPage` states it where learning access is granted. Act 709's notice-and-choice principle is why this is a requirement of the feature rather than a nicety.
- **Retention is an open question.** The trail never shrinks and now covers a population that grows on its own. How long rows should be kept is a records-keeping decision, not a technical one.

### Learning Materials Hub (e-learning)
- **Storage is one SharePoint document library, `Learning Materials`.** Folders are topics, nested folders are subtopics (max 4 deep). Files are materials. Reorganising in SharePoint reorganises the hub — there is no parallel structure to keep in sync.
- **A library can be ready while its tracking list is not.** `libraryReady` reports only the document library, so a site whose `Learning Material Views` list was never created serves every material perfectly while counting nothing — and the admin screen offered no way to fix it, because the provisioning button only appeared when the *library* was missing. `list` now also returns `viewsReady` (free: it comes off the `readViewIndex` the handler already does), and `recordView` returns 0 rather than throwing when the list is absent. That last part matters beyond the count: the named access log is written *after* the count, so an unprovisioned counter was silently costing portal accounts their audit trail too.
- **Views** live in the generic list `Learning Material Views`, one item per (material, viewer), stored in the built-in `Title` column as `{driveItemId}::{sha256(email) first 24 hex}`. Only the Title column is used because the app-only Graph principal cannot create columns on this tenant. Counts are therefore **distinct people, never play counts**, and the address is hashed — the feature never needs to know who watched what (`PDPA_COMPLIANCE.md`).
- **A view belongs to one file and nothing else.** `record-view` resolves the id through the library's own drive and refuses anything with a `folder` facet, so a topic never takes a view of its own. The client half matters just as much: `MaterialViewerDialog` requires 5s of *played* video (steps larger than `MAX_PLAYBACK_STEP_SECONDS` are seeks, not watching) or `DWELL_VIEW_SECONDS` on screen for everything else, and cancels that pending view when the material changes — otherwise arrowing through a folder of images banks a view on every one on the way past, which is the folder being browsed, not the materials being read.
- **View counts refresh on a timer, not a socket.** `useLearningViewCounts` polls the cheap `view-counts` action (one list read, no library walk) every 60s while the tab is visible, and immediately when it regains visibility. A push channel would hold a Vercel function open per reader — billed by the second — to deliver a number that moves a few times a week. `recordView` counts the caller even when SharePoint has not indexed their brand-new row yet, or the number would tick down for the one person who just added to it.
- **Per-material settings** (display title, description, `downloadable`, sort order) ride as JSON in the `CustomImageUrl` note column of the existing `AdminPanelSettings` item titled `learning-materials-settings` — the same trick `career-portal-system-default-cards` uses, and for the same reason (no new columns).
- **Downloads are off by default.** A new upload is view-only until an HR Forms Owner turns the switch on in `/admin/learning`. Documents open through a server-issued SharePoint preview URL (`POST /drives/{id}/items/{id}/preview`) so the file URL never reaches the page; video and images need their bytes and get a short-lived `@microsoft.graph.downloadUrl`. That last part is best-effort, not a security boundary — anything a browser can play, a determined viewer can capture.
- **Uploads go browser → SharePoint directly** (SP REST, chunked above 8 MB, in `src/utils/learningService.ts`), never through `/api`. A Vercel function body caps at ~4.5 MB, which any real training video clears immediately.
- **Two different tokens on one route.** `api/learning-materials.ts` treats `Authorization` as a **Graph** token for learner actions (`list`, `open-material`, `record-view` — identity is what makes a view unique, and staff with no SharePoint permissions must still be able to learn) and as a **SharePoint** token for the admin actions listed in `ADMIN_ACTIONS`, which are checked against `_HR_ Forms Owners`.
- **Never name `@microsoft.graph.downloadUrl` in a `$select`.** It is an OData annotation, not a property, and SharePoint drives answer such a request by omitting it entirely — no error, just a missing URL, which reads downstream as "SharePoint did not return a playable link". Request the drive item with no `$select` (the default projection carries it) and fall back to the `Location` of `GET /items/{id}/content`, which 302s to the same URL. `readDownloadUrl` and `readChildren` in `api/_utils/learningLibrary.ts` both depend on this.
- **There are TWO Content-Security-Policies** — the header in `vercel.json` *and* the `<meta http-equiv>` in `index.html` — and a page carrying both is held to the **intersection**. Widening only the header changes nothing. `media-src` must allow `https://*.sharepoint.com` in **both** or video silently fails to play: it is not covered by `img-src`, so `default-src 'self'` blocks the stream, the player renders with dead controls, and no error surfaces in the app. Document previews likewise need the SharePoint and Office origins in `frame-src` in both.
- **A `<video>` that fails falls back to SharePoint's player.** `VIDEO_EXTENSIONS` accepts containers no browser decodes natively (`.mkv`, `.avi`, `.wmv`, HEVC `.mov`), so `MaterialViewerDialog` re-requests with `preferEmbed: true` on the element's `error` event and iframes the preview URL instead. That path counts the view on dwell time, since an iframe gives no `timeupdate`.
- **Password locks (topics and single materials)** — `api/_utils/learningLocks.ts`, managed from `/admin/learning` by the same switch pattern as Download.
  - **A lock hides rather than merely refuses.** A locked topic's materials, subtopics and cover thumbnails are not in the `list` response *at all* — not searchable, not linkable, not counted. A locked material comes back with `thumbnailUrl`, `mediaUrl` and `description` stripped. "Blocked from preview" is the requirement, and a card autoplaying eight seconds of a video it then asks a password for would not meet it. Filtering client-side would have shipped it all to the browser and asked it not to look.
  - **The nearest lock wins.** A material's gate is its own password if it has one, else the closest locked folder above it (`materialLock`). Nobody is ever asked for two passwords to reach one file. `LearningMaterial.lockOwn` distinguishes "has its own password" from "inherited from a topic" — the admin switch reads `lockOwn`, because there is nothing to turn off on an inherited one.
  - **Nothing is persisted.** Unlocking issues a short-lived signed pass (`pmwl1.<payload>.<sig>`) that the browser holds in **React state only** — never `localStorage`, `sessionStorage` or a cookie. A reload starts locked again. A topic pass covers browsing that topic for the visit; a material pass is spent on one open and discarded by `leaveMaterial()` when the viewer closes or steps to the next image.
  - **Passes are bound three ways**: to the viewer key, to the scope+target, and to a fingerprint of the stored hash — so changing or removing a password retires every pass already issued, immediately.
  - **The caller names the material or the topic, never the lock.** `unlock` resolves the effective lock server-side from the item's own `parentReference` (`driveItemFolderPath`), read back off SharePoint. Letting a request nominate which lock to check against is how a per-material password would get used to open a department's folder.
  - **`record-view` is gated too**, not just `open-material`. The named access log is evidence: a row saying somebody opened a locked briefing has to mean they got through its password, not that they knew the drive item id.
  - **Passwords are scrypt**, the same parameters and stored format as a portal account, in the same `learning-materials-settings` JSON blob. There is no read path — admins replace, never look up. `parseMaterialSettingsInput` deliberately strips `passwordHash` so `update-material` can never install or clear one from a request body, and `publicMaterialSettings` keeps the hash out of admin responses.
  - **Signed with `INTERNAL_SESSION_SECRET`, falling back to `SYSTEM_CLIENT_SECRET`** via a derived subkey (so a pass is never confusable with a portal session token). No new environment variable: nothing on this route answers at all without `SYSTEM_CLIENT_SECRET`.
  - **Admins read the library through `admin-list`**, not `list` — same HR Forms Owner gate as every other library edit. An admin sets these passwords; a management screen that hid the folder whose password they had just set, with no way back short of typing it, would be unusable.
  - **Guess throttling is best-effort and per (viewer, lock)**, in memory. Serverless instances come and go, so it is not the durable counter a portal account's lockout is — and that is deliberate: one person guessing must never shut a shared password out for the department it was handed to. The real cost to a guesser is scrypt.
- **The hub sits on the dashboard background**, which an admin can set to a photograph. Anything on `/learning` that would otherwise be ink-on-photo carries its own surface — `learningPanelSx` for blocks, `learningInlineSurfaceSx` / `LearningSectionLabel` for stray labels and the breadcrumb trail.

### `queryListItemById` — Workaround for Filter-on-ID Issues
The `api/_utils/graphClient.ts` helper `queryListItemById(token, listName, itemId)` fetches a single list item by its ID in the URL path (`/items/{id}?$expand=fields`). **Always use this instead of `queryListItems` with `$filter=id eq '...'`** — the latter triggers Graph API 500 `generalException`.

## Key Types (`src/types/index.ts`)
- `FormBuilderField` — all field properties
- `LayerConfig`, `LayerConfigItem` — approval/evaluation layer sequence
- `SurveyJson` — SurveyJS JSON shape
- `JobListing`, `JobApplyRequest`, `JobAdminApplication` — career/jobs types
- `MatrixColumnDef` (in `formBuilderSP.ts`) — dynamicmatrix column definitions

## Anti-Patterns
- **NO `console.log/warn/error`** in production (37 exist across 10 files — remove when touching)
- **NO `any`** — many files have them; fix types when touching
- **NO `@ts-ignore` / `@ts-expect-error`** (zero occurrences currently — keep it that way)
- **NO runtime `enum`/`namespace`** — `erasableSyntaxOnly: true`
- **NO `forwardRef`** or manual memoization — React 19 makes these unnecessary
- **NO `useMemo`/`useCallback`** — redundant in React 19. Exception: `src/hooks/useReactiveForm.ts` (hook implementation) has 5 — leave those.
- **NO path aliases** — all imports relative (`../../utils/...`). No barrel exports except `src/components/builder/index.ts`.
- **NO `React.lazy()`** — route pages are loaded through `src/components/LazyRoute.tsx` dynamic imports in `App.tsx`.
- `FormBuilder.tsx` has `eslint-disable` and `any[]` usage
- `DetailModal.tsx` uses `dangerouslySetInnerHTML` — always uses `DOMPurify.sanitize()` but audit if user input bypasses it
- **Build**: Run `npm run build` after all changes. Do NOT add new TS errors.

## Conventions
- **PowerShell**: use `workdir` parameter with `bash` tool
- **Prefer `import type`** for type-only imports (`verbatimModuleSyntax` requires it)
- **Styling**: Form builder uses inline styles via `C` color object (`src/components/builder/constants.ts`). Published form uses CSS-in-JS with theme tokens. Dashboard uses MUI components with theme overrides. Careers pages use MUI `sx` with inline theme-aware values.
- **State**: Local `useState` only — no context stores except `DashboardContext`, provided by `App.tsx`'s `inShell` wrapper.
- **Responsive**: Dashboard uses `useMediaQuery` for mobile detection. The Forms section's SAP-style grids scroll sideways on a phone instead of stacking. Header collapses all nav items into a single hamburger menu on mobile.
- **Hooks**: 3 custom hooks in `src/hooks/` — `useUserProfile` (MS Graph user info), `useDashboardBackground` (background image/gradient), `useReactiveForm` (generic form state management).

## Testing
- ~77 unit tests in `src/utils/__tests__/FormBuilderEngine.test.ts` (pure logic, no network/SP).
- Run: `npx vitest run`. Watch: `npx vitest`.
- Config: `vitest.config.ts` — includes `src/**/*.test.ts`.
- No integration/E2E tests exist. No MSW mock handlers. No test fixtures.

## Env Vars
| Var | Controls | Notes |
|---|---|---|
| `VITE_SP_SITE_URL` | SharePoint site all SP calls target | Required, validated at startup |
| `VITE_AZURE_CLIENT_ID` | Azure AD app for MSAL auth | Required |
| `VITE_AZURE_TENANT_ID` | Tenant for auth + API | Required |
| `SYSTEM_CLIENT_ID` / `SYSTEM_CLIENT_SECRET` | API server-side Graph API token (Vercel) | NOT `VITE_` prefixed |
| `API_SECRET_KEY` | Server-side API key for `X-Api-Key` auth | Should differ from `VITE_API_SECRET_KEY` |
| `VITE_API_SECRET_KEY` | Client-side API key (compiled into bundle) | Must match `API_SECRET_KEY` for requests to work |
| `CRON_SECRET` | Vercel Cron authentication for scheduled evaluator emails | Server-only; use a separate random value |
| `HR_RECRUITMENT_EMAIL` / `VITE_HR_RECRUITMENT_EMAIL` | Recipient for job application HR emails | |
| `HR_FORM_EMAIL_FROM_ADDRESS` | Sender for HR form workflow/approval emails | Falls back to `EMAIL_FROM_ADDRESS`; mail-enabled user, needs `Mail.Send` |
| `JOB_APPLICATION_EMAIL_FROM_ADDRESS` | Sender for job application/recruitment emails | Falls back to `EMAIL_FROM_ADDRESS`; mail-enabled user, needs `Mail.Send` |
| `EMAIL_FROM_ADDRESS` | Legacy/shared fallback sender for Graph mail | Prefer the specific sender vars above; old `VITE_*` sender fallbacks still work but should not be used for new config |

For Vercel deployment setup see `VERCEL_SETUP.md`.

## The shell

Every signed-in screen renders inside `src/components/shell/AppShell.tsx`,
wrapped by `App.tsx`'s `inShell` helper — except the form builder, which is
full bleed (see below). Pages draw NO chrome of their own: the old
`dashboard/Header.tsx` was imported by the dashboard alone, which is why the
other twelve screens could only be reached by typing a URL.

- **The builder is the one full-bleed screen.** `/admin/builder[/:formTitle]`
  renders outside the shell so its three panes get the whole viewport; inside
  it, the sheet was the pane giving up the sidebar's 224px. It can leave because
  it carries its own header, mode rail and home button. Its nav tab is marked
  `fullBleed: true`, and `categoryLandingPath` avoids landing a category button
  there so the sidebar never vanishes on the click that opened a section.

- `src/config/navigation.ts` is the single source for categories, tabs, icons and
  role gating. Four things read it; change it, not the components.
- `visibleTo` there MUST track the `AdminGuard` on each route in `App.tsx`.
  `admin` and `superuser` are two independent SharePoint groups, not a hierarchy —
  a tab drawn for an account that cannot open it bounces to a restricted screen.
- `inShell` is a plain function, not a component. Declaring a component inside
  `App`'s render would remount the whole subtree on every state change and throw
  away scroll position, open dialogs and unsaved form fields.
- The shell sits OUTSIDE `AdminGuard`, so a restricted-access screen still has
  navigation to leave with.
- `withSubmissions` gates the three pages that read `submissions` behind that
  fetch; their paths are listed in `DASHBOARD_ROUTE_PATHS`. A page added to the
  shell without being added to that set renders as though the account had
  submitted nothing — it fails quietly, not loudly.
- Navigation is derived FROM the path, never the reverse. No route may be
  re-slugged to tidy the menu: approval emails link to `/approval/:token` and
  printed QR codes point at `/form/:formId`.

## Routing
| Route | Component | File |
|---|---|---|
| `/form/:formId` | `DynamicFormPage` | `src/pages/DynamicFormPage.tsx` |
| `/admin/builder[/:formTitle]` | `AdminFormBuilder` (superuser-only) | `src/pages/AdminFormBuilder.tsx` |
| `/admin/approvals` | `ApprovalDashboard` (superuser-only) | `src/components/builder/ApprovalDashboard.tsx` |
| `/admin/responses/:formTitle` | `ResponseViewer` | `src/components/builder/ResponseViewer.tsx` |
| `/admin/dashboard` | overview (AdminGuard) | `src/pages/DashboardPage.tsx` |
| `/user/dashboard` | overview (no guard) | `src/pages/DashboardPage.tsx` |
| `/forms` | My Work → Forms | `src/pages/FormsPage.tsx` |
| `/submissions` | My Work → My Submissions (own rows) | `src/pages/MySubmissionsPage.tsx` |
| `/reviews` | Forms → Waiting for me (steps assigned to you) | `src/pages/ReviewQueuePage.tsx` |
| `/admin/workflow-check` | Admin → Workflow check (superuser-only) | `src/pages/AdminWorkflowCheckPage.tsx` |
| `/admin/submissions` | My Work → All Submissions (superuser-only) | `src/components/builder/ApprovalDashboard.tsx` |
| `/profile` | Profile → My Profile | `src/pages/ProfilePage.tsx` |
| `/profile/appearance` | Profile → Appearance | `src/pages/AppearancePage.tsx` |
| `/admin/career/applications` | `AdminJobsPage` | `src/pages/AdminJobsPage.tsx` |
| `/admin/career/opportunities` | `AdminJobManagePage` | `src/pages/AdminJobManagePage.tsx` |
| `/admin/career/cards` | `AdminCareerPortalCardsPage` | `src/pages/AdminCareerPortalCardsPage.tsx` |
| `/learning` | `LearningMaterialsPage` (any signed-in account) | `src/pages/LearningMaterialsPage.tsx` |
| `/admin/learning` | `AdminLearningPage` (AdminGuard) | `src/pages/AdminLearningPage.tsx` |
| `/admin/jobs` | redirect → `/admin/career/applications` | — |
| `/admin/jobs/manage` | redirect → `/admin/career/opportunities` | — |
| `/adminhomepage` | (legacy) redirect via catch-all | — |
| `/privacy` | `PrivacyNoticePage` | `src/pages/PrivacyNoticePage.tsx` |
| `/career-portal` | `CareersPage` | `src/pages/CareersPage.tsx` |
| `/career-portal/:jobId/apply` | `JobApplyPage` | `src/pages/JobApplyPage.tsx` |
| `/careers` | redirect → `/career-portal` | — |
| `/careers/:jobId/apply` | redirect → `/career-portal/:jobId/apply` | — |
| `/eval/:token` / `/eval/:formSlug/:responseId/:layerNumber` | `EvaluationPage` | `src/pages/EvaluationPage.tsx` |
| `*` (catch-all) | admin→`/admin/dashboard`, else→`/user/dashboard` | — |

## Builder Architecture (summary)
```
AdminFormBuilder.tsx (page — /admin/builder, Form Builder Superuser-only)
  ├── FormLibrary (sidebar)
  ├── FormBuilder.tsx (canvas — react-dnd drag-drop)
  │     ├── Palette (57 question types)
  │     ├── Canvas (FieldCard reorder + panel nesting)
  │     ├── PropertyPanel (per-field OR Form Settings when deselected)
  │     ├── JsonPreview (collapsed raw JSON)
  │     └── LivePreviewModal (survey-react-ui)
  ├── LayerConfigPanel (approval/evaluation layer sequence editor)
  │     ├── LayerCard[], EvalElementPicker, PublicLinkDisplay
  ├── VersionHistory / AuditLog / ProvisionOverlay
```

## Deployment
- **Vercel** — SPA + serverless functions. `vercel.json` rewrites all non-API routes to `index.html`.
- `vercel dev` runs both frontend and API locally (not `npm run dev` which is frontend-only).
- CORS restricted to `https://pmw-hrform.vercel.app` via `vercel.json`. Security headers (CSP, XFO, etc.) also set there.
