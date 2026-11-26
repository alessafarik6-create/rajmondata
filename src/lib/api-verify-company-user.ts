import type { Firestore } from "firebase-admin/firestore";
import type { Auth } from "firebase-admin/auth";
import { verifyCompanyBearer } from "@/lib/api-company-auth";

export type VerifiedCompanyCaller = {
  uid: string;
  companyId: string;
  role: string;
  employeeId?: string | null;
  globalRoles: string[];
  isSuperAdmin: boolean;
};

export async function verifyBearerAndLoadCaller(
  _auth: Auth,
  _db: Firestore,
  idToken: string
): Promise<VerifiedCompanyCaller | null> {
  if (!idToken) return null;
  const result = await verifyCompanyBearer(`Bearer ${idToken}`);
  if (!result.ok) return null;
  const c = result.caller;
  const isSuperAdmin = c.globalRoles.includes("super_admin");
  return {
    uid: c.uid,
    companyId: c.companyId,
    role: c.role,
    employeeId: c.employeeId,
    globalRoles: c.globalRoles,
    isSuperAdmin,
  };
}

export function callerCanAccessCompany(
  caller: VerifiedCompanyCaller,
  companyId: string
): boolean {
  if (caller.isSuperAdmin) return true;
  return caller.companyId === companyId;
}

/** Může měnit globální e-mailové notifikace firmy (nastavení portálu). */
export function callerCanManageOrgEmailSettings(caller: VerifiedCompanyCaller): boolean {
  if (caller.isSuperAdmin) return true;
  return caller.role === "owner" || caller.role === "admin";
}

/** Může spouštět modulové notifikace (člen organizace, ne zákazník). */
export function callerCanTriggerOrgNotifications(caller: VerifiedCompanyCaller): boolean {
  if (caller.isSuperAdmin) return true;
  if (!caller.companyId) return false;
  return caller.role !== "customer";
}
