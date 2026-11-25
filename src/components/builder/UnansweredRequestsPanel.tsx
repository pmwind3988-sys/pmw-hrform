import { useState } from "react";
import { Box, Button, Checkbox, Chip, Typography } from "@mui/material";
import { SendOutlined as SendIcon } from "@mui/icons-material";

import SapPanel, { SapPanelTitle } from "../sap/SapPanel";
import SapGrid, { type SapColumn } from "../sap/SapGrid";
import { editorial, si, siType } from "../../theme/editorial";
import { UNANSWERED_AFTER_DAYS, type UnansweredRequest } from "../../utils/unansweredRequests";
import { formatWhen } from "./emailScheduleDisplay";

/**
 * All Submissions → Not answered.
 *
 * Every approval or evaluation step whose request email went out
 * UNANSWERED_AFTER_DAYS or more days ago and still has no decision. Reminders
 * have run out by then, so this is HR's chase list: resend the request (ticked
 * rows or one at a time), or change who it goes to. Changing opens the
 * submission's own "Reconfigure" controls, so the usual rules apply there
 * (completed steps locked, the whole actor set replaced, the email re-sent).
 */
export default function UnansweredRequestsPanel({
  entries,
  progress,
  onResend,
  onChangeReviewer,
}: {
  entries: UnansweredRequest[];
  /** e.g. "Sending 2 of 5", while a resend runs. */
  progress: string;
  onResend: (entries: UnansweredRequest[]) => Promise<void>;
  onChangeReviewer: (entry: UnansweredRequest) => void;
}) {
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const [confirming, setConfirming] = useState<UnansweredRequest[] | null>(null);
  const busy = Boolean(progress);

  const pickedEntries = entries.filter((entry) => picked.has(entry.key));
  const allPicked = entries.length > 0 && pickedEntries.length === entries.length;

  const toggle = (key: string) => setPicked((previous) => {
    const next = new Set(previous);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  });

  const resend = async (targets: UnansweredRequest[]) => {
    setConfirming(null);
    await onResend(targets);
    setPicked(new Set());
  };

  const columns: SapColumn<UnansweredRequest>[] = [
    {
      key: "pick",
      header: (
        <Checkbox
          size="small"
          checked={allPicked}
          indeterminate={pickedEntries.length > 0 && !allPicked}
          disabled={busy || entries.length === 0}
          onChange={() => setPicked(allPicked ? new Set() : new Set(entries.map((entry) => entry.key)))}
          slotProps={{ input: { "aria-label": "Select all" } }}
          sx={{ p: 0.5 }}
        />
      ),
      width: 44,
      render: (entry) => (
        <Checkbox
          size="small"
          checked={picked.has(entry.key)}
          disabled={busy}
          onChange={() => toggle(entry.key)}
          onClick={(event) => event.stopPropagation()}
          slotProps={{ input: { "aria-label": `Select ${entry.formTitle} #${entry.itemId}` } }}
          sx={{ p: 0.5 }}
        />
      ),
    },
    {
      key: "overdue",
      header: "Overdue",
      nowrap: true,
      render: (entry) => (
        <Chip
          size="small"
          label={`${entry.daysWaiting} days`}
          sx={{ height: 22, ...siType.subtext, fontWeight: 700, backgroundColor: "#FDE7E9", color: "#A4262C" }}
        />
      ),
    },
    {
      key: "what",
      header: "Submission",
      maxWidth: 280,
      render: (entry) => (
        <Box component="span">
          <Box component="span" sx={{ fontWeight: 600, color: editorial.navy }}>{entry.formTitle} #{entry.itemId}</Box>
          <Box component="span" sx={{ color: editorial.muted }}> · step {entry.layer}</Box>
        </Box>
      ),
    },
    { key: "by", header: "Submitted by", maxWidth: 200, hideOnNarrow: true, render: (entry) => entry.submittedBy || "—" },
    { key: "to", header: "Waiting on", maxWidth: 240, render: (entry) => entry.recipient || "—" },
    { key: "sent", header: "Email sent", nowrap: true, render: (entry) => formatWhen(entry.sentAt) },
    { key: "reminders", header: "Reminders", nowrap: true, align: "right", hideOnNarrow: true, render: (entry) => entry.reminders },
    {
      key: "actions",
      header: "",
      nowrap: true,
      render: (entry) => (
        <Box sx={{ display: "flex", gap: 0.5 }}>
          <Button
            size="small"
            disabled={busy}
            onClick={(event) => { event.stopPropagation(); setConfirming([entry]); }}
            sx={{ textTransform: "none", fontWeight: 700, minWidth: 0 }}
          >
            Resend
          </Button>
          <Button
            size="small"
            disabled={busy}
            onClick={(event) => { event.stopPropagation(); onChangeReviewer(entry); }}
            sx={{ textTransform: "none", fontWeight: 700, minWidth: 0 }}
          >
            Change reviewer
          </Button>
        </Box>
      ),
    },
  ];

  return (
    <SapPanel
      label="Not answered"
      sx={{ minHeight: 0, flex: 1 }}
      header={
        <>
          <SapPanelTitle>Not answered</SapPanelTitle>
          <Box component="span" sx={{ color: editorial.muted }}>
            {entries.length} request{entries.length === 1 ? "" : "s"} emailed {UNANSWERED_AFTER_DAYS}+ days ago with no decision
          </Box>
          <Box sx={{ ml: "auto", display: "flex", alignItems: "center", gap: 1, flexWrap: "wrap" }}>
            {progress ? (
              <Typography sx={{ ...siType.subtext, color: editorial.ink }}>{progress}…</Typography>
            ) : confirming ? (
              <>
                <Typography sx={{ ...siType.subtext, color: editorial.ink }}>
                  {confirming.length === 1
                    ? `Resend to ${confirming[0].recipient || "the reviewer"}?`
                    : `Resend ${confirming.length} requests?`}
                </Typography>
                <Button size="small" onClick={() => setConfirming(null)} sx={{ textTransform: "none", fontWeight: 700 }}>
                  Cancel
                </Button>
                <Button
                  size="small"
                  variant="contained"
                  onClick={() => void resend(confirming)}
                  sx={{ textTransform: "none", fontWeight: 700, borderRadius: `${si.radius}px` }}
                >
                  Yes, resend
                </Button>
              </>
            ) : (
              <Button
                size="small"
                variant="contained"
                startIcon={<SendIcon />}
                disabled={pickedEntries.length === 0}
                onClick={() => setConfirming(pickedEntries)}
                sx={{ textTransform: "none", fontWeight: 700, borderRadius: `${si.radius}px` }}
              >
                Resend selected{pickedEntries.length ? ` (${pickedEntries.length})` : ""}
              </Button>
            )}
          </Box>
        </>
      }
      status={
        <span>
          Resend sends the same request again to the same people, with the link they already hold. Change reviewer opens the submission, where the step can be given to someone else.
        </span>
      }
    >
      <Box sx={{ overflow: "auto", flex: 1, minHeight: 0 }}>
        <SapGrid
          label="Not answered"
          columns={columns}
          rows={entries}
          getKey={(entry) => entry.key}
          emptyText={`Nothing among the loaded submissions has waited ${UNANSWERED_AFTER_DAYS} days or more.`}
          minWidth={960}
          pageSize={25}
        />
      </Box>
    </SapPanel>
  );
}
