import { NextRequest, NextResponse } from "next/server";
import { getAdminAuth, getAdminFirestore } from "@/lib/firebase-admin";
import { verifyCompanyBearerFromRequest } from "@/lib/api-company-auth";
import { removeEmployeeFromOrganization } from "@/lib/employee-org-membership-server";
import { normalizeCompanyRole } from "@/lib/company-privilege";
import { errorMessageFromUnknown } from "@/lib/server-error-serialize";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Body = {
  employeeId?: string;
  companyId?: string;
};

export async function POST(request: NextRequest) {
  try {
    const db = getAdminFirestore();
    const auth = getAdminAuth();
    if (!db || !auth) {
      return NextResponse.json({ ok: false, error: "Server není nakonfigurován." }, { status: 503 });
    }

    const verified = await verifyCompanyBearerFromRequest(request);
    if (!verified.ok) {
      return NextResponse.json({ ok: false, error: verified.error }, { status: verified.status });
    }

    const caller = verified.caller;
    const role = normalizeCompanyRole(caller.role);
    if (!["owner", "admin"].includes(role) && !caller.globalRoles.includes("super_admin")) {
      return NextResponse.json(
        { ok: false, error: "Pouze vlastník nebo administrátor může odebrat zaměstnance." },
        { status: 403 }
      );
    }

    const body = (await request.json().catch(() => ({}))) as Body;
    const employeeId = String(body.employeeId ?? "").trim();
    const companyId = String(body.companyId ?? caller.companyId).trim();
    if (!employeeId) {
      return NextResponse.json({ ok: false, error: "Chybí employeeId." }, { status: 400 });
    }
    if (companyId !== caller.companyId && !caller.globalRoles.includes("super_admin")) {
      return NextResponse.json({ ok: false, error: "Nepovolená organizace." }, { status: 403 });
    }

    const result = await removeEmployeeFromOrganization(db, auth, {
      companyId,
      employeeId,
      adminUid: caller.uid,
      adminRole: caller.role,
    });

    if (!result.ok) {
      return NextResponse.json({ ok: false, error: result.error }, { status: result.status });
    }

    return NextResponse.json({
      ok: true,
      employeeId: result.employeeId,
      previousMembershipStatus: result.previousMembershipStatus,
      message:
        "Přístup zaměstnance byl ukončen. Historická data zůstávají zachována.",
    });
  } catch (e) {
    console.error("[employees/remove]", e);
    return NextResponse.json(
      { ok: false, error: errorMessageFromUnknown(e) },
      { status: 500 }
    );
  }
}