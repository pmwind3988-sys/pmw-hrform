/** What the browser's directory reader says about people who have been switched off. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApprovalDirectoryReader } from "../approvalDirectory";

const COLUMNS = ["PersonEmail", "PersonName", "ApproverEmail", "IsActive", "Confirmed"];

function stubDirectory(row: Record<string, unknown>) {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => new Response(JSON.stringify({
    value: String(url).includes("/fields?")
      ? COLUMNS.map((name) => ({ Title: name, InternalName: name, EntityPropertyName: name }))
      : [{ Id: 1, PersonEmail: "siti@pmw.com", PersonName: "Siti", ApproverEmail: "raj@pmw.com", ...row }],
  }), { status: 200, headers: { "Content-Type": "application/json" } })));
}

afterEach(() => vi.unstubAllGlobals());

describe("createApprovalDirectoryReader", () => {
  it("keeps a switched-off person out of routing but still says who is above them", async () => {
    stubDirectory({ IsActive: false, Confirmed: true });
    const reader = createApprovalDirectoryReader("tok");
    expect(await reader.lookupPerson("siti@pmw.com")).toBeNull();
    expect(await reader.lookupSwitchedOff("siti@pmw.com")).toMatchObject({ name: "Siti", approverEmail: "raj@pmw.com" });
  });

  it("does not pass on a switched-off person's unconfirmed approver", async () => {
    stubDirectory({ IsActive: false, Confirmed: false });
    expect((await createApprovalDirectoryReader("tok").lookupSwitchedOff("siti@pmw.com"))?.approverEmail).toBe("");
  });

  it("does not call an active person switched off", async () => {
    stubDirectory({ IsActive: true, Confirmed: true });
    expect(await createApprovalDirectoryReader("tok").lookupSwitchedOff("siti@pmw.com")).toBeNull();
  });
});
