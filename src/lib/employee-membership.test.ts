import assert from "node:assert/strict";
import { test } from "node:test";
import {
  employeeHasActiveOrgAccess,
  isConfirmedEmployeeAccessRevoked,
  isEmployeeMembershipRemoved,
  parseEmployeeMembershipStatus,
} from "@/lib/employee-membership";

test("parseEmployeeMembershipStatus — active defaults", () => {
  assert.equal(parseEmployeeMembershipStatus({}), "active");
  assert.equal(parseEmployeeMembershipStatus({ isActive: true }), "active");
});

test("parseEmployeeMembershipStatus — removed markers", () => {
  assert.equal(parseEmployeeMembershipStatus({ membershipStatus: "removed" }), "removed");
  assert.equal(parseEmployeeMembershipStatus({ isDeleted: true }), "removed");
  assert.equal(parseEmployeeMembershipStatus(null), "removed");
});

test("employeeHasActiveOrgAccess", () => {
  assert.equal(employeeHasActiveOrgAccess({ isActive: true }), true);
  assert.equal(employeeHasActiveOrgAccess({ isActive: false }), false);
  assert.equal(employeeHasActiveOrgAccess({ membershipStatus: "removed" }), false);
  assert.equal(employeeHasActiveOrgAccess(null), false);
  assert.equal(isEmployeeMembershipRemoved({ membershipStatus: "removed" }), true);
});

test("isConfirmedEmployeeAccessRevoked — nevyhodnocovat null jako revoked", () => {
  assert.equal(isConfirmedEmployeeAccessRevoked(null), false);
  assert.equal(isConfirmedEmployeeAccessRevoked(undefined), false);
  assert.equal(isConfirmedEmployeeAccessRevoked({ isActive: true }), false);
  assert.equal(isConfirmedEmployeeAccessRevoked({ isVisible: false, isActive: true }), false);
  assert.equal(isConfirmedEmployeeAccessRevoked({ membershipStatus: "removed" }), true);
  assert.equal(isConfirmedEmployeeAccessRevoked({ isActive: false }), true);
});