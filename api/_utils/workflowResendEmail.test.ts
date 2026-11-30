import { describe, expect, it } from "vitest";

import { formatEmailDate, renderActionRequestEmail } from "./workflowEmailTemplate.js";
import { buildResendSummaryEmail } from "./workflowResend.js";
import { buildWorkflowDigestEmail } from "./workflowDigest.js";

const request = {
  formTitle: "Training Evaluation Form",
  submittedBy: "trainee@pmw-group.com",
  responseItemId: 31,
  layer: 2,
  totalLayers: 2,
  layerType: "evaluation" as const,
  reviewLink: "https://pmw-hrform.vercel.app/eval/training-evaluation-form/31/2",
  referenceNo: "TE-141126-0031",
  applicantName: "Nur Aisyah",
  trainingTitle: "Fire Safety & Evacuation",
};

describe("formatEmailDate", () => {
  it("prints the Malaysian date", () => {
    // 20:00 UTC on the 17th is already the 18th in Malaysia.
    expect(formatEmailDate("2026-11-17T20:00:00.000Z")).toBe("18 Nov 2026");
    expect(formatEmailDate("not a date")).toBe("");
  });
});

describe("the single resend email", () => {
  const body = renderActionRequestEmail({
    ...request,
    resend: { firstSentAt: "2026-11-18T01:30:00.000Z", daysWaiting: 12 },
  });

  it("wears the sticker banner instead of the status circle", () => {
    expect(body).toContain("https://pmw-hrform.vercel.app/email/hero-resend.png");
    expect(body).toContain('alt="Resent reminder"');
    expect(body).not.toContain("status-action-required.png");
  });

  it("is short: says it is a resend, when it was first sent, and one button", () => {
    expect(body).toContain("Resend · Reminder");
    expect(body).toContain("You haven’t finished this form yet");
    expect(body).toContain("18 Nov 2026 · 12 days ago");
    expect(body).toContain("Finish my evaluation");
    expect(body).toContain("Already done it? Thank you, please ignore this email.");
    expect(body).not.toContain("How to complete it");
  });

  it("leaves the ordinary request email as it was", () => {
    const ordinary = renderActionRequestEmail(request);
    expect(ordinary).toContain("status-action-required.png");
    expect(ordinary).not.toContain("hero-resend");
    expect(ordinary).toContain("How to complete it");
  });
});

describe("the combined resend email", () => {
  it("wears the all-in-one sticker banner", () => {
    const message = buildResendSummaryEmail({
      recipient: "hod@pmw-group.com",
      baseUrl: "https://pmw-hrform.vercel.app",
      lines: [
        { formTitle: "Training Evaluation", itemId: "31", applicantName: "Nur Aisyah", referenceNo: "", daysWaiting: 12, layerType: "evaluation" },
        { formTitle: "Training Evaluation", itemId: "34", applicantName: "Lim Wei Jie", referenceNo: "", daysWaiting: 11, layerType: "evaluation" },
      ],
    });
    expect(message.body).toContain("/email/hero-resend-summary.png");
    expect(message.body).toContain("Resend · Reminder");
  });
});

describe("the daily summary email", () => {
  it("wears the today sticker banner", () => {
    const entry = { layer: 2, recipient: "hod@pmw-group.com", dueAt: "", status: "scheduled" as const, updatedAt: "", layerType: "evaluation" as const, totalLayers: 2, reviewLink: "/eval/te/1/2", submittedBy: "a@pmw-group.com" };
    const message = buildWorkflowDigestEmail({
      recipient: "hod@pmw-group.com",
      baseUrl: "https://pmw-hrform.vercel.app",
      candidates: [
        { formTitle: "Training Evaluation", itemId: "1", entry, referenceNo: "", applicantName: "Nur Aisyah" },
        { formTitle: "Training Evaluation", itemId: "2", entry, referenceNo: "", applicantName: "Lim Wei Jie" },
      ],
    });
    expect(message.body).toContain("/email/hero-daily-summary.png");
    expect(message.body).toContain("Your daily summary");
    expect(message.body).not.toContain("status-action-required.png");
  });
});
