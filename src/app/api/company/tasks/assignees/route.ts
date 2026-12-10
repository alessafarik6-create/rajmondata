import { NextResponse } from "next/server";
import { verifyCompanyBearer } from "@/lib/api-company-auth";
import { displayNameFromUserRecord } from "@/lib/chat-participant-profile";

const privilegedRoles = ["owner", "admin", "manager", "accountant"];
const staffRoles = [...privilegedRoles, "employee"];

export async function GET(request: Request) {
  try {
    const access = await verifyCompanyBearer(request.headers.get("authorization"), {
      requireNonAnonymous: true,
    });
    if (!access.ok) {
      return NextResponse.json({ error: access.error }, { status: access.status });
    }

    const { db, caller } = access;
    if (!privilegedRoles.includes(caller.role)) {
      return NextResponse.json({ error: "Nemáte oprávnění." }, { status: 403 });
    }

    const users = await db.collection("users")
      .where("companyId", "==", caller.companyId)
      .select("role", "displayName", "firstName", "lastName", "name", "status", "accountStatus")
      .limit(300)
      .get();

    return NextResponse.json({
      companyId: caller.companyId,
      users: users.docs.flatMap((doc) => {
        const data = doc.data();
        if (!staffRoles.includes(data.role)) return [];
        return [{
          id: doc.id,
          displayName: displayNameFromUserRecord(data),
          role: data.role,
          status: data.status ?? data.accountStatus ?? "",
        }];
      }),
    }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    console.error("[task assignees] Failed to load", error);
    return NextResponse.json({ error: "Řešitele úkolů se nepodařilo načíst." }, { status: 500 });
  }
}
