import { NextResponse } from "next/server";
import { verifyCompanyBearer } from "@/lib/api-company-auth";
import { computeEffectivePortalAccessForCaller } from "@/lib/portal-effective-access-server";
import { canAccessPortalModule } from "@/lib/portal-permissions";
import { canViewEmployeeInDirectory } from "@/lib/employee-directory-visibility";
import { isEmployeeMembershipRemoved } from "@/lib/employee-membership";

export async function GET(request: Request) {
  try {
    const access = await verifyCompanyBearer(request.headers.get("authorization"), {
      requireNonAnonymous: true,
    });
    if (!access.ok) {
      return NextResponse.json({ error: access.error }, { status: access.status });
    }

    const { db, caller } = access;
    const { permissions, portalRole, employeeId } =
      await computeEffectivePortalAccessForCaller(db, caller);
    if (portalRole !== "manager" || !canAccessPortalModule(permissions, "labor", "read")) {
      return NextResponse.json({ error: "K výkazům nemáte oprávnění." }, { status: 403 });
    }

    const company = db.collection("companies").doc(caller.companyId);
    const [employees, reports] = await Promise.all([
      company.collection("employees")
        .select("authUserId", "isActive", "isVisible", "visibleToUserIds", "membershipStatus", "isDeleted")
        .get(),
      company.collection("daily_work_reports")
        .orderBy("updatedAt", "desc").limit(800)
        .select("employeeId", "employeeName", "date", "status", "hoursFromAttendance", "hoursConfirmed", "description")
        .get(),
    ]);

    const visibleEmployeeIds = new Map<string, string>();
    for (const employee of employees.docs) {
      const row = employee.data();
      if (
        isEmployeeMembershipRemoved(row) ||
        !canViewEmployeeInDirectory({ ...row, id: employee.id }, caller, employeeId ?? caller.employeeId)
      ) continue;
      visibleEmployeeIds.set(employee.id, employee.id);
      if (typeof row.authUserId === "string" && row.authUserId) {
        visibleEmployeeIds.set(row.authUserId, employee.id);
      }
    }

    return NextResponse.json({
      companyId: caller.companyId,
      reports: reports.docs.flatMap((report) => {
        const row = report.data();
        const employeeId = visibleEmployeeIds.get(row.employeeId);
        if (!employeeId) return [];
        return [{
          employeeId,
          employeeName: typeof row.employeeName === "string" ? row.employeeName : "",
          date: typeof row.date === "string" ? row.date : "",
          status: typeof row.status === "string" ? row.status : "",
          hoursFromAttendance: typeof row.hoursFromAttendance === "number" ? row.hoursFromAttendance : null,
          hoursConfirmed: typeof row.hoursConfirmed === "number" ? row.hoursConfirmed : null,
          description: typeof row.description === "string" ? row.description : "",
        }];
      }),
    }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    console.error("[attendance report summary]", error);
    return NextResponse.json({ error: "Denní výkazy se nepodařilo načíst." }, { status: 500 });
  }
}
