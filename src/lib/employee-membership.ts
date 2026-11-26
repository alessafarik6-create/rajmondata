/**
 * Členství zaměstnance v organizaci — oddělené od viditelnosti v adresáři (isVisible)
 * a od pracovního stavu (isActive / deaktivace).
 */
export type EmployeeMembershipStatus = "active" | "removed";

export const EMPLOYEE_MEMBERSHIP_REMOVED: EmployeeMembershipStatus = "removed";

export const ORG_ACCESS_ENDED_MESSAGE_CS =
  "Váš přístup do této organizace byl ukončen. Pro více informací kontaktujte správce organizace.";

export function parseEmployeeMembershipStatus(
  emp: Record<string, unknown> | null | undefined
): EmployeeMembershipStatus {
  if (!emp) return "removed";
  const status = String(emp.membershipStatus ?? "").trim().toLowerCase();
  if (status === "removed") return "removed";
  if (emp.isDeleted === true) return "removed";
  return "active";
}

export function isEmployeeMembershipRemoved(
  emp: Record<string, unknown> | null | undefined
): boolean {
  return parseEmployeeMembershipStatus(emp) === "removed";
}

/** Má zaměstnanec přístup do portálu/API (aktivní členství + aktivní účet). */
export function employeeHasActiveOrgAccess(
  emp: Record<string, unknown> | null | undefined
): boolean {
  if (isEmployeeMembershipRemoved(emp)) return false;
  if (emp?.isActive === false) return false;
  return true;
}