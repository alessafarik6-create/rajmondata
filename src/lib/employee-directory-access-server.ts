import type { Firestore } from "firebase-admin/firestore";
import { COMPANIES_COLLECTION } from "@/lib/firestore-collections";
import {
  canViewEmployeeInDirectory,
  type EmployeeDirectoryViewer,
} from "@/lib/employee-directory-visibility";

export async function loadEmployeeDirectoryViewer(
  db: Firestore,
  companyId: string,
  uid: string,
  role: string
): Promise<EmployeeDirectoryViewer> {
  const snap = await db.collection(COMPANIES_COLLECTION).doc(companyId).get();
  const d = snap.data() as { ownerId?: string; ownerUserId?: string } | undefined;
  const isCompanyOwner = Boolean(d && (d.ownerId === uid || d.ownerUserId === uid));
  return { uid, role, isCompanyOwner };
}

export async function assertEmployeeDirectoryReadAccess(
  db: Firestore,
  companyId: string,
  employeeId: string,
  viewer: EmployeeDirectoryViewer,
  ownEmployeeId?: string | null
): Promise<{ ok: true } | { ok: false; error: string; status: number }> {
  const ref = db
    .collection(COMPANIES_COLLECTION)
    .doc(companyId)
    .collection("employees")
    .doc(employeeId);
  const snap = await ref.get();
  if (!snap.exists) {
    return { ok: false, error: "Zaměstnanec nenalezen.", status: 404 };
  }
  const data = snap.data() as Record<string, unknown>;
  const rec = {
    id: employeeId,
    isActive: data.isActive as boolean | undefined,
    isVisible: data.isVisible as boolean | undefined,
    visibleToUserIds: data.visibleToUserIds,
  };
  if (!canViewEmployeeInDirectory(rec, viewer, ownEmployeeId)) {
    return { ok: false, error: "Nemáte přístup k tomuto profilu.", status: 403 };
  }
  return { ok: true };
}