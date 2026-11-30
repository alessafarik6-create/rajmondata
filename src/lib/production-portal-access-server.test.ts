import assert from "node:assert/strict";
import { test } from "node:test";
import { userCanAccessProductionPortal } from "@/lib/warehouse-production-access";
import { userPortalRoleForEmployeeDocRole } from "@/lib/employee-organization";

test("manager org role maps to production access even when users.role is employee", () => {
  const portalRole = userPortalRoleForEmployeeDocRole("manager");
  assert.equal(portalRole, "manager");
  assert.equal(
    userCanAccessProductionPortal({
      role: portalRole,
      globalRoles: [],
      employeeRow: { canAccessProduction: false },
    }),
    true
  );
});

test("employee without production flag is denied", () => {
  assert.equal(
    userCanAccessProductionPortal({
      role: "employee",
      globalRoles: [],
      employeeRow: { canAccessProduction: false },
    }),
    false
  );
});

test("employee with production flag is allowed", () => {
  assert.equal(
    userCanAccessProductionPortal({
      role: "employee",
      globalRoles: [],
      employeeRow: { canAccessProduction: true },
    }),
    true
  );
});