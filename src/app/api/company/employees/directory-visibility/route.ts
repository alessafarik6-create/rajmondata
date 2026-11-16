import { NextRequest, NextResponse } from "next/server";
import { FieldValue, type Firestore } from "firebase-admin/firestore";
import { getAdminAuth, getAdminFirestore } from "@/lib/firebase-admin";
import { verifyBearerAndLoadCaller } from "@/lib/api-verify-company-user";
import { COMPANIES_COLLECTION } from "@/lib/firestore-collections";
import { canManageEmployeeDirectoryVisibility } from "@/lib/employee-directory-visibility";
import { errorMessageFromUnknown } from "@/lib/server-error-serialize";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Body = {
  employeeIds?: string[];
  isVisible?: boolean;
  visibleToUserIds?: string[] | null;
  action?: "set_visible" | "set_hidden" | "merge_viewers";
};

async function isCallerCompanyOwner(
  db: Firestore,
  companyId: string,
  uid: string
): Promise<boolean> {
  const snap = await db.collection(COMPANIES_COLLECTION).doc(companyId).get();
  const d = snap.data() as { ownerId?: string; ownerUserId?: string } | undefined;
  if (!d) return false;
  return d.ownerId === uid || d.ownerUserId === uid;
}

export async function POST(request: NextRequest) {
  try {
    const db = getAdminFirestore();
    const auth = getAdminAuth();
    if (!db || !auth) {
      return NextResponse.json({ ok: false, error: "Server není nakonfigurován." }, { status: 503 });
    }

    const authHeader = request.headers.get("authorization") || "";
    const idToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    const caller = await verifyBearerAndLoadCaller(auth, db, idToken);
    if (!caller?.companyId) {
      return NextResponse.json({ ok: false, error: "Neautorizováno." }, { status: 401 });
    }

    const isOwner = await isCallerCompanyOwner(db, caller.companyId, caller.uid);
    const viewer = {
      uid: caller.uid,
      role: caller.role,
      isCompanyOwner: isOwner,
    };
    if (!canManageEmployeeDirectoryVisibility(viewer)) {
      return NextResponse.json({ ok: false, error: "Nemáte oprávnění." }, { status: 403 });
    }

    const body = (await request.json().catch(() => ({}))) as Body;
    const ids = Array.isArray(body.employeeIds)
      ? body.employeeIds.map((id) => String(id).trim()).filter(Boolean)
      : [];
    if (ids.length === 0) {
      return NextResponse.json({ ok: false, error: "Vyberte zaměstnance." }, { status: 400 });
    }
    if (ids.length > 100) {
      return NextResponse.json({ ok: false, error: "Maximálně 100 zaměstnanců v jedné dávce." }, { status: 400 });
    }

    const action = body.action ?? (body.isVisible === false ? "set_hidden" : "set_visible");
    const batch = db.batch();
    const col = db.collection(COMPANIES_COLLECTION).doc(caller.companyId).collection("employees");

    for (const employeeId of ids) {
      const ref = col.doc(employeeId);
      const patch: Record<string, unknown> = {
        directoryVisibilityUpdatedAt: FieldValue.serverTimestamp(),
        directoryVisibilityUpdatedBy: caller.uid,
      };
      if (action === "set_visible") {
        patch.isVisible = true;
      } else if (action === "set_hidden") {
        patch.isVisible = false;
      }
      if (body.visibleToUserIds !== undefined) {
        const list = Array.isArray(body.visibleToUserIds)
          ? body.visibleToUserIds.map((u) => String(u).trim()).filter(Boolean)
          : [];
        patch.visibleToUserIds = list;
      }
      batch.update(ref, patch as Record<string, FieldValue | string | boolean | null>);
    }

    await batch.commit();
    return NextResponse.json({ ok: true, updated: ids.length });
  } catch (e) {
    return NextResponse.json({ ok: false, error: errorMessageFromUnknown(e) }, { status: 500 });
  }
}