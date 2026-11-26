import { useState } from "react";
import { Box, Button, Checkbox, Chip, FormControl, InputLabel, MenuItem, Select, TextField, Typography } from "@mui/material";
import { EventOutlined as ScheduleIcon, SendOutlined as SendIcon } from "@mui/icons-material";

import SapPanel, { SapPanelTitle } from "../sap/SapPanel";
import SapGrid, { type SapColumn } from "../sap/SapGrid";
import { editorial, si, siType } from "../../theme/editorial";
import {
  emailScheduleLabel,
  isUpcoming,
  nextDigestRunAt,
  type EmailScheduleEntry,
} from "../../utils/emailScheduleOverview";
import { emailWhenText, formatWhen, STATE_TONE } from "./emailScheduleDisplay";

type ViewFilter = "upcoming" | "attention" | "next" | "later" | "sent" | "all";

const VIEW_MATCHES: Record<ViewFilter, (entry: EmailScheduleEntry) => boolean> = {
  upcoming: (entry) => isUpcoming(entry),
  attention: (entry) => entry.state === "held" || entry.state === "failed" || entry.state === "stopped",
  next: (entry) => entry.state === "next-summary" || entry.state === "next-alone",
  later: (entry) => entry.state === "later" && !isUpcoming(entry),
  sent: (entry) => entry.state === "sent-summary" || entry.state === "sent-alone",
  all: () => true,
};

const VIEW_LABELS: Record<ViewFilter, string> = {
  upcoming: "Next 3 months",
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
 */
export default function EmailSchedulePanel({
  entries,
  onOpen,
  onSendSelected,
  onRescheduleSelected,
}: {
  entries: EmailScheduleEntry[];
  onOpen: (entry: EmailScheduleEntry) => void;
  onSendSelected: (entries: EmailScheduleEntry[]) => Promise<void>;
  /** `dueAtLocal` is the picker's value, a local `YYYY-MM-DDTHH:mm`. */
  onRescheduleSelected: (entries: EmailScheduleEntry[], dueAtLocal: string) => Promise<void>;
}) {
  const [view, setView] = useState<ViewFilter>("upcoming");
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const [sending, setSending] = useState(false);
  const [confirming, setConfirming] = useState<"send" | "reschedule" | null>(null);
  const [rescheduleAt, setRescheduleAt] = useState("");

  const matching = entries.filter(VIEW_MATCHES[view]);
  // Upcoming reads as a calendar: the next run first, then each later date in turn.
  const rows = view === "upcoming"
    ? [...matching].sort((a, b) => Number(a.state === "later") - Number(b.state === "later")
      || (a.state === "later" ? String(a.dueAt).localeCompare(String(b.dueAt)) : 0))
    : matching;
  const pickedEntries = entries.filter((entry) => picked.has(entry.key) && entry.selectable);
  const counts = (filter: ViewFilter) => entries.filter(VIEW_MATCHES[filter]).length;
  const pickableRows = rows.filter((entry) => entry.selectable);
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

  const run = async () => {
    setSending(true);
    try {
      if (confirming === "reschedule") await onRescheduleSelected(pickedEntries, rescheduleAt);
      else await onSendSelected(pickedEntries);
      setPicked(new Set());
    } finally {
      setSending(false);
      setConfirming(null);
    }
  };

  const columns: SapColumn<EmailScheduleEntry>[] = [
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
      render: (entry) => (
        <Checkbox
          size="small"
          checked={picked.has(entry.key)}
          disabled={!entry.selectable || sending}
          onChange={() => toggle(entry)}
          onClick={(event) => event.stopPropagation()}
          slotProps={{ input: { "aria-label": `Select ${entry.formTitle} #${entry.itemId}` } }}
          sx={{ p: 0.5 }}
        />
      ),
    },
    {
      key: "state",
      header: "Status",
      nowrap: true,
      render: (entry) => (
        <Chip
          size="small"
          label={emailScheduleLabel(entry)}
          sx={{ height: 22, ...siType.subtext, fontWeight: 600, backgroundColor: STATE_TONE[entry.state].bg, color: STATE_TONE[entry.state].fg }}
        />
      ),
    },
    { key: "to", header: "To", maxWidth: 240, render: (entry) => entry.recipient || "—" },
    {
      key: "what",
      header: "Submission",
      maxWidth: 260,
      render: (entry) => (
        <Box component="span">
          <Box component="span" sx={{ fontWeight: 600, color: editorial.navy }}>{entry.formTitle} #{entry.itemId}</Box>
          <Box component="span" sx={{ color: editorial.muted }}> · step {entry.layer}</Box>
        </Box>
      ),
    },
    {
      key: "when",
      header: "When",
      nowrap: true,
      render: emailWhenText,
    },
    {
      key: "open",
      header: "",
      nowrap: true,
      render: (entry) => (
        <Button size="small" onClick={(event) => { event.stopPropagation(); onOpen(entry); }} sx={{ textTransform: "none", fontWeight: 700, minWidth: 0 }}>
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
            {confirming ? (
              <>
                <Typography sx={{ ...siType.subtext, color: editorial.ink }}>
                  {confirming === "reschedule"
                    ? `Move ${pickedEntries.length} to ${formatWhen(new Date(rescheduleAt).toISOString())}?`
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
                  {confirming === "reschedule" ? (sending ? "Saving…" : "Yes, reschedule") : (sending ? "Sending…" : "Yes, send")}
                </Button>
              </>
            ) : (
              <>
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
          Picked emails for the same person go as one summary; the rest go on their own. Reschedule moves every picked email to the date and time you choose (your local time). To send one alone, resend, or change who it goes to, open the submission.
        </span>
      }
    >
      <Box sx={{ overflow: "auto", flex: 1, minHeight: 0 }}>
        <SapGrid
          label="Email schedule"
          columns={columns}
          rows={rows}
          getKey={(entry) => entry.key}
          onOpen={onOpen}
          emptyText={view === "attention" ? "Nothing has failed." : "Nothing here among the loaded submissions."}
          minWidth={900}
          pageSize={25}
        />
      </Box>
    </SapPanel>
  );
}
