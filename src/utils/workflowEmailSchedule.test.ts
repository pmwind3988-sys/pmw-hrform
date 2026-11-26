import { describe, expect, it } from "vitest";
import {
  getScheduledWorkflowEmail,
  isValidFutureScheduleDate,
  rescheduleWorkflowEmail,
  resolveEvaluationEmailDueAt,
  setScheduledWorkflowEmail,
  updateScheduledWorkflowEmailRecipient,
} from "./workflowEmailSchedule";

describe("evaluation email scheduling", () => {
  it("schedules three calendar months after the layer becomes active", () => {
    expect(resolveEvaluationEmailDueAt(
      { mode: "three_months" },
      new Date("2026-01-31T08:00:00.000Z"),
    )).toBe("2026-04-30T08:00:00.000Z");
  });

  it("schedules a configured number of days after the layer becomes active", () => {
    expect(resolveEvaluationEmailDueAt(
      { mode: "custom_days", customDays: 45 },
      new Date("2026-06-24T08:00:00.000Z"),
    )).toBe("2026-08-08T08:00:00.000Z");
  });

  it("stores and retrieves a per-item layer schedule", () => {
    const raw = setScheduledWorkflowEmail("", {
      layer: 2,
      recipient: "hod@example.com",
      dueAt: "2026-09-24T08:00:00.000Z",
      status: "scheduled",
      updatedAt: "2026-06-24T08:00:00.000Z",
    });

    expect(getScheduledWorkflowEmail(JSON.stringify(raw), 2)).toMatchObject({
      status: "scheduled",
      recipient: "hod@example.com",
      dueAt: "2026-09-24T08:00:00.000Z",
    });
  });

  it("rejects a custom per-item date in the past", () => {
    const now = new Date("2026-06-24T08:00:00.000Z");
    expect(isValidFutureScheduleDate("2026-06-24T07:59:00.000Z", now)).toBe(false);
    expect(isValidFutureScheduleDate("2026-06-24T08:00:00.000Z", now)).toBe(true);
  });

  it("updates the recipient of an existing schedule without changing its due date", () => {
    const existing = setScheduledWorkflowEmail("", {
      layer: 2,
      recipient: "old@pmw.com",
      dueAt: "2026-09-24T08:00:00.000Z",
      status: "scheduled",
      updatedAt: "2026-06-24T08:00:00.000Z",
    });

    const updated = updateScheduledWorkflowEmailRecipient(
      existing,
      2,
      "new@pmw.com",
      "2026-06-25T08:00:00.000Z",
    );

    expect(getScheduledWorkflowEmail(updated, 2)).toMatchObject({
      recipient: "new@pmw.com",
      dueAt: "2026-09-24T08:00:00.000Z",
      status: "scheduled",
      updatedAt: "2026-06-25T08:00:00.000Z",
    });
  });
});

describe("rescheduleWorkflowEmail", () => {
  const base = { layer: 2, recipient: "hod@pmw-group.com", dueAt: "2026-12-01T00:00:00.000Z", updatedAt: "x" };
  it("moves the date and restarts a failed entry", () => {
    const raw = JSON.stringify({ 2: { ...base, status: "failed", attempts: 5, heldForSummary: true } });
    const moved = rescheduleWorkflowEmail(raw, 2, "2027-01-05T01:00:00.000Z", "now");
    expect(moved?.["2"]).toMatchObject({ recipient: "hod@pmw-group.com", dueAt: "2027-01-05T01:00:00.000Z", status: "scheduled", attempts: 0 });
    expect(moved?.["2"].heldForSummary).toBeUndefined();
  });
  it("leaves a sent email or a missing step alone", () => {
    expect(rescheduleWorkflowEmail(JSON.stringify({ 2: { ...base, status: "sent" } }), 2, "2027-01-05T01:00:00.000Z", "now")).toBeNull();
    expect(rescheduleWorkflowEmail("", 2, "2027-01-05T01:00:00.000Z", "now")).toBeNull();
  });
});
