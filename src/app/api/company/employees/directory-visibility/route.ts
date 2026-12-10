import { NextRequest, NextResponse } from "next/server";
import { FieldValue, type Firestore } from "firebase-admin/firestore";
import { verifyCompanyBearer } from "@/lib/api-company-auth";
import { COMPANIES_COLLECTION, USERS_COLLECTION } from "@/lib/firestore-collections";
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

async function authorizeDirectoryManager(request: NextRequest) {
  const result = await verifyCompanyBearer(request.headers.get("authorization"), {
    requireNonAnonymous: true,
    method: request.method,
    pathname: request.nextUrl.pathname,
  });
  if (!result.ok) return result;

  const { db, caller } = result;
  const isOwner = await isCallerCompanyOwner(db, caller.companyId, caller.uid);
  if (!canManageEmployeeDirectoryVisibility({
    uid: caller.uid,
    role: caller.role,
    isCompanyOwner: isOwner,
  })) {
    return { ok: false as const, error: "Nemáte oprávnění.", status: 403 };
  }
  return result;
}

export async function GET(request: NextRequest) {
  try {
    const access = await authorizeDirectoryManager(request);
    if (!access.ok) {
      return NextResponse.json({ ok: false, error: access.error }, { status: access.status });
    }

    const companyId = access.caller.companyId;
    const users = await access.db.collection(USERS_COLLECTION)
      .where("companyId", "==", companyId)
      .select("displayName", "email", "role")
      .limit(200)
      .get();

    return NextResponse.json(
      {
        ok: true,
        companyId,
        users: users.docs.map((doc) => ({
          id: doc.id,
          displayName: String(doc.get("displayName") ?? ""),
          email: String(doc.get("email") ?? ""),
          role: String(doc.get("role") ?? ""),
        })),
      },
      { headers: { "Cache-Control": "private, no-store" } }
    );
  } catch (error) {
    console.error("[employee-directory-visibility] Failed to load users", error);
    return NextResponse.json(
      { ok: false, error: "Uživatele firmy se nepodařilo načíst." },
      { status: 500 }
    );
  }
}

export async function POST(request: NextRequest) {
  try {
    const access = await authorizeDirectoryManager(request);
    if (!access.ok) {
      return NextResponse.json({ ok: false, error: access.error }, { status: access.status });
    }
    const { db, caller } = access;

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
