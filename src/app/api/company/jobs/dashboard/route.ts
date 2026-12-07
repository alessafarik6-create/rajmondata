import { NextResponse } from "next/server";
import { verifyCompanyBearerWithPortalAccess } from "@/lib/api-company-auth";
import { serializeFirestoreValue } from "@/lib/organization-backup/serialize-firestore";

export async function GET(request: Request) {
  try {
    const auth = await verifyCompanyBearerWithPortalAccess(request.headers.get("authorization"), {
      moduleId: "jobs",
      method: "GET",
      requireNonAnonymous: true,
    });
    if (!auth.ok) {
      return NextResponse.json({ error: auth.error }, { status: auth.status });
    }

    const { caller, db } = auth;
    if (!["owner", "admin", "manager", "accountant"].includes(caller.role)) {
      return NextResponse.json({ error: "K přehledu zakázek nemáte oprávnění." }, { status: 403 });
    }

    const jobs = await db.collection("companies").doc(caller.companyId).collection("jobs").get();
    return NextResponse.json(
      {
        companyId: caller.companyId,
        jobs: jobs.docs.map((job) => ({
          ...(serializeFirestoreValue(job.data()) as Record<string, unknown>),
          id: job.id,
        })),
      },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (error) {
    console.error("[dashboard jobs]", error);
    return NextResponse.json({ error: "Zakázky se nepodařilo načíst." }, { status: 500 });
  }
}
