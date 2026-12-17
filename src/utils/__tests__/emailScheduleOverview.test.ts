import { describe, expect, it } from "vitest";

import {
  compileEmailSchedule,
  emailScheduleGroupLabel,
  emailScheduleLabel,
  groupEmailSchedule,
  isUpcoming,
  sendingRunAt,
  type EmailScheduleRow,
} from "../emailScheduleOverview";

const NOW = new Date("2026-10-15T06:00:00.000Z"); // next run: 2026-10-16T00:00Z

function row(itemId: number, entry: Record<string, unknown>, extra: Partial<EmailScheduleRow> = {}): EmailScheduleRow {
  const layer = Number(entry.layer ?? 2);
  return {
    formTitle: "Training Evaluation",
    itemId,
    submittedBy: `t${itemId}@pmw-group.com`,
    currentLayer: layer,
    isTest: false,
    scheduleRaw: JSON.stringify({
      [layer]: {
        layer, recipient: "hod@pmw-group.com", dueAt: "2026-10-15T00:00:00.000Z", status: "scheduled",
        updatedAt: "2026-10-01T00:00:00.000Z", layerType: "evaluation",
        reviewLink: `https://pmw-hrform.vercel.app/eval/training-evaluation/${itemId}/${layer}`,
        ...entry,
      },
    }),
    logRaw: "",
    ...extra,
  };
}

describe("compileEmailSchedule", () => {
  it("puts two due to one person into one summary, and a lone one on its own", () => {
    const entries = compileEmailSchedule([
      row(1, {}),
      row(2, { recipient: "HOD@pmw-group.com", heldForSummary: true }),
      row(3, { recipient: "other@pmw-group.com" }),
    ], NOW);
    const byId = Object.fromEntries(entries.map((e) => [e.itemId, e]));
    expect(byId[1].state).toBe("next-summary");
    expect(byId[1].summarySize).toBe(2);
    expect(emailScheduleLabel(byId[2])).toBe("Held for next summary · 2 requests");
    expect(byId[3].state).toBe("next-alone");
  });

  it("never bundles public links or test runs", () => {
    const entries = compileEmailSchedule([
      row(1, { reviewLink: "https://pmw-hrform.vercel.app/eval/tok?item=1&k=x" }),
      row(2, {}, { isTest: true }),
      row(3, {}),
    ], NOW);
    expect(entries.every((e) => e.state === "next-alone")).toBe(true);
  });

  it("separates later, failed, stopped and sent", () => {
    const entries = compileEmailSchedule([
      row(1, { dueAt: "2027-01-10T00:00:00.000Z" }),
      row(2, { status: "failed", attempts: 2 }),
      row(3, { status: "failed", attempts: 5 }),
      row(4, { status: "sent" }, {
        logRaw: JSON.stringify({ 2: { status: "sent", recipient: "hod@pmw-group.com", attempts: 1, lastAttemptAt: "2026-10-14T00:00:01.000Z", sentAt: "2026-10-14T00:00:01.000Z", via: "summary", summarySize: 6 } }),
      }),
      row(5, { status: "sent" }),
    ], NOW);
    const byId = Object.fromEntries(entries.map((e) => [e.itemId, e]));
    expect(byId[1].state).toBe("later");
    expect(byId[2].state).toBe("failed");
    expect(byId[3].state).toBe("stopped");
    expect(emailScheduleLabel(byId[4])).toBe("Sent in a summary of 6");
    expect(byId[4].selectable).toBe(false);
    expect(byId[5].state).toBe("sent-alone");
    expect(entries[0].state).toBe("failed");
  });

  describe("routing holds", () => {
    const checks = (outcomes: string[]) => JSON.stringify({
      checks: outcomes.map((outcome, index) => ({
        at: `2026-10-1${index}T00:00:00.000Z`, layer: 2, trigger: "daily-run", outcome, saved: [], routed: [],
      })),
    });
    const parked = { layerStatuses: { 2: "Needs Routing" } };

    it("holds a parked step whatever its latest check says, and it cannot be picked", () => {
      const entries = compileEmailSchedule([
        row(1, {}, { ...parked, assignmentRaw: checks(["held-no-routing", "not-checkable"]) }),
        row(2, {}, parked),
        row(3, { dueAt: "2027-01-10T00:00:00.000Z" }, { ...parked, assignmentRaw: checks(["held-no-routing"]) }),
        row(4, { status: "sent" }, parked),
      ], NOW);
      const byId = Object.fromEntries(entries.map((e) => [e.itemId, e]));
      for (const id of [1, 2, 3]) {
        expect(byId[id]).toMatchObject({ state: "held", heldOutcome: "held-no-routing", selectable: false });
      }
      expect(emailScheduleLabel(byId[1])).toBe("On hold: routing has no answer");
      expect(entries[0].state).toBe("held");
      expect(byId[4].state).toBe("sent-alone");
    });

    it("releases a no-routing hold once the step is no longer parked, whatever the log still says", () => {
      const [entry] = compileEmailSchedule([
        row(1, { dueAt: "2027-01-10T00:00:00.000Z" }, { layerStatuses: { 2: "Pending" }, assignmentRaw: checks(["held-no-routing"]) }),
      ], NOW);
      expect(entry).toMatchObject({ state: "later", selectable: true });
    });

    it("holds a failed check until it retries, but lets the admin retry it by hand", () => {
      const entries = compileEmailSchedule([
        row(1, {}, { assignmentRaw: checks(["match", "held-check-failed"]) }),
        row(2, {}, { assignmentRaw: checks(["held-check-failed", "corrected"]) }),
        row(3, {}, { assignmentRaw: checks(["held-check-failed"]).replace('"layer":2', '"layer":1') }),
      ], NOW);
      const byId = Object.fromEntries(entries.map((e) => [e.itemId, e]));
      expect(byId[1]).toMatchObject({ state: "held", heldOutcome: "held-check-failed", selectable: true });
      expect(emailScheduleLabel(byId[1])).toBe("On hold: could not check, will retry");
      expect(byId[2].state).not.toBe("held");
      expect(byId[3].state).not.toBe("held");
    });

    it("leaves a held entry out of its recipient's summary", () => {
      const entries = compileEmailSchedule([
        row(1, {}, parked),
        row(2, {}),
      ], NOW);
      const byId = Object.fromEntries(entries.map((e) => [e.itemId, e]));
      expect(byId[1].state).toBe("held");
      expect(byId[2].state).toBe("next-alone");
    });
  });

  it("marks a step with nobody to send to as having no reviewer, and any unsent step as assignable", () => {
    const entries = compileEmailSchedule([
      row(1, { recipient: "" }),
      row(2, { recipient: "not an address", dueAt: "2027-01-10T00:00:00.000Z" }),
      row(3, {}, { layerStatuses: { 2: "Needs Routing" } }),
      row(4, {}),
      row(5, { recipient: "", status: "sent" }),
    ], NOW);
    const byId = Object.fromEntries(entries.map((e) => [e.itemId, e]));
    for (const id of [1, 2, 3]) expect(byId[id]).toMatchObject({ noReviewer: true, assignable: true });
    expect(byId[4]).toMatchObject({ noReviewer: false, assignable: true });
    expect(byId[5]).toMatchObject({ noReviewer: false, assignable: false });
  });

  it("drops an unsent schedule for a step the submission has moved past", () => {
    expect(compileEmailSchedule([row(1, {}, { currentLayer: 3 })], NOW)).toHaveLength(0);
  });
});

describe("isUpcoming", () => {
  it("covers the next run and anything due within three months, not beyond or already sent", () => {
    const entries = compileEmailSchedule([
      row(1, {}),
      row(2, { dueAt: "2026-12-01T00:00:00.000Z" }),
      row(3, { dueAt: "2027-01-15T09:00:00.000Z" }),
      row(4, { dueAt: "2027-01-17T00:00:00.000Z" }),
      row(5, { status: "sent" }),
    ], NOW);
    const upcoming = Object.fromEntries(entries.map((e) => [e.itemId, isUpcoming(e, NOW)]));
    expect(upcoming).toEqual({ 1: true, 2: true, 3: true, 4: false, 5: false });
  });
});

describe("groupEmailSchedule", () => {
  it("folds one person's next-run summary into one line, placed where its first request stood", () => {
    const entries = compileEmailSchedule([
      row(1, {}),
      row(2, {}),
      row(3, {}),
      row(4, { recipient: "other@pmw-group.com" }),
    ], NOW);
    const lines = groupEmailSchedule(entries, NOW);
    expect(lines).toHaveLength(2);
    const group = lines.find((line) => line.kind === "group");
    expect(group?.kind === "group" && group.group.entries.map((e) => e.itemId)).toEqual([1, 2, 3]);
    expect(group?.kind === "group" && emailScheduleGroupLabel(group.group)).toBe("1 summary · 3 requests");
    expect(group?.kind === "group" && group.group.at).toBe("2026-10-16T00:00:00.000Z");
    expect(lines.find((line) => line.kind === "single")?.kind === "single").toBe(true);
  });

  it("groups later emails that the same run sends to the same person, and only those", () => {
    const entries = compileEmailSchedule([
      row(1, { dueAt: "2027-01-10T00:00:00.000Z" }),
      row(2, { dueAt: "2027-01-09T05:00:00.000Z" }),
      row(3, { dueAt: "2027-01-11T00:00:00.000Z" }),
      row(4, { dueAt: "2027-01-10T00:00:00.000Z", reviewLink: "https://pmw-hrform.vercel.app/eval/tok?item=4&k=x" }),
      row(5, { dueAt: "2027-01-10T00:00:00.000Z" }, { isTest: true }),
    ], NOW);
    const lines = groupEmailSchedule(entries, NOW);
    const groups = lines.filter((line) => line.kind === "group");
    expect(groups).toHaveLength(1);
    expect(groups[0].kind === "group" && groups[0].group.entries.map((e) => e.itemId).sort()).toEqual([1, 2]);
    expect(lines.filter((line) => line.kind === "single")).toHaveLength(3);
  });

  it("groups a sent summary by person and minute, never failed or lone emails", () => {
    const sent = (itemId: number, sentAt: string) => row(itemId, { status: "sent" }, {
      logRaw: JSON.stringify({ 2: { status: "sent", recipient: "hod@pmw-group.com", attempts: 1, lastAttemptAt: sentAt, sentAt, via: "summary", summarySize: 2 } }),
    });
    const entries = compileEmailSchedule([
      sent(1, "2026-10-14T00:00:01.000Z"),
      sent(2, "2026-10-14T00:00:09.000Z"),
      sent(3, "2026-10-13T00:00:01.000Z"),
      row(4, { status: "failed" }),
      row(5, { status: "failed" }),
    ], NOW);
    const groups = groupEmailSchedule(entries, NOW).filter((line) => line.kind === "group");
    expect(groups).toHaveLength(1);
    expect(groups[0].kind === "group" && emailScheduleGroupLabel(groups[0].group)).toBe("Sent as 1 summary · 2 requests");
  });

  it("finds the run that sends an email", () => {
    expect(sendingRunAt("2027-01-10T00:00:00.000Z")?.toISOString()).toBe("2027-01-10T00:00:00.000Z");
    expect(sendingRunAt("2027-01-10T00:00:01.000Z")?.toISOString()).toBe("2027-01-11T00:00:00.000Z");
    expect(sendingRunAt("nonsense")).toBeNull();
  });
});

describe("matchesRecipient", () => {
  it("matches part of any address, ignoring case, and everything when blank", async () => {
    const { matchesRecipient } = await import("../emailScheduleOverview");
    const entry = { recipient: "Ali@pmw.com; wrong.addr@pmw.con" };
    expect(matchesRecipient(entry, "")).toBe(true);
    expect(matchesRecipient(entry, " WRONG.ADDR ")).toBe(true);
    expect(matchesRecipient(entry, "ali@")).toBe(true);
    expect(matchesRecipient(entry, "siti")).toBe(false);
    expect(matchesRecipient({ recipient: "" }, "a")).toBe(false);
  });
});
