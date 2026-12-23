/** What happens to the people below somebody who is removed or switched off. */
import { describe, expect, it } from "vitest";
import {
  approverStatus,
  handoverMoves,
  handoverOf,
  handoverProblem,
  switchOffNotice,
} from "../approverHandover";
import type { ApprovalDirectoryRow } from "../approvalDirectorySchema";

let nextId = 1;
function person(name: string, approver: string, extra: Partial<ApprovalDirectoryRow> = {}): ApprovalDirectoryRow {
  return {
    id: nextId++,
    personEmail: `${name.toLowerCase()}@pmw.com`,
    personName: name,
    department: "",
    company: "",
    position: "",
    employeeId: "",
    approverEmail: approver ? `${approver.toLowerCase()}@pmw.com` : "",
    isActive: true,
    source: "manual",
    confirmed: true,
    ...extra,
  };
}

const ali = person("Ali", "Siti");
const mei = person("Mei", "Siti");
const siti = person("Siti", "Raj");
const raj = person("Raj", "Wong");
const wong = person("Wong", "");
const ORG = [ali, mei, siti, raj, wong];
const swap = (...changed: ApprovalDirectoryRow[]) => ORG.map((row) => changed.find((c) => c.id === row.id) ?? row);

describe("handoverOf", () => {
  it("names the people below somebody and who is above them", () => {
    const handover = handoverOf(ORG, siti);
    expect(handover.people.map((row) => row.personName)).toEqual(["Ali", "Mei"]);
    expect(handover.successor).toEqual({ email: "raj@pmw.com", name: "Raj" });
  });

  it("passes a switched-off person above them by", () => {
    expect(handoverOf(swap({ ...raj, isActive: false }), siti).successor?.email).toBe("wong@pmw.com");
  });

  it("has nobody to offer at the top of the line", () => {
    expect(handoverOf(ORG, wong).successor).toBeNull();
  });

  it("does not offer an approver nobody has confirmed", () => {
    expect(handoverOf(ORG, { ...siti, confirmed: false }).successor).toBeNull();
  });

  it("does not offer anybody when the line loops back", () => {
    expect(handoverOf(swap({ ...raj, approverEmail: "siti@pmw.com", isActive: false }), siti).successor).toBeNull();
  });

  it("offers an approver above them who has no row of their own", () => {
    expect(handoverOf(ORG, { ...siti, approverEmail: "chair@pmw.com" }).successor)
      .toEqual({ email: "chair@pmw.com", name: "chair@pmw.com" });
  });

  it("leaves everybody alone when another row for the same address stays", () => {
    const duplicate = person("Siti", "Wong");
    expect(handoverOf([...ORG, duplicate], duplicate).people).toEqual([]);
  });
});

describe("handoverMoves", () => {
  it("points everybody below at the new approver", () => {
    expect(handoverMoves(handoverOf(ORG, siti), "Raj@pmw.com")).toEqual([
      { id: ali.id, approverEmail: "raj@pmw.com" },
      { id: mei.id, approverEmail: "raj@pmw.com" },
    ]);
  });

  it("puts one of them at the top of the line when they take over", () => {
    expect(handoverMoves(handoverOf(ORG, siti), "ali@pmw.com")).toEqual([
      { id: ali.id, approverEmail: "" },
      { id: mei.id, approverEmail: "ali@pmw.com" },
    ]);
  });
});

describe("handoverProblem", () => {
  it("accepts somebody active, or somebody not listed", () => {
    expect(handoverProblem(ORG, siti, "raj@pmw.com")).toBe("");
    expect(handoverProblem(ORG, siti, "chair@pmw.com")).toBe("");
  });

  it.each([
    ["a blank", ORG, ""],
    ["a half-typed address", ORG, "raj@"],
    ["the person being removed", ORG, "SITI@pmw.com"],
    ["somebody switched off", swap({ ...raj, isActive: false }), "raj@pmw.com"],
  ])("refuses %s", (_label, rows, email) => {
    expect(handoverProblem(rows, siti, email)).not.toBe("");
  });

  it("refuses a choice that would make the line loop", () => {
    const deputy = person("Deputy", "Ali");
    expect(handoverProblem([...ORG, deputy], siti, "deputy@pmw.com")).toContain("loop");
  });
});

describe("switchOffNotice", () => {
  it("says how many are affected and who takes over", () => {
    expect(switchOffNotice(ORG, siti)).toBe("2 people report to Siti. Their requests will go to Raj.");
    expect(switchOffNotice(ORG, raj)).toBe("1 person reports to Raj. Their requests will go to Wong.");
  });

  it("says so when nobody is above them", () => {
    expect(switchOffNotice(ORG, wong)).toContain("wait for HR");
  });

  it("is silent when nobody reports to them", () => {
    expect(switchOffNotice(ORG, ali)).toBe("");
  });
});

describe("approverStatus", () => {
  it("is silent about an active approver and the top of the line", () => {
    const status = approverStatus(ORG);
    expect(status(ali)).toBe("");
    expect(status(wong)).toBe("");
  });

  it("says who a switched-off approver's requests go to", () => {
    expect(approverStatus(swap({ ...siti, isActive: false }))(ali)).toBe("Switched off, goes to Raj");
  });

  it("says when a switched-off approver has nobody above them", () => {
    expect(approverStatus(swap({ ...siti, isActive: false, approverEmail: "" }))(ali)).toBe("Switched off, nobody above them");
  });

  it("does not send somebody's requests back to themselves", () => {
    expect(approverStatus(swap({ ...siti, isActive: false, approverEmail: "ali@pmw.com" }))(ali))
      .toBe("Switched off, nobody above them");
  });

  it("says when the approver is not listed", () => {
    expect(approverStatus(ORG)({ ...ali, approverEmail: "gone@pmw.com" })).toBe("Not in the directory");
  });
});
