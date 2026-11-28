import type { Auth } from "firebase-admin/auth";
import type { Firestore } from "firebase-admin/firestore";
import { FieldValue } from "firebase-admin/firestore";
import type { VerifiedCompanyCaller } from "@/lib/api-company-auth";
import { callerIsCompanyOwner, companyOwnerUidFromRecord } from "@/lib/company-owner";
import { normalizeCompanyRole } from "@/lib/company-privilege";
import {
  employeeHasActiveOrgAccess,
  isEmployeeMembershipRemoved,
  type EmployeeMembershipStatus,
} from "@/lib/employee-membership";
import { COMPANIES_COLLECTION, USERS_COLLECTION } from "@/lib/firestore-collections";
import { privateAttendancePinRef } from "@/lib/attendance-pin-server";
import { resolveEmployeeRecordForCaller } from "@/lib/portal-employee-doc-resolve";

export const EMPLOYEE_ACCESS_AUDIT_SUBCOLLECTION = "employee_access_audit";

export type OrgMembershipGateResult =
  | { ok: true }
  | { ok: false; status: number; error: string; code?: string };

export async function assertCallerHasActiveOrgMembership(
  db: Firestore,
  caller: VerifiedCompanyCaller,
  opts?: { companyData?: Record<string, unknown> | null }
): Promise<OrgMembershipGateResult> {
  if (caller.globalRoles.includes("super_admin")) {
    return { ok: true };
  }

  let companyData = opts?.companyData ?? null;
  if (companyData === undefined) {
    const snap = await db.collection(COMPANIES_COLLECTION).doc(caller.companyId).get();
    companyData = snap.exists ? (snap.data() as Record<string, unknown>) : null;
  }

  const ownerUid = companyOwnerUidFromRecord(companyData);
  if (callerIsCompanyOwner(caller.uid, ownerUid)) {
    return { ok: true };
  }

  const role = normalizeCompanyRole(caller.role);
  if (role === "customer") {
    return { ok: true };
  }

  const resolved = await resolveEmployeeRecordForCaller(db, caller, {
    reconcileUserLink: false,
  });

  if (!resolved) {
    if (role === "owner" || role === "admin" || role === "manager" || role === "accountant") {
      return { ok: true };
    }
    return {
      ok: false,
      status: 403,
      error: "Členství v organizaci není aktivní.",
      code: "org_membership_inactive",
    };
  }

  if (!employeeHasActiveOrgAccess(resolved.employeeDoc)) {
    if (role === "owner" || role === "admin" || role === "manager" || role === "accountant") {
      return { ok: true };
    }
    return {
      ok: false,
      status: 403,
      error: "Členství v organizaci není aktivní.",
      code: "org_membership_inactive",
    };
  }

  return { ok: true };
}

export type RemoveEmployeeAccessResult =
  | { ok: true; employeeId: string; previousMembershipStatus: EmployeeMembershipStatus }
  | { ok: false; status: number; error: string };

async function countActiveOrgAdmins(db: Firestore, companyId: string): Promise<number> {
  const snap = await db
    .collection(COMPANIES_COLLECTION)
    .doc(companyId)
    .collection("employees")
    .where("role", "in", ["orgAdmin", "manager"])
    .limit(50)
    .get();
  let n = 0;
  for (const doc of snap.docs) {
    const d = doc.data() as Record<string, unknown>;
    if (isEmployeeMembershipRemoved(d)) continue;
    if (d.isActive === false) continue;
    n += 1;
  }
  const companySnap = await db.collection(COMPANIES_COLLECTION).doc(companyId).get();
  const ownerUid = companyOwnerUidFromRecord(
    companySnap.exists ? (companySnap.data() as Record<string, unknown>) : null
  );
  if (ownerUid) n += 1;
  return n;
}

export async function removeEmployeeFromOrganization(
  db: Firestore,
  auth: Auth,
  params: {
    companyId: string;
  employeeId: string;
    adminUid: string;
    adminRole: string;
  }
): Promise<RemoveEmployeeAccessResult> {
  const { companyId, employeeId, adminUid, adminRole } = params;
  const empRef = db
    .collection(COMPANIES_COLLECTION)
    .doc(companyId)
    .collection("employees")
    .doc(employeeId);

  const empSnap = await empRef.get();
  if (!empSnap.exists) {
    return { ok: false, status: 404, error: "Zaměstnanec nebyl nalezen." };
  }

  const emp = empSnap.data() as Record<string, unknown>;
  const previousStatus = isEmployeeMembershipRemoved(emp) ? "removed" : "active";
  if (previousStatus === "removed") {
    return { ok: true, employeeId, previousMembershipStatus: "removed" };
  }

  const companySnap = await db.collection(COMPANIES_COLLECTION).doc(companyId).get();
  const ownerUid = companyOwnerUidFromRecord(
    companySnap.exists ? (companySnap.data() as Record<string, unknown>) : null
  );

  const authUserId = String(emp.authUserId ?? "").trim();
  if (authUserId && ownerUid && authUserId === ownerUid) {
    return { ok: false, status: 403, error: "Vlastníka organizace nelze odstranit." };
  }

  const orgRole = String(emp.role ?? "").trim();
  if (orgRole === "orgAdmin") {
    const adminsLeft = await countActiveOrgAdmins(db, companyId);
    if (adminsLeft <= 1) {
      return {
        ok: false,
        status: 403,
        error: "Nelze odebrat posledního oprávněného správce organizace.",
      };
    }
  }

  await db.runTransaction(async (tx) => {
    tx.set(
      empRef,
      {
        membershipStatus: "removed",
        removedAt: FieldValue.serverTimestamp(),
        removedBy: adminUid,
        isActive: false,
        visibleInAttendanceTerminal: false,
        terminalPinActive: false,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
  });

  try {
    await privateAttendancePinRef(db, companyId, employeeId).set(
      {
        terminalPinHash: FieldValue.delete(),
        pinHash: FieldValue.delete(),
        clearedAt: FieldValue.serverTimestamp(),
        clearedReason: "employee_removed",
      },
      { merge: true }
    );
  } catch (e) {
    console.warn("[removeEmployeeFromOrganization] clear terminal pin", e);
  }

  if (authUserId) {
    const userRef = db.collection(USERS_COLLECTION).doc(authUserId);
    const userSnap = await userRef.get();
    const user = userSnap.data() as Record<string, unknown> | undefined;
    const userCompany = String(user?.companyId ?? user?.organizationId ?? "").trim();
    if (userSnap.exists && userCompany === companyId) {
      await userRef.set(
        {
          companyId: FieldValue.delete(),
          organizationId: FieldValue.delete(),
          employeeId: FieldValue.delete(),
          orgAccessEndedAt: FieldValue.serverTimestamp(),
          orgAccessEndedReason: "employee_removed",
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    }
    try {
      await auth.revokeRefreshTokens(authUserId);
    } catch (e) {
      console.warn("[removeEmployeeFromOrganization] revokeRefreshTokens", e);
    }
  }

  await writeEmployeeAccessAudit(db, {
    companyId,
    employeeId,
    adminUid,
    operation: "remove_membership",
    previousMembershipStatus: previousStatus,
    newMembershipStatus: "removed",
    authUserIdUnlinked: authUserId || null,
    ok: true,
  });

  return { ok: true, employeeId, previousMembershipStatus: previousStatus };
}

export async function writeEmployeeAccessAudit(
  db: Firestore,
  entry: {
    companyId: string;
    employeeId: string;
    adminUid: string;
    operation: string;
    previousMembershipStatus: string;
    newMembershipStatus: string;
    authUserIdUnlinked?: string | null;
    ok: boolean;
    note?: string;
  }
): Promise<void> {
  try {
    await db
      .collection(COMPANIES_COLLECTION)
      .doc(entry.companyId)
      .collection(EMPLOYEE_ACCESS_AUDIT_SUBCOLLECTION)
      .add({
        employeeId: entry.employeeId,
        adminUid: entry.adminUid,
        operation: entry.operation,
        previousMembershipStatus: entry.previousMembershipStatus,
        newMembershipStatus: entry.newMembershipStatus,
        authUserIdUnlinked: entry.authUserIdUnlinked ?? null,
        ok: entry.ok,
        note: entry.note ?? null,
        createdAt: FieldValue.serverTimestamp(),
      });
  } catch (e) {
    console.warn("[writeEmployeeAccessAudit]", e);
  }
}