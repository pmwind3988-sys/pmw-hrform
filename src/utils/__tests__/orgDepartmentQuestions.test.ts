import { describe, expect, it } from "vitest";
import { departmentScopedRows, isOrgDepartmentElement, resolveScopedChoices } from "../orgDirectory";

describe("isOrgDepartmentElement", () => {
  it("spots the submitter's department question", () => {
    expect(isOrgDepartmentElement({ type: "dropdown", name: "q3", title: "Department" })).toBe(true);
    expect(isOrgDepartmentElement({ type: "radiogroup", name: "dept", title: "" })).toBe(true);
  });
  it("leaves other people's departments, text boxes and the company selector alone", () => {
    expect(isOrgDepartmentElement({ type: "dropdown", name: "x", title: "Supervisor Department" })).toBe(false);
    expect(isOrgDepartmentElement({ type: "text", name: "x", title: "Department" })).toBe(false);
    expect(isOrgDepartmentElement({ type: "radiogroup", name: "company", title: "Company" })).toBe(false);
  });
});

describe("departmentScopedRows", () => {
  it("offers a company's own and shared departments, never inactive ones", () => {
    const rows = departmentScopedRows([
      { name: "Finance", code: "FIN", company: "", isActive: true },
      { name: "Production", code: "PRD", company: "X", isActive: true },
      { name: "Old", code: "OLD", company: "", isActive: false },
    ]);
    expect(resolveScopedChoices(rows, "X").map((c) => c.value)).toEqual(["FIN", "PRD"]);
    expect(resolveScopedChoices(rows, "Y").map((c) => c.value)).toEqual(["FIN"]);
  });
});
