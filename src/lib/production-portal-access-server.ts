import type { Firestore } from "firebase-admin/firestore";
import type { VerifiedCompanyCaller } from "@/lib/api-company-auth";
import { companyOwnerUidFromRecord } from "@/lib/company-owner";
import { effectivePortalRoleForCaller } from "@/lib/portal-caller-role";
import { resolveEmployeeRecordForCaller } from "@/lib/portal-employee-doc-resolve";
import {
  userCanAccessProductionPortal,
  type EmployeeModuleFlags,
} from "@/lib/warehouse-production-access";

export type ProductionPortalAccessResult =
  | { ok: true; effectiveRole: string }
  | { ok: false; status: number; error: string };

/**
 * Přístup k přehledu aktivní QR výroby — role z users + employees (manažer při users.role=employee).
 */
export async function assertProductionPortalReadAccess(
  db: Firestore,
  caller: VerifiedCompanyCaller
): Promise<ProductionPortalAccessResult> {
  const companySnap = await db.collection("companies").doc(caller.companyId).get();
  const companyData = companySnap.exists
    ? (companySnap.data() as Record<string, unknown>)
    : null;
  const companyOwnerUid = companyOwnerUidFromRecord(companyData);

  const resolved = await resolveEmployeeRecordForCaller(db, caller, {
    reconcileUserLink: false,
  });
  const employeeDoc = resolved?.employeeDoc ?? null;
  const effectiveRole = effectivePortalRoleForCaller(caller, employeeDoc, {
    companyOwnerUid,
  });

  const employeeRow: EmployeeModuleFlags | null = employeeDoc
    ? {
        canAccessProduction: employeeDoc.canAccessProduction === true,
        canAccessWarehouse: employeeDoc.canAccessWarehouse === true,
      }
    : null;

  if (
    !userCanAccessProductionPortal({
      role: effectiveRole,
      globalRoles: caller.globalRoles,
      employeeRow,
    })
  ) {
    return {
      ok: false,
      status: 403,
      error: "Nemáte přístup k modulu Výroba.",
    };
  }

  return { ok: true, effectiveRole };
}