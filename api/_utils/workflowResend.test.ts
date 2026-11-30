import { describe, expect, it } from "vitest";

import type { QueueForm } from "./reviewQueue.js";
import { buildResendSummaryEmail, bundlableResendStep, groupByRecipients } from "./workflowResend.js";

const HOD = "hod@pmw-group.com";
const SENT = "2026-11-18T01:30:00.000Z";
const NOW = new Date("2026-11-30T02:00:00.000Z");

const form: QueueForm = {
  title: "Training Evaluation",
  slug: "training-evaluation",
  layerConfig: {
    layers: [
      { layerNumber: 1, type: "approval", authMode: "365", title: "Supervisor" },
      { layerNumber: 2, type: "evaluation", authMode: "365", title: "HOD evaluation" },
    ],
  },
};

function row(id: string, fields: Record<string, unknown> = {}) {
  return {
    id,
    fields: {
      CurrentLayer: 2,
      L1_Status: "Approved",
      L1_SignedAt: "2026-11-01T00:00:00.000Z",
      L2_Status: "Pending",
      L2_Email: HOD,
      SubmittedBy: "trainee@pmw-group.com",
      WorkflowEmailLog: JSON.stringify({ 2: { layer: 2, recipient: HOD, status: "sent", sentAt: SENT } }),
      ...fields,
    },
  };
}

describe("bundlableResendStep", () => {
  it("takes an open signed-in step, with its people and days waiting", () => {
    const step = bundlableResendStep(form, row("42"), NOW);
    expect(step).toMatchObject({ layer: 2, recipients: [HOD], daysWaiting: 12, totalLayers: 2 });
    expect(step?.step.link).toBe("/eval/training-evaluation/42/2");
  });

  it("leaves a public-link step, a test run and a decided step to the single resend", () => {
    const publicForm: QueueForm = {
      ...form,
      layerConfig: { layers: [form.layerConfig!.layers![0], { layerNumber: 2, type: "evaluation", authMode: "public", title: "HOD" }] },
    };
    expect(bundlableResendStep(publicForm, row("42"), NOW)).toBeNull();
    expect(bundlableResendStep(form, row("42", { IsTest: true, TestEmail: HOD }), NOW)).toBeNull();
    expect(bundlableResendStep(form, row("42", { L2_Status: "Confirmed" }), NOW)).toBeNull();
  });

  it("sends to the delivery list when the step has one", () => {
    const step = bundlableResendStep(form, row("42", { L2_NotifyEmails: "shared@pmw-group.com" }), NOW);
    expect(step?.recipients).toEqual(["shared@pmw-group.com"]);
  });
});

describe("groupByRecipients", () => {
  it("puts requests for the same people together, whatever the order or case", () => {
    const groups = groupByRecipients([
      { id: 1, recipients: ["a@pmw-group.com", "b@pmw-group.com"] },
      { id: 2, recipients: ["c@pmw-group.com"] },
      { id: 3, recipients: ["B@pmw-group.com", "a@pmw-group.com"] },
    ]);
    expect(groups.map((group) => group.map((step) => step.id))).toEqual([[1, 3], [2]]);
  });
});

describe("buildResendSummaryEmail", () => {
  const lines = [
    { formTitle: "Training Evaluation", itemId: "31", applicantName: "Nur Aisyah", trainingTitle: "Fire Safety", referenceNo: "TE-141126-0031", daysWaiting: 12, layerType: "evaluation" as const },
    { formTitle: "Training Evaluation", itemId: "34", applicantName: "Lim Wei Jie", referenceNo: "", daysWaiting: 11, layerType: "evaluation" as const },
  ];

  it("is one email listing every request, opening Waiting for me", () => {
    const message = buildResendSummaryEmail({ recipient: HOD, lines, baseUrl: "https://x.test/", greetingName: "Ahmad" });
    expect(message.to).toBe(HOD);
    expect(message.subject).toBe("Resend & reminder: 2 evaluations still waiting for you");
    expect(message.followUp).toBe(true);
    expect(message.body).toContain("You have 2 evaluations still to finish");
    expect(message.body).toContain("Nur Aisyah");
    expect(message.body).toContain("Fire Safety · Ref TE-141126-0031 · waiting 12 days");
    expect(message.body).toContain("#34 · waiting 11 days");
    expect(message.body).toContain('href="https://x.test/reviews"');
    expect(message.body).toContain("Ahmad");
  });
});
