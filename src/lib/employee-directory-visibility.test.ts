import assert from "node:assert/strict";
import {
  canManageEmployeeDirectoryVisibility,
  canViewEmployeeInDirectory,
  filterEmployeesForDirectoryList,
  parseEmployeeIsVisibleInDirectory,
} from "@/lib/employee-directory-visibility";

const ownerViewer = { uid: "u-owner", role: "employee", isCompanyOwner: true };
const adminViewer = { uid: "u-admin", role: "admin" };
const employeeViewer = { uid: "u-emp", role: "employee" };

function testDefaults() {
  assert.equal(parseEmployeeIsVisibleInDirectory({ isActive: true }), true);
  assert.equal(parseEmployeeIsVisibleInDirectory({ isActive: false }), false);
  assert.equal(parseEmployeeIsVisibleInDirectory({ isActive: true, isVisible: false }), false);
}

function testAccess() {
  const hidden = {
    id: "e1",
    isActive: true,
    isVisible: false,
    visibleToUserIds: ["u-emp"],
  };
  assert.equal(canViewEmployeeInDirectory(hidden, employeeViewer), true);
  assert.equal(
    canViewEmployeeInDirectory(hidden, { uid: "other", role: "employee" }),
    false
  );
  assert.equal(canViewEmployeeInDirectory(hidden, adminViewer), true);
  assert.equal(canViewEmployeeInDirectory(hidden, ownerViewer), true);
}

function testDefaultList() {
  const list = filterEmployeesForDirectoryList({
    employees: [
      { id: "a", isActive: true, isVisible: true, firstName: "A", email: "a@x.cz" },
      { id: "b", isActive: true, isVisible: false, firstName: "B", email: "b@x.cz" },
      { id: "c", isActive: false, firstName: "C", email: "c@x.cz" },
    ],
    filter: "active_visible",
    viewer: employeeViewer,
  });
  assert.deepEqual(list.map((e) => e.id), ["a"]);
}

function testManage() {
  assert.equal(canManageEmployeeDirectoryVisibility(adminViewer), true);
  assert.equal(canManageEmployeeDirectoryVisibility(employeeViewer), false);
}

export async function runEmployeeDirectoryVisibilityTests() {
  testDefaults();
  testAccess();
  testDefaultList();
  testManage();
  console.log("employee-directory-visibility.test.ts OK");
}

if (require.main === module) {
  void runEmployeeDirectoryVisibilityTests();
}