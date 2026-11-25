import { describe, expect, it } from "vitest";
import { compileUnansweredRequests, type UnansweredSource } from "../unansweredRequests";

const now = new Date("2026-11-24T04:00:00Z");
const log = (sentAt: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ "2": { status: "sent", recipient: "hod@x.com", attempts: 1, lastAttemptAt: sentAt, sentAt, ...extra } });

const base: UnansweredSource = {
  formTitle: "Training Evaluation Form", itemId: 1, submittedBy: "a@x.com", submittedAt: "2026-10-01",
  isOpen: true, isTest: false, currentLayer: 2, currentLayerStatus: "In Review", logRaw: log("2026-11-10T02:00:00Z"),
};

describe("compileUnansweredRequests", () => {
  it("lists a step emailed 10+ days ago with no decision", () => {
    const [entry] = compileUnansweredRequests([{ ...base, logRaw: log("2026-11-10T02:00:00Z", { reminders: 2 }) }], now);
    expect(entry).toMatchObject({ layer: 2, recipient: "hod@x.com", daysWaiting: 14, reminders: 2 });
  });
  it("leaves out a step emailed 9 days ago", () => {
    expect(compileUnansweredRequests([{ ...base, logRaw: log("2026-11-15T02:00:00Z") }], now)).toEqual([]);
  });
  it("leaves out decided, parked, closed, test and never-emailed steps", () => {
    expect(compileUnansweredRequests([
      { ...base, currentLayerStatus: "Approved" },
      { ...base, currentLayerStatus: "Needs Routing" },
      { ...base, currentLayerStatus: "Manual Approval Required" },
      { ...base, isOpen: false },
      { ...base, isTest: true },
      { ...base, logRaw: "" },
      { ...base, logRaw: JSON.stringify({ "2": { status: "failed", lastAttemptAt: "2026-11-01T00:00:00Z" } }) },
    ], now)).toEqual([]);
  });
  it("sorts longest waiting first", () => {
    const rows = compileUnansweredRequests([
      { ...base, itemId: 1, logRaw: log("2026-11-12T02:00:00Z") },
      { ...base, itemId: 2, logRaw: log("2026-10-01T02:00:00Z") },
    ], now);
    expect(rows.map((row) => row.itemId)).toEqual([2, 1]);
  });
});
