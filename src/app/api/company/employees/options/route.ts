import { NextResponse } from "next/server";
import { verifyCompanyBearer } from "@/lib/api-company-auth";
import { computeEffectivePortalAccessForCaller } from "@/lib/portal-effective-access-server";
import { canAccessPortalModule } from "@/lib/portal-permissions";
import { resolveCalendarPermissions } from "@/lib/calendar/calendar-access";
import { canViewEmployeeInDirectory, parseEmployeeIsVisibleInDirectory } from "@/lib/employee-directory-visibility";
import { isEmployeeMembershipRemoved } from "@/lib/employee-membership";
import { formatPortalEmployeeListName, isEmployeeActive } from "@/lib/employee-active";

const modules = ["overview", "jobs", "schedule", "chat", "labor", "employees", "leads", "payroll"] as const;

export async function GET(request: Request) {
  try {
    const access = await verifyCompanyBearer(request.headers.get("authorization"), {
      requireNonAnonymous: true,
    });
    if (!access.ok) {
      return NextResponse.json({ error: access.error }, { status: access.status });
    }

    const { caller, db } = access;
    const requestedModule = new URL(request.url).searchParams.get("module");
    const moduleId = modules.find((id) => id === requestedModule);
    if (!moduleId) {
      return NextResponse.json({ error: "Neplatný modul." }, { status: 400 });
    }
    const { permissions, portalRole, employeeId } = await computeEffectivePortalAccessForCaller(db, caller);
    const canRead = moduleId === "schedule"
      ? resolveCalendarPermissions({ role: portalRole, globalRoles: caller.globalRoles }).anyView
      : canAccessPortalModule(permissions, moduleId === "payroll" ? "labor" : moduleId, "read");
    if (portalRole !== "manager" || !canRead) {
      return NextResponse.json({ error: "Nemáte oprávnění." }, { status: 403 });
    }

    const snapshot = await db.collection("companies").doc(caller.companyId).collection("employees")
      .select(
        ...(moduleId === "payroll" ? ["email", "hourlyRate"] : []),
        "authUserId", "userId", "firstName", "lastName", "displayName", "name", "fullName",
        "jobTitle", "position",
        "role", "photoURL", "profileImage", "isActive", "isVisible", "visibleToUserIds",
        "active", "archived", "deletedAt", "isDeleted", "membershipStatus"
      )
      .get();

    const employees = snapshot.docs.flatMap<Record<string, unknown> & { id: string }>((doc) => {
      const row = doc.data();
      if (
        isEmployeeMembershipRemoved(row) ||
        (moduleId !== "payroll" &&
          !canViewEmployeeInDirectory({ ...row, id: doc.id }, caller, employeeId ?? caller.employeeId))
      ) return [];

      const { authUserId, firstName, lastName, displayName, name, jobTitle, position, role, photoURL, profileImage } = row;
      if (moduleId === "payroll") {
        return [{
          id: doc.id,
          authUserId, firstName, lastName, displayName, name, jobTitle, position,
          email: typeof row.email === "string" ? row.email : "",
          hourlyRate: Number(row.hourlyRate) || 0,
          isActive: isEmployeeActive(row),
        }];
      }

      if (moduleId === "employees") {
        return [{
          id: doc.id,
          displayName: formatPortalEmployeeListName({ firstName, lastName, displayName, name }, doc.id),
          position: typeof position === "string" && position.trim()
            ? position
            : typeof jobTitle === "string" ? jobTitle : "",
          role: typeof role === "string" ? role : "",
          isActive: isEmployeeActive(row),
          isVisible: parseEmployeeIsVisibleInDirectory(row),
        }];
      }

      if (moduleId === "leads") {
        return [{
          id: doc.id,
          authUserId: authUserId ?? row.userId,
          firstName, lastName, displayName,
          name: name ?? row.fullName,
          isActive: isEmployeeActive(row),
        }];
      }

      return [{
        id: doc.id,
        authUserId, firstName, lastName, displayName, name, jobTitle, position, role, photoURL, profileImage,
        isActive: isEmployeeActive(row),
      }];
    });

    return NextResponse.json({ companyId: caller.companyId, employees }, {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (error) {
    console.error("[employee options] Failed to load", error);
    return NextResponse.json({ error: "Seznam zaměstnanců se nepodařilo načíst." }, { status: 500 });
  }
}
