/**
 * Idempotentní oprava: uživatelé s vazbou na firmu bez platného zaměstnance / s removed členstvím.
 * Použití: npx tsx scripts/repair-employee-org-memberships.ts [--dry-run] [--companyId=ID]
 */
import { FieldValue } from "firebase-admin/firestore";
import { getAdminAuth, getAdminFirestore } from "@/lib/firebase-admin";
import { COMPANIES_COLLECTION, USERS_COLLECTION } from "@/lib/firestore-collections";
import {
  employeeHasActiveOrgAccess,
  isEmployeeMembershipRemoved,
} from "@/lib/employee-membership";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const companyArg = args.find((a) => a.startsWith("--companyId="));
const onlyCompanyId = companyArg ? companyArg.split("=")[1]?.trim() : "";

async function main() {
  const db = getAdminFirestore();
  const auth = getAdminAuth();
  if (!db || !auth) {
    console.error("Firebase Admin není nakonfigurován.");
    process.exit(1);
  }

  const usersSnap = await db.collection(USERS_COLLECTION).get();
  let fixed = 0;
  const ambiguous: string[] = [];
  let skipped = 0;

  for (const userDoc of usersSnap.docs) {
    const user = userDoc.data() as Record<string, unknown>;
    const uid = userDoc.id;
    const companyId = String(user.companyId ?? user.organizationId ?? "").trim();
    if (!companyId) continue;
    if (onlyCompanyId && companyId !== onlyCompanyId) continue;

    const employeeId = String(user.employeeId ?? "").trim();
    const globalRoles = Array.isArray(user.globalRoles) ? user.globalRoles : [];
    if (globalRoles.includes("super_admin")) {
      skipped += 1;
      continue;
    }

    const companySnap = await db.collection(COMPANIES_COLLECTION).doc(companyId).get();
    if (!companySnap.exists) {
      ambiguous.push(`users/${uid}: company ${companyId} neexistuje — ruční kontrola`);
      continue;
    }
    const ownerUid = String(
      companySnap.data()?.ownerId ?? companySnap.data()?.ownerUserId ?? ""
    ).trim();
    if (ownerUid === uid) {
      skipped += 1;
      continue;
    }

    let empDocId = employeeId;
    let emp: Record<string, unknown> | null = null;

    if (employeeId) {
      const empSnap = await db
        .collection(COMPANIES_COLLECTION)
        .doc(companyId)
        .collection("employees")
        .doc(employeeId)
        .get();
      empDocId = employeeId;
      emp = empSnap.exists ? (empSnap.data() as Record<string, unknown>) : null;
    } else {
      const byAuth = await db
        .collection(COMPANIES_COLLECTION)
        .doc(companyId)
        .collection("employees")
        .where("authUserId", "==", uid)
        .limit(2)
        .get();
      if (byAuth.size > 1) {
        ambiguous.push(`users/${uid}: více employees se stejným authUserId`);
        continue;
      }
      if (!byAuth.empty) {
        empDocId = byAuth.docs[0]!.id;
        emp = byAuth.docs[0]!.data() as Record<string, unknown>;
      }
    }

    const needsUnlink = !emp || isEmployeeMembershipRemoved(emp) || !employeeHasActiveOrgAccess(emp);
    if (!needsUnlink) continue;

    const label = `users/${uid} → odkaz na ${companyId} / employee ${empDocId || "—"}`;
    if (dryRun) {
      console.log(`[dry-run] Odebrat vazbu: ${label}`);
      fixed += 1;
      continue;
    }

    await db.collection(USERS_COLLECTION).doc(uid).set(
      {
        companyId: FieldValue.delete(),
        organizationId: FieldValue.delete(),
        employeeId: FieldValue.delete(),
        orgAccessEndedAt: FieldValue.serverTimestamp(),
        orgAccessEndedReason: "repair_orphan_membership",
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    if (emp && empDocId && !isEmployeeMembershipRemoved(emp)) {
      await db
        .collection(COMPANIES_COLLECTION)
        .doc(companyId)
        .collection("employees")
        .doc(empDocId)
        .set(
          {
            membershipStatus: "removed",
            removedAt: FieldValue.serverTimestamp(),
            removedBy: "repair_script",
            isActive: false,
          },
          { merge: true }
        );
    }

    try {
      await auth.revokeRefreshTokens(uid);
    } catch {
      /* ignore */
    }

    console.log(`Opraveno: ${label}`);
    fixed += 1;
  }

  console.log(
    JSON.stringify(
      { dryRun, fixed, skipped, ambiguousCount: ambiguous.length, ambiguous },
      null,
      2
    )
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});