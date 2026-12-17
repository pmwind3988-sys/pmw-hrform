import { useState } from "react";
import { Box, Button, Checkbox, Chip, FormControl, InputLabel, MenuItem, Select, TextField, Typography } from "@mui/material";
import {
  ChevronRight as ChevronIcon,
  EventOutlined as ScheduleIcon,
  PersonAddAlt1Outlined as AssignIcon,
  SendOutlined as SendIcon,
} from "@mui/icons-material";

import SapPanel, { SapPanelTitle } from "../sap/SapPanel";
import SapGrid, { type SapColumn } from "../sap/SapGrid";
import { editorial, si, siType } from "../../theme/editorial";
import {
  emailScheduleChildLabel,
  emailScheduleGroupLabel,
  emailScheduleLabel,
  groupEmailSchedule,
  isUpcoming,
  matchesRecipient,
  nextDigestRunAt,
  type EmailScheduleEntry,
  type EmailScheduleGroup,
} from "../../utils/emailScheduleOverview";
import { emailWhenText, formatWhen, STATE_TONE } from "./emailScheduleDisplay";

/** A line of the grid: one email on its own, a summary, or a request shown inside an open summary. */
type GridRow =
  | { kind: "entry"; entry: EmailScheduleEntry; child: boolean }
  | { kind: "group"; group: EmailScheduleGroup; open: boolean };

function groupWhenText(group: EmailScheduleGroup): string {
  if (group.kind === "sent") return `Sent ${formatWhen(group.at)}`;
  if (group.kind === "next") return `Next run · ${formatWhen(group.at)}`;
  return formatWhen(group.at);
}

/** "Training Evaluation Form × 5", or each form's count when they differ. */
function groupFormsText(group: EmailScheduleGroup): string {
  const counts = new Map<string, number>();
  for (const entry of group.entries) counts.set(entry.formTitle, (counts.get(entry.formTitle) ?? 0) + 1);
  return [...counts].map(([title, count]) => `${title} × ${count}`).join(", ");
}

type ViewFilter = "upcoming" | "noreviewer" | "attention" | "next" | "later" | "sent" | "all";

const VIEW_MATCHES: Record<ViewFilter, (entry: EmailScheduleEntry) => boolean> = {
  upcoming: (entry) => isUpcoming(entry),
  noreviewer: (entry) => entry.noReviewer,
  attention: (entry) => entry.noReviewer || entry.state === "held" || entry.state === "failed" || entry.state === "stopped",
  next: (entry) => entry.state === "next-summary" || entry.state === "next-alone",
  later: (entry) => entry.state === "later" && !isUpcoming(entry),
  sent: (entry) => entry.state === "sent-summary" || entry.state === "sent-alone",
  all: () => true,
};

type SortKey = "default" | "due" | "form" | "submitter";

const SORT_LABELS: Record<SortKey, string> = {
  default: "Status",
  due: "Due date",
  form: "Form",
  submitter: "Submitted by",
};

const SORTERS: Record<Exclude<SortKey, "default">, (a: EmailScheduleEntry, b: EmailScheduleEntry) => number> = {
  due: (a, b) => String(a.dueAt).localeCompare(String(b.dueAt)),
  form: (a, b) => a.formTitle.localeCompare(b.formTitle) || a.itemId - b.itemId,
  submitter: (a, b) => a.submittedBy.toLowerCase().localeCompare(b.submittedBy.toLowerCase()) || String(a.dueAt).localeCompare(String(b.dueAt)),
};

const EMAIL_RE = /^[^\s@;,]+@[^\s@;,]+\.[^\s@;,]+$/;

const VIEW_LABELS: Record<ViewFilter, string> = {
  upcoming: "Next 3 months",
  noreviewer: "No reviewer",
  attention: "Needs attention",
  next: "Next run only",
  later: "After 3 months",
  sent: "Already sent",
  all: "Everything",
};

/**
 * All Submissions → Email schedule.
 *
 * Every workflow email the loaded submissions carry, compiled: what goes in
 * the next morning's summary and with whom, what is due over the next three
 * months (the default view — a Training Evaluation is asked three months
 * after the course, so "tomorrow" alone hid nearly all of it), what
 * has already gone (on its own or inside a summary), and what failed.
 *
 * Picking rows and pressing "Send selected now" sends just those, grouped the
 * way the morning run would group them. "Reschedule selected" moves every
 * picked email to one date and time, keeping each one's recipient and link.
 * The header box picks every pickable row in the current view.
 *
 * "No reviewer" lists every unsent email with nobody to send it to (a blank
 * schedule address, or a step parked as Needs Routing). "Set reviewer" names
 * one person for every picked step, exactly as Reconfigure this submission
 * does for one: the step's people are replaced, the scheduled email keeps its
 * date and follows them, and a parked step starts.
 *
 * Requests that reach one person as one email at one time (the next run's
 * summary, a later run's, or one already sent) show as a single row; clicking
 * it lists the requests inside. Its box picks all of them.
 */
export default function EmailSchedulePanel({
  entries,
  onOpen,
  onSendSelected,
  onRescheduleSelected,
  onAssignSelected,
}: {
  entries: EmailScheduleEntry[];
  onOpen: (entry: EmailScheduleEntry) => void;
  onSendSelected: (entries: EmailScheduleEntry[]) => Promise<void>;
  /** `dueAtLocal` is the picker's value, a local `YYYY-MM-DDTHH:mm`. */
  onRescheduleSelected: (entries: EmailScheduleEntry[], dueAtLocal: string) => Promise<void>;
  /** Names `email` as the reviewer of every picked step. */
  onAssignSelected: (entries: EmailScheduleEntry[], email: string) => Promise<void>;
}) {
  const [view, setView] = useState<ViewFilter>("upcoming");
  const [sort, setSort] = useState<SortKey>("default");
  const [assignTo, setAssignTo] = useState("");
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const [sending, setSending] = useState(false);
  const [confirming, setConfirming] = useState<"send" | "reschedule" | "assign" | null>(null);
  const [rescheduleAt, setRescheduleAt] = useState("");
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());

  const [recipientQuery, setRecipientQuery] = useState("");
  const forRecipient = entries.filter((entry) => matchesRecipient(entry, recipientQuery));
  const matching = forRecipient.filter(VIEW_MATCHES[view]);
  // Upcoming reads as a calendar: the next run first, then each later date in turn.
  const rows = sort !== "default"
    ? [...matching].sort(SORTERS[sort])
    : view === "upcoming"
    ? [...matching].sort((a, b) => Number(a.state === "later") - Number(b.state === "later")
      || (a.state === "later" ? String(a.dueAt).localeCompare(String(b.dueAt)) : 0))
    : matching;
  const lines = groupEmailSchedule(rows);
  const gridRows: GridRow[] = lines.flatMap((line): GridRow[] => {
    if (line.kind === "single") return [{ kind: "entry", entry: line.entry, child: false }];
    const open = expanded.has(line.group.key);
    return [
      { kind: "group", group: line.group, open },
      ...(open ? line.group.entries.map((entry): GridRow => ({ kind: "entry", entry, child: true })) : []),
    ];
  });
  const toggleGroup = (group: EmailScheduleGroup) => setExpanded((previous) => {
    const next = new Set(previous);
    if (next.has(group.key)) next.delete(group.key);
    else next.add(group.key);
    return next;
  });
  // A row can be picked to send it, to name its reviewer, or both.
  const isPickable = (entry: EmailScheduleEntry) => entry.selectable || entry.assignable;
  const pickedEntries = entries.filter((entry) => picked.has(entry.key) && entry.selectable);
  const pickedAssignable = entries.filter((entry) => picked.has(entry.key) && entry.assignable);
  const counts = (filter: ViewFilter) => forRecipient.filter(VIEW_MATCHES[filter]).length;
  const pickableRows = rows.filter(isPickable);
  const pickedInView = pickableRows.filter((entry) => picked.has(entry.key)).length;
  const allInViewPicked = pickableRows.length > 0 && pickedInView === pickableRows.length;
  const toggleAllInView = () => setPicked((previous) => {
    const next = new Set(previous);
    for (const entry of pickableRows) {
      if (allInViewPicked) next.delete(entry.key);
      else next.add(entry.key);
    }
    return next;
  });
  const rescheduleValid = !!rescheduleAt && !Number.isNaN(new Date(rescheduleAt).getTime()) && new Date(rescheduleAt).getTime() >= Date.now();
  const summaryPeople = new Set(entries.filter((e) => e.state === "next-summary").map((e) => e.recipientKey)).size;

  const toggle = (entry: EmailScheduleEntry) => setPicked((previous) => {
    const next = new Set(previous);
    if (next.has(entry.key)) next.delete(entry.key);
    else next.add(entry.key);
    return next;
  });

  const toggleGroupPick = (group: EmailScheduleGroup) => setPicked((previous) => {
    const next = new Set(previous);
    const pickable = group.entries.filter(isPickable);
    const all = pickable.length > 0 && pickable.every((entry) => next.has(entry.key));
    for (const entry of pickable) {
      if (all) next.delete(entry.key);
      else next.add(entry.key);
    }
    return next;
  });

  const run = async () => {
    setSending(true);
    try {
      if (confirming === "reschedule") await onRescheduleSelected(pickedEntries, rescheduleAt);
      else if (confirming === "assign") {
        await onAssignSelected(pickedAssignable, assignTo.trim());
        setAssignTo("");
      } else await onSendSelected(pickedEntries);
      setPicked(new Set());
    } finally {
      setSending(false);
      setConfirming(null);
    }
  };

  const chipSx = { height: 22, ...siType.subtext, fontWeight: 600 } as const;
  const columns: SapColumn<GridRow>[] = [
    {
      key: "pick",
      header: (
        <Checkbox
          size="small"
          checked={allInViewPicked}
          indeterminate={pickedInView > 0 && !allInViewPicked}
          disabled={pickableRows.length === 0 || sending}
          onChange={toggleAllInView}
          onClick={(event) => event.stopPropagation()}
          slotProps={{ input: { "aria-label": "Select every email in this view" } }}
          sx={{ p: 0.5 }}
        />
      ),
      width: 44,
      render: (row) => {
        if (row.kind === "group") {
          const pickable = row.group.entries.filter(isPickable);
          const count = pickable.filter((entry) => picked.has(entry.key)).length;
          return (
            <Checkbox
              size="small"
              checked={pickable.length > 0 && count === pickable.length}
              indeterminate={count > 0 && count < pickable.length}
              disabled={pickable.length === 0 || sending}
              onChange={() => toggleGroupPick(row.group)}
              onClick={(event) => event.stopPropagation()}
              slotProps={{ input: { "aria-label": `Select all ${row.group.entries.length} requests to ${row.group.recipient}` } }}
              sx={{ p: 0.5 }}
            />
          );
        }
        const { entry } = row;
        return (
          <Checkbox
            size="small"
            checked={picked.has(entry.key)}
            disabled={!isPickable(entry) || sending}
            onChange={() => toggle(entry)}
            onClick={(event) => event.stopPropagation()}
            slotProps={{ input: { "aria-label": `Select ${entry.formTitle} #${entry.itemId}` } }}
            sx={{ p: 0.5 }}
          />
        );
      },
    },
    {
      key: "state",
      header: "Status",
      nowrap: true,
      render: (row) => {
        if (row.kind === "group") {
          const tone = STATE_TONE[row.group.entries[0].state];
          return (
            <Box component="span" sx={{ display: "inline-flex", alignItems: "center", gap: 0.5 }}>
              <ChevronIcon
                aria-hidden
                sx={{ fontSize: 18, color: editorial.muted, transition: "transform .15s", transform: row.open ? "rotate(90deg)" : "none" }}
              />
              <Chip size="small" label={emailScheduleGroupLabel(row.group)} sx={{ ...chipSx, backgroundColor: tone.bg, color: tone.fg }} />
            </Box>
          );
        }
        const { entry } = row;
        if (row.child) {
          return (
            <Box component="span" sx={{ pl: 3, color: editorial.muted, ...siType.subtext }}>
              {emailScheduleChildLabel(entry)}
            </Box>
          );
        }
        return (
          <Chip
            size="small"
            label={emailScheduleLabel(entry)}
            sx={{ ...chipSx, backgroundColor: STATE_TONE[entry.state].bg, color: STATE_TONE[entry.state].fg }}
          />
        );
      },
    },
    {
      key: "to",
      header: "To",
      maxWidth: 240,
      render: (row) => row.kind === "group"
        ? row.group.recipient || "—"
        : row.entry.noReviewer
        ? <Box component="span" sx={{ color: editorial.error, fontWeight: 700 }}>No reviewer</Box>
        : <Box component="span" sx={row.child ? { color: editorial.muted } : undefined}>{row.entry.recipient || "—"}</Box>,
    },
    {
      key: "what",
      header: "Submission",
      maxWidth: 260,
      render: (row) => {
        if (row.kind === "group") {
          return (
            <Box component="span">
              <Box component="span" sx={{ fontWeight: 600, color: editorial.ink }}>{groupFormsText(row.group)}</Box>
              <Box component="span" sx={{ color: editorial.muted }}> · in one email</Box>
            </Box>
          );
        }
        const { entry } = row;
        return (
          <Box component="span">
            <Box component="span" sx={{ fontWeight: 600, color: editorial.navy }}>{entry.formTitle} #{entry.itemId}</Box>
            <Box component="span" sx={{ color: editorial.muted }}> · step {entry.layer}</Box>
            {entry.submittedBy && (
              <Box component="span" sx={{ display: "block", color: editorial.muted, ...siType.subtext }}>by {entry.submittedBy}</Box>
            )}
          </Box>
        );
      },
    },
    {
      key: "when",
      header: "When",
      nowrap: true,
      render: (row) => row.kind === "group"
        ? groupWhenText(row.group)
        : <Box component="span" sx={row.child ? { color: editorial.muted } : undefined}>{emailWhenText(row.entry)}</Box>,
    },
    {
      key: "open",
      header: "",
      nowrap: true,
      render: (row) => row.kind === "group" ? (
        <Button
          size="small"
          aria-expanded={row.open}
          onClick={(event) => { event.stopPropagation(); toggleGroup(row.group); }}
          sx={{ textTransform: "none", fontWeight: 700, minWidth: 0 }}
        >
          {row.open ? "Hide" : `Show ${row.group.entries.length}`}
        </Button>
      ) : (
        <Button size="small" onClick={(event) => { event.stopPropagation(); onOpen(row.entry); }} sx={{ textTransform: "none", fontWeight: 700, minWidth: 0 }}>
          Open
        </Button>
      ),
    },
  ];

  return (
    <SapPanel
      label="Email schedule"
      sx={{ minHeight: 0, flex: 1 }}
      header={
        <>
          <SapPanelTitle>Email schedule</SapPanelTitle>
          <Box component="span" sx={{ color: editorial.muted }}>
            Next run {formatWhen(nextDigestRunAt().toISOString())} · {counts("next")} email{counts("next") === 1 ? "" : "s"}
            {summaryPeople ? ` · ${summaryPeople} summar${summaryPeople === 1 ? "y" : "ies"}` : ""}
            {` · ${counts("upcoming")} in the next 3 months`}
          </Box>
          <Box sx={{ ml: "auto", display: "flex", alignItems: "center", gap: 1, flexWrap: "wrap" }}>
            <FormControl size="small" sx={{ minWidth: 190 }}>
              <InputLabel id="email-schedule-view">Show</InputLabel>
              <Select
                labelId="email-schedule-view"
                label="Show"
                value={view}
                onChange={(event) => setView(event.target.value as ViewFilter)}
              >
                {(Object.keys(VIEW_LABELS) as ViewFilter[]).map((key) => (
                  <MenuItem key={key} value={key}>{VIEW_LABELS[key]} ({counts(key)})</MenuItem>
                ))}
              </Select>
            </FormControl>
            <TextField
              size="small"
              type="search"
              label="Recipient"
              placeholder="Address or part of it"
              value={recipientQuery}
              onChange={(event) => setRecipientQuery(event.target.value)}
              slotProps={{ inputLabel: { shrink: true } }}
              sx={{ width: 210 }}
            />
            <FormControl size="small" sx={{ minWidth: 150 }}>
              <InputLabel id="email-schedule-sort">Sort by</InputLabel>
              <Select
                labelId="email-schedule-sort"
                label="Sort by"
                value={sort}
                onChange={(event) => setSort(event.target.value as SortKey)}
              >
                {(Object.keys(SORT_LABELS) as SortKey[]).map((key) => (
                  <MenuItem key={key} value={key}>{SORT_LABELS[key]}</MenuItem>
                ))}
              </Select>
            </FormControl>
            {confirming ? (
              <>
                <Typography sx={{ ...siType.subtext, color: editorial.ink }}>
                  {confirming === "reschedule"
                    ? `Move ${pickedEntries.length} to ${formatWhen(new Date(rescheduleAt).toISOString())}?`
                    : confirming === "assign"
                    ? `Make ${assignTo.trim()} the reviewer of ${pickedAssignable.length}?`
                    : `Send ${pickedEntries.length} now?`}
                </Typography>
                <Button size="small" disabled={sending} onClick={() => setConfirming(null)} sx={{ textTransform: "none", fontWeight: 700 }}>
                  Cancel
                </Button>
                <Button
                  size="small"
                  variant="contained"
                  disabled={sending}
                  onClick={() => void run()}
                  sx={{ textTransform: "none", fontWeight: 700, borderRadius: `${si.radius}px` }}
                >
                  {confirming === "reschedule" ? (sending ? "Saving…" : "Yes, reschedule")
                    : confirming === "assign" ? (sending ? "Saving…" : "Yes, set reviewer")
                    : (sending ? "Sending…" : "Yes, send")}
                </Button>
              </>
            ) : (
              <>
              <TextField
                size="small"
                type="email"
                label="Reviewer email"
                value={assignTo}
                onChange={(event) => setAssignTo(event.target.value)}
                slotProps={{ inputLabel: { shrink: true } }}
                sx={{ width: 230 }}
              />
              <Button
                size="small"
                variant="outlined"
                startIcon={<AssignIcon />}
                disabled={pickedAssignable.length === 0 || !EMAIL_RE.test(assignTo.trim())}
                onClick={() => setConfirming("assign")}
                sx={{ textTransform: "none", fontWeight: 700, borderRadius: `${si.radius}px` }}
              >
                Set reviewer{pickedAssignable.length ? ` (${pickedAssignable.length})` : ""}
              </Button>
              <TextField
                size="small"
                type="datetime-local"
                label="New date and time"
                value={rescheduleAt}
                onChange={(event) => setRescheduleAt(event.target.value)}
                slotProps={{ inputLabel: { shrink: true } }}
                sx={{ width: 220 }}
              />
              <Button
                size="small"
                variant="outlined"
                startIcon={<ScheduleIcon />}
                disabled={pickedEntries.length === 0 || !rescheduleValid}
                onClick={() => setConfirming("reschedule")}
                sx={{ textTransform: "none", fontWeight: 700, borderRadius: `${si.radius}px` }}
              >
                Reschedule selected{pickedEntries.length ? ` (${pickedEntries.length})` : ""}
              </Button>
              <Button
                size="small"
                variant="contained"
                startIcon={<SendIcon />}
                disabled={pickedEntries.length === 0}
                onClick={() => setConfirming("send")}
                sx={{ textTransform: "none", fontWeight: 700, borderRadius: `${si.radius}px` }}
              >
                Send selected now{pickedEntries.length ? ` (${pickedEntries.length})` : ""}
              </Button>
              </>
            )}
          </Box>
        </>
      }
      status={
        <span>
          A summary row stands for one email carrying several requests; click it to see them. Picked emails for the same person go as one summary; the rest go on their own. Reschedule moves every picked email to the date and time you choose (your local time). Set reviewer names one person for every picked step, as Reconfigure does; the email keeps its date. To send one alone, resend, or change who it goes to, open the submission.
        </span>
      }
    >
      <Box sx={{ overflow: "auto", flex: 1, minHeight: 0 }}>
        <SapGrid
          label="Email schedule"
          columns={columns}
          rows={gridRows}
          getKey={(row) => row.kind === "group" ? row.group.key : `${row.child ? "in::" : ""}${row.entry.key}`}
          onSelect={(row) => { if (row.kind === "group") toggleGroup(row.group); }}
          onOpen={(row) => { if (row.kind === "entry") onOpen(row.entry); }}
          pageResetKey={`${view}:${recipientQuery}:${lines.length}:${lines[0] ? (lines[0].kind === "group" ? lines[0].group.key : lines[0].entry.key) : ""}`}
          getRowSx={(row) => row.kind === "entry" && row.child ? { backgroundColor: editorial.skySoft } : undefined}
          emptyText={recipientQuery.trim() ? `No email in this view goes to "${recipientQuery.trim()}".` : view === "attention" ? "Nothing has failed." : view === "noreviewer" ? "Every scheduled email has someone to go to." : "Nothing here among the loaded submissions."}
          minWidth={900}
          pageSize={25}
        />
      </Box>
    </SapPanel>
  );
}
