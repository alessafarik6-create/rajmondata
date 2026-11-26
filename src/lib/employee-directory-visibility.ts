/**
 * Viditelnost zaměstnanců v adresáři /portal/employees — oddělená od isActive a pracovních vazeb.
 */
import { isEmployeeMembershipRemoved } from "@/lib/employee-membership";

export type EmployeeDirectoryListFilter =
  | "active_visible"
  | "all_available"
  | "inactive"
  | "hidden";

export type EmployeeDirectoryViewer = {
  uid: string;
  role: string;
  isCompanyOwner?: boolean;
};

export type EmployeeDirectoryRecord = {
  id?: string;
  isActive?: boolean | null;
  isVisible?: boolean | null;
  visibleToUserIds?: unknown;
  authUserId?: string | null;
};

export function parseEmployeeIsActive(
  emp: EmployeeDirectoryRecord | null | undefined
): boolean {
  if (!emp) return true;
  if (emp.isActive == null) return true;
  return emp.isActive === true;
}

/** Výchozí: aktivní = viditelný, neaktivní = skrytý (zpětná kompatibilita). */
export function parseEmployeeIsVisibleInDirectory(
  emp: EmployeeDirectoryRecord | null | undefined
): boolean {
  if (!emp) return true;
  if (emp.isVisible === true) return true;
  if (emp.isVisible === false) return false;
  return parseEmployeeIsActive(emp);
}

export function parseVisibleToUserIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const v of raw) {
    const id = String(v ?? "").trim();
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

export function canManageEmployeeDirectoryVisibility(viewer: EmployeeDirectoryViewer): boolean {
  const r = String(viewer.role ?? "").trim();
  if (viewer.isCompanyOwner === true) return true;
  return r === "owner" || r === "admin";
}

export function canBrowseExtendedEmployeeDirectoryFilters(
  viewer: EmployeeDirectoryViewer,
  employees?: EmployeeDirectoryRecord[]
): boolean {
  if (canManageEmployeeDirectoryVisibility(viewer)) return true;
  if (!employees?.length) return false;
  return employees.some((e) =>
    parseVisibleToUserIds(e.visibleToUserIds).includes(viewer.uid)
  );
}

/**
 * Má uživatel právo načíst profil / záznam zaměstnance v adresáři?
 * (Neřídí banku, výplaty ani osobní dokumenty.)
 */
export function canViewEmployeeInDirectory(
  emp: EmployeeDirectoryRecord,
  viewer: EmployeeDirectoryViewer,
  ownEmployeeId?: string | null
): boolean {
  const empId = String(emp.id ?? "").trim();
  if (ownEmployeeId && empId && ownEmployeeId === empId) return true;
  if (viewer.isCompanyOwner === true) return true;
  const role = String(viewer.role ?? "").trim();
  if (role === "owner" || role === "admin") return true;

  const active = parseEmployeeIsActive(emp);
  const visible = parseEmployeeIsVisibleInDirectory(emp);
  const viewers = parseVisibleToUserIds(emp.visibleToUserIds);
  if (viewers.includes(viewer.uid)) return true;

  return active && visible;
}

export function employeeMatchesDirectorySearch(
  emp: Record<string, unknown>,
  queryRaw: string
): boolean {
  const q = String(queryRaw ?? "").trim().toLowerCase();
  if (!q) return true;
  const fullName = `${String(emp.firstName ?? "")} ${String(emp.lastName ?? "")}`.toLowerCase();
  const email = String(emp.email ?? "").toLowerCase();
  return fullName.includes(q) || email.includes(q);
}

export function filterEmployeesForDirectoryList(params: {
  employees: Array<Record<string, unknown> & { id: string }>;
  filter: EmployeeDirectoryListFilter;
  viewer: EmployeeDirectoryViewer;
  ownEmployeeId?: string | null;
  searchQuery?: string;
}): Array<Record<string, unknown> & { id: string }> {
  const search = String(params.searchQuery ?? "").trim();
  return params.employees.filter((emp) => {
    if (isEmployeeMembershipRemoved(emp)) {
      return false;
    }
    const rec: EmployeeDirectoryRecord = {
      id: emp.id,
      isActive: emp.isActive as boolean | null | undefined,
      isVisible: emp.isVisible as boolean | null | undefined,
      visibleToUserIds: emp.visibleToUserIds,
    };
    const active = parseEmployeeIsActive(rec);
    const visible = parseEmployeeIsVisibleInDirectory(rec);
    const canView = canViewEmployeeInDirectory(rec, params.viewer, params.ownEmployeeId);

    switch (params.filter) {
      case "active_visible":
        if (!canView) return false;
        return active && visible;
      case "all_available":
        return canView;
      case "inactive":
        if (!canView) return false;
        return !active;
      case "hidden":
        if (!canView) return false;
        return !visible;
      default:
        return canView && active && visible;
    }
  }).filter((emp) => employeeMatchesDirectorySearch(emp, search));
}

export const EMPLOYEE_DIRECTORY_FILTER_LABELS: Record<EmployeeDirectoryListFilter, string> = {
  active_visible: "Aktivní a viditelní",
  all_available: "Všichni dostupní",
  inactive: "Neaktivní",
  hidden: "Skrytí",
};