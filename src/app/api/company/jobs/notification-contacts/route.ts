import { NextRequest, NextResponse } from "next/server";
import { verifyCompanyBearerWithPortalAccess } from "@/lib/api-company-auth";
import { requirePortalModuleAccess } from "@/lib/portal-permissions-server";

export async function GET(request: NextRequest) {
  const auth = await verifyCompanyBearerWithPortalAccess(request.headers.get("authorization"), {
    moduleId: "jobs",
    method: "GET",
    requireNonAnonymous: true,
  });
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  if (!["owner", "admin", "manager", "accountant", "employee"].includes(auth.caller.role)) {
    return NextResponse.json({ error: "Přístup je pouze pro členy firmy." }, { status: 403 });
  }

  const includeContacts = request.nextUrl.searchParams.get("contacts") === "1";
  if (includeContacts) {
    const permission = await requirePortalModuleAccess(auth.db, auth.caller, "jobs", "write");
    if (!permission.ok) return NextResponse.json({ error: permission.error }, { status: permission.status });
  }

  const companyId = auth.caller.companyId;
  const customerId = request.nextUrl.searchParams.get("customerId")?.trim();
  const users = auth.db.collection("users").where("companyId", "==", companyId);
  const [contacts, customer] = await Promise.all([
    includeContacts
      ? users.select("name", "displayName", "role", "email").limit(300).get()
      : null,
    customerId
      ? users.where("customerRecordId", "==", customerId).where("role", "==", "customer").select().limit(1).get()
      : null,
  ]);

  return NextResponse.json({
    companyId,
    users: (contacts?.docs ?? []).flatMap((doc) => {
      const row = doc.data();
      if (!["owner", "admin", "manager", "accountant", "employee"].includes(row.role)) return [];
      return [{ id: doc.id, role: row.role, name: row.name, displayName: row.displayName, email: row.email }];
    }),
    customerPortalUid: customer?.docs[0]?.id ?? null,
  }, { headers: { "Cache-Control": "private, no-store" } });
}
