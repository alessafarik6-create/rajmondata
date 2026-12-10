"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import { useRouter, usePathname } from "next/navigation";
import { signOut } from "firebase/auth";
import { useUser, useCompany, useFirebase, useDoc, useMemoFirebase, useCollection } from "@/firebase";
import { collection, doc, limit, query, where } from "firebase/firestore";
import { BizForgeSidebar } from "@/components/layout/bizforge-sidebar";
import { CustomerPortalSidebar } from "@/components/layout/customer-portal-sidebar";
import { EmployeePortalSidebar } from "@/components/layout/employee-portal-sidebar";
import { TopHeader } from "@/components/layout/top-header";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { AlertCircle } from "lucide-react";
import { Sheet, SheetContent } from "@/components/ui/sheet";
import {
  releaseDocumentModalLocks,
  releaseDocumentModalLocksAfterTransition,
} from "@/lib/release-modal-locks";
import {
  canAccessCompanyModule,
  getCompanyLicenseModules,
  getEffectiveModulesMerged,
  isCompanyLicenseActive,
  isCompanyLicenseBlocking,
  shouldShowLicensePendingNotice,
} from "@/lib/platform-access";
import {
  userCanAccessProductionPortal,
  userCanAccessWarehousePortal,
} from "@/lib/warehouse-production-access";
import { resolveCameraPermissions } from "@/lib/hikvision/camera-access";
import { ActivitySessionBridge } from "@/components/portal/activity-session-bridge";
import { PortalAnalyticsBeacon } from "@/components/portal/portal-analytics-beacon";
import { SecretaryEmailVoiceOverlay } from "@/components/portal/secretary-email-voice-overlay";
import { AssistantActivityBridge } from "@/components/portal/assistant-activity-bridge";
import { PortalTrialStatusBanner } from "@/components/portal/portal-trial-status-banner";
import {
  PlatformModuleCatalogProvider,
  useMergedPlatformModuleCatalog,
} from "@/contexts/platform-module-catalog-context";
import { PlatformAiBrandingProvider } from "@/contexts/platform-ai-branding-context";
import { isBindableFirestoreInstance } from "@/lib/firestore-instance-guard";
import {
  isConfirmedEmployeeAccessRevoked,
  ORG_ACCESS_ENDED_MESSAGE_CS,
} from "@/lib/employee-membership";
import {
  employeeHasReadAccessToPath,
  resolveEmployeePortalMenuItems,
} from "@/lib/employee-portal-menu-resolver";
import { PwaInstallBanner } from "@/components/pwa/pwa-install-banner";
import { MobilePushPromptSheet } from "@/components/pwa/mobile-push-prompt-sheet";
import { RajmondataAIAssistant } from "@/components/portal/ChatAssistant";
import { OnboardingOverlay } from "@/components/portal/OnboardingOverlay";
import { useIsBelowLg } from "@/hooks/use-mobile";
import { cn } from "@/lib/utils";
import { PortalPermissionsProvider } from "@/contexts/portal-permissions-context";
import { PortalModuleAccessGate } from "@/components/portal/portal-module-access-gate";
import { resolveEffectivePortalPermissions } from "@/lib/portal-permissions";
import { portalPreviewSessionFromFirestore } from "@/lib/portal-preview";
import { PortalPreviewBanner } from "@/components/portal/portal-preview-banner";
import { LeadReminderAlarmHost } from "@/components/leads/lead-reminder-alarm-host";
import { effectivePortalRoleForCaller } from "@/lib/portal-caller-role";

const REDIRECT_GRACE_MS = 2500;
/** Až po inicializaci Firebase — aby „čekání na služby“ nespouštělo falešný timeout. */
const SHELL_LOADING_TIMEOUT_MS = 30000;

export default function PortalLayoutClient({ children }: { children: React.ReactNode }) {
  return (
    <PlatformAiBrandingProvider>
      <PlatformModuleCatalogProvider>
        <PortalLayoutContent>{children}</PortalLayoutContent>
      </PlatformModuleCatalogProvider>
    </PlatformAiBrandingProvider>
  );
}

function PortalLayoutContent({ children }: { children: React.ReactNode }) {
  const { user, isUserLoading, userError } = useUser();
  const { firestore, areServicesAvailable, firebaseConfigError, auth } = useFirebase();
  const router = useRouter();
  const pathname = usePathname();
  const belowLg = useIsBelowLg();
  const hideMobileTopChrome =
    belowLg &&
    (pathname === "/portal/tasks" ||
      pathname === "/portal/employees" ||
      pathname === "/portal/jobs");
  const mobileChatFullBleed =
    belowLg &&
    (pathname === "/portal/chat" || pathname === "/portal/employee/messages");

  const redirectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [authResolved, setAuthResolved] = useState(false);
  const [shellTimedOut, setShellTimedOut] = useState(false);

  /** Po změně route zavřít mobilní menu a uvolnit případné zámky od Radix modalu. */
  useEffect(() => {
    setMobileMenuOpen(false);
    releaseDocumentModalLocks();
    const id = window.requestAnimationFrame(() => releaseDocumentModalLocks());
    return () => window.cancelAnimationFrame(id);
  }, [pathname]);

  const {
    userProfile: profile,
    profileLoading: isProfileLoading,
    profileError,
    companyId,
    company,
    isLoading: companyBootstrapLoading,
    companyDocMissing,
    companyError: companyHookError,
  } = useCompany();

  const platformCatalog = useMergedPlatformModuleCatalog();

  const profileEmployeeRef = useMemoFirebase(() => {
    if (
      !isBindableFirestoreInstance(areServicesAvailable, firestore) ||
      !companyId ||
      !profile?.employeeId
    ) {
      return null;
    }
    return doc(
      firestore,
      "companies",
      companyId,
      "employees",
      String(profile.employeeId)
    );
  }, [areServicesAvailable, firestore, companyId, profile?.employeeId]);
  const {
    data: profileEmployeeRowById,
    isLoading: profileEmployeeRowLoading,
    error: profileEmployeeRowError,
  } = useDoc<Record<string, unknown>>(profileEmployeeRef);

  const profileEmployeeByAuthQuery = useMemoFirebase(() => {
    if (
      !isBindableFirestoreInstance(areServicesAvailable, firestore) ||
      !companyId ||
      !user?.uid ||
      isProfileLoading ||
      (profile?.role === "manager" && Boolean(profile.employeeId) && !profileEmployeeRowError)
    ) {
      return null;
    }
    return query(
      collection(firestore, "companies", companyId, "employees"),
      where("authUserId", "==", user.uid),
      limit(1)
    );
  }, [areServicesAvailable, firestore, companyId, user?.uid, isProfileLoading,
      profile?.role, profile?.employeeId, profileEmployeeRowError]);

  const {
    data: profileEmployeeByAuthRows,
    isLoading: profileEmployeeByAuthLoading,
  } = useCollection<Record<string, unknown>>(profileEmployeeByAuthQuery);

  const profileEmployeeRow = useMemo(() => {
    const byAuth = profileEmployeeByAuthRows?.[0];
    if (byAuth && user?.uid) {
      const authOnDoc = String(byAuth.authUserId ?? "").trim();
      if (authOnDoc === user.uid) return byAuth;
    }
    if (profileEmployeeRowById) {
      const authOnDoc = String(profileEmployeeRowById.authUserId ?? "").trim();
      if (!user?.uid || !authOnDoc || authOnDoc === user.uid) {
        return profileEmployeeRowById;
      }
    }
    return byAuth ?? profileEmployeeRowById ?? null;
  }, [profileEmployeeRowById, profileEmployeeByAuthRows, user?.uid]);

  const previewSession = useMemo(
    () => portalPreviewSessionFromFirestore(profile?.portalPreviewSession),
    [profile?.portalPreviewSession]
  );

  const previewEmployeeRef = useMemoFirebase(() => {
    if (
      !previewSession ||
      !isBindableFirestoreInstance(areServicesAvailable, firestore) ||
      !companyId
    ) {
      return null;
    }
    return doc(
      firestore,
      "companies",
      companyId,
      "employees",
      previewSession.employeeId
    );
  }, [previewSession, areServicesAvailable, firestore, companyId]);

  const { data: previewEmployeeRow, isLoading: previewEmployeeLoading } =
    useDoc<Record<string, unknown>>(previewEmployeeRef);

  const portalContextEmployeeRow = previewSession
    ? previewEmployeeRow ?? null
    : profileEmployeeRow ?? null;

  const companyOwnerUid = useMemo(() => {
    const c = company as { ownerId?: string; ownerUserId?: string } | null | undefined;
    const uid = String(c?.ownerId ?? c?.ownerUserId ?? "").trim();
    return uid || null;
  }, [company]);

  const portalContextRole = useMemo(() => {
    if (!user?.uid) return String(profile?.role ?? "employee");
    const employeeRow = previewSession ? previewEmployeeRow : profileEmployeeRow;
    return effectivePortalRoleForCaller(
      {
        uid: user.uid,
        role: String(profile?.role ?? "employee"),
        globalRoles: previewSession ? [] : (profile?.globalRoles as string[] | undefined) ?? [],
      },
      (employeeRow as Record<string, unknown> | null) ?? null,
      { companyOwnerUid: previewSession ? null : companyOwnerUid }
    );
  }, [
    previewSession,
    previewEmployeeRow,
    profileEmployeeRow,
    profile?.role,
    profile?.globalRoles,
    user?.uid,
    companyOwnerUid,
  ]);

  const portalPermissionsResolved = useMemo(() => {
    if (!profile?.role) return null;
    return resolveEffectivePortalPermissions({
      role: portalContextRole,
      globalRoles: previewSession ? [] : (profile.globalRoles as string[] | undefined),
      employeeDoc: portalContextEmployeeRow,
    });
  }, [
    profile?.role,
    profile?.globalRoles,
    portalContextRole,
    portalContextEmployeeRow,
    previewSession,
  ]);

  const isPortalEmployeeOnly =
    portalContextRole === "employee" &&
    !(Array.isArray(profile?.globalRoles) &&
      profile.globalRoles.includes("super_admin"));

  const isPortalCustomerOnly = profile?.role === "customer";

  const isFirebaseSuperAdmin =
    Array.isArray(profile?.globalRoles) && profile.globalRoles.includes("super_admin");

  const tenantOrganizationIsDeleted =
    company &&
    (company.isDeleted === true ||
      String(company.tenantStatus ?? "").toLowerCase() === "deleted");

  const orgAccessEndedOnProfile =
    String(profile?.orgAccessEndedReason ?? "").trim() === "employee_removed";

  const employeeMembershipResolving =
    profileEmployeeRowLoading || profileEmployeeByAuthLoading;

  const confirmedOrgAccessRevoked = useMemo(() => {
    if (previewSession || isFirebaseSuperAdmin) return false;
    if (user?.uid && companyOwnerUid && user.uid === companyOwnerUid) return false;
    const privilegedRole = ["owner", "admin", "manager", "accountant"].includes(
      String(profile?.role ?? "")
    );
    if (privilegedRole) return false;
    if (!isPortalEmployeeOnly) return false;
    if (employeeMembershipResolving) return false;
    if (!profileEmployeeRow) return false;
    return isConfirmedEmployeeAccessRevoked(profileEmployeeRow);
  }, [
    previewSession,
    isFirebaseSuperAdmin,
    user?.uid,
    companyOwnerUid,
    profile?.role,
    isPortalEmployeeOnly,
    employeeMembershipResolving,
    profileEmployeeRow,
  ]);

  useEffect(() => {
    if (!confirmedOrgAccessRevoked) return;
    try {
      sessionStorage.setItem("rajmondata_org_access_ended", "1");
    } catch {
      /* ignore */
    }
    void signOut(auth);
    router.replace("/login?orgAccessEnded=1");
  }, [confirmedOrgAccessRevoked, auth, router]);

  /** Zákazník smí jen `/portal/customer/*` a sdílená oznámení — žádné firemní doklady, finance, interní zakázky. */
  const isCustomerAllowedBranchPath =
    pathname.startsWith("/portal/customer") ||
    pathname.startsWith("/portal/notifications");

  /** Zaměstnanec — vždy povolené systémové větve; moduly řídí `employeeHasReadAccessToPath`. */
  const isEmployeeAllowedBranchPath =
    pathname.startsWith("/portal/employee") ||
    pathname.startsWith("/portal/notifications") ||
    pathname.startsWith("/portal/help");

  const employeePortalPathAllowed = useMemo(() => {
    if (!isPortalEmployeeOnly) return true;
    if (isEmployeeAllowedBranchPath) return true;
    if (!portalPermissionsResolved) return false;
    return employeeHasReadAccessToPath(pathname, portalPermissionsResolved, {
      role: portalContextRole,
      globalRoles: previewSession ? [] : (profile?.globalRoles as string[] | undefined),
      employeeDoc: portalContextEmployeeRow,
    });
  }, [
    isPortalEmployeeOnly,
    isEmployeeAllowedBranchPath,
    pathname,
    portalPermissionsResolved,
    portalContextRole,
    profile?.globalRoles,
    portalContextEmployeeRow,
    previewSession,
  ]);

  useEffect(() => {
    if (!previewSession || previewEmployeeLoading) return;
    if (pathname.startsWith("/portal/employees") && pathname === "/portal/employees") {
      router.replace("/portal/dashboard");
    }
  }, [previewSession, previewEmployeeLoading, pathname, router]);

  /** Načítání profilu z Firestore — bez automatického doplňování dokumentu (žádný nový auth účet). */
  const waitingForProfileResolution = isProfileLoading;

  useEffect(() => {
    if (process.env.NODE_ENV !== "development") return;
    console.log("[PortalLayout] modal / loading", {
      pathname,
      mobileMenuOpen,
      isProfileLoading,
      isUserLoading,
      isPortalEmployeeOnly,
      isEmployeeAllowedBranchPath,
      waitingForProfileResolution,
      hasProfile: !!profile,
      profileError: profileError?.message ?? null,
    });
  }, [
    pathname,
    mobileMenuOpen,
    isProfileLoading,
    isUserLoading,
    isPortalEmployeeOnly,
    isEmployeeAllowedBranchPath,
    waitingForProfileResolution,
    profile,
    profileError,
  ]);

  useEffect(() => {
    if (!mobileMenuOpen) {
      releaseDocumentModalLocks();
    }
  }, [mobileMenuOpen]);

  useEffect(() => {
    if (!profile || isProfileLoading) return;
    if (!isPortalEmployeeOnly) return;
    if (employeePortalPathAllowed) return;
    router.replace("/portal/employee");
  }, [
    profile,
    isProfileLoading,
    isPortalEmployeeOnly,
    employeePortalPathAllowed,
    router,
  ]);

  useEffect(() => {
    if (!profile || isProfileLoading) return;
    if (profile.role !== "customer") return;
    if (pathname.startsWith("/portal/customer")) return;
    router.replace("/portal/customer");
  }, [profile, isProfileLoading, pathname, router]);

  /** Moduly sklad / výroba — licence + role / přiřazení zaměstnance; blokace přímého URL. */
  useEffect(() => {
    if (!profile || isProfileLoading || !company) return;
    const skladPath = pathname.startsWith("/portal/sklad");
    const vyrobaPath = pathname.startsWith("/portal/vyroba");
    if (!skladPath && !vyrobaPath) return;
    const deniedHome =
      portalContextRole === "employee" ? "/portal/employee" : "/portal/dashboard";

    if (skladPath) {
      if (!canAccessCompanyModule(company, "sklad", platformCatalog)) {
        router.replace(deniedHome);
        return;
      }
      if (
        !userCanAccessWarehousePortal({
          role: portalContextRole,
          globalRoles: previewSession ? [] : (profile.globalRoles as string[] | undefined),
          employeeRow: portalContextEmployeeRow as { canAccessWarehouse?: boolean } | null,
        })
      ) {
        router.replace(deniedHome);
        return;
      }
    }
    if (vyrobaPath) {
      if (!canAccessCompanyModule(company, "vyroba", platformCatalog)) {
        router.replace(deniedHome);
        return;
      }
      if (
        !userCanAccessProductionPortal({
          role: portalContextRole,
          globalRoles: previewSession ? [] : (profile.globalRoles as string[] | undefined),
          employeeRow: portalContextEmployeeRow as { canAccessProduction?: boolean } | null,
        })
      ) {
        router.replace(deniedHome);
        return;
      }
    }
    if (pathname.startsWith("/portal/cameras")) {
      if (!canAccessCompanyModule(company, "cameras", platformCatalog)) {
        router.replace(deniedHome);
        return;
      }
      const cam = resolveCameraPermissions({
        role: portalContextRole,
        globalRoles: previewSession ? [] : (profile.globalRoles as string[] | undefined),
        employeeDoc: portalContextEmployeeRow,
        portalModuleCamerasLevel: portalPermissionsResolved?.cameras ?? "none",
      });
      if (!cam.view) {
        router.replace(deniedHome);
      }
    }
  }, [
    profile,
    isProfileLoading,
    company,
    pathname,
    router,
    portalContextEmployeeRow,
    portalContextRole,
    previewSession,
    platformCatalog,
    portalPermissionsResolved,
  ]);

  /** Blokace přímého URL podle portalModulePermissions (stejná logika jako menu). */
  useEffect(() => {
    if (!profile || isProfileLoading || !company) return;
    if (!isPortalEmployeeOnly || !portalPermissionsResolved) return;
    if (employeePortalPathAllowed) return;
    router.replace("/portal/employee");
  }, [
    profile,
    isProfileLoading,
    company,
    isPortalEmployeeOnly,
    portalPermissionsResolved,
    employeePortalPathAllowed,
    router,
  ]);

  useEffect(() => {
    if (process.env.NODE_ENV !== "development") return;
    if (!isPortalEmployeeOnly || !company || !portalPermissionsResolved) return;
    const effectiveModules = getEffectiveModulesMerged(company);
    const menuItems = resolveEmployeePortalMenuItems({
      visibilityCtx: {
        role: String(profile?.role || "employee"),
        globalRoles: profile?.globalRoles as string[] | undefined,
        company,
        effectiveModules,
        platformCatalog,
        employeeRow: profileEmployeeRow ?? null,
      },
      permissions: portalPermissionsResolved,
      role: String(profile?.role || "employee"),
      globalRoles: profile?.globalRoles as string[] | undefined,
      employeeDoc: profileEmployeeRow ?? null,
    });
    console.log("[PortalLayout] employee permissions", {
      employeeId: profile?.employeeId ?? null,
      companyId,
      portalModulePermissions: profileEmployeeRow?.portalModulePermissions ?? null,
      resolvedPermissions: portalPermissionsResolved,
      menuItems: menuItems.map((i) => i.label),
    });
  }, [
    isPortalEmployeeOnly,
    company,
    companyId,
    platformCatalog,
    portalPermissionsResolved,
    profile?.employeeId,
    profile?.role,
    profile?.globalRoles,
    profileEmployeeRow,
  ]);

  useEffect(() => {
    if (process.env.NODE_ENV !== "development" || !company || !companyId) return;
    const effectiveModules = getEffectiveModulesMerged(company);
    console.log("company (merged):", company);
    console.log("organization.modules (top-level):", company.modules);
    console.log("license.modules (nested):", getCompanyLicenseModules(company));
    console.log("effectiveModules (license layer ∪ org, +aliasy):", effectiveModules);
    console.log("company.license:", company.license);
    console.log("company.license.status:", company.license?.status);
    console.log("[Portal license debug]", {
      companyId,
      role: profile?.role ?? null,
      isCompanyLicenseActive: isCompanyLicenseActive(company),
      isCompanyLicenseBlocking: isCompanyLicenseBlocking(company),
      shouldShowLicensePendingNotice: shouldShowLicensePendingNotice(company),
      canAccessCompanyModuleSklad: canAccessCompanyModule(company, "sklad", platformCatalog),
      canAccessCompanyModuleVyroba: canAccessCompanyModule(company, "vyroba", platformCatalog),
    });
  }, [company, companyId, platformCatalog, profile?.role]);

  useEffect(() => {
    if (isUserLoading) {
      setAuthResolved(false);
      if (redirectTimerRef.current) {
        clearTimeout(redirectTimerRef.current);
        redirectTimerRef.current = null;
      }
      return;
    }

    if (user) {
      setAuthResolved(true);
      if (redirectTimerRef.current) {
        clearTimeout(redirectTimerRef.current);
        redirectTimerRef.current = null;
      }
      return;
    }

    if (redirectTimerRef.current) {
      clearTimeout(redirectTimerRef.current);
    }

    redirectTimerRef.current = setTimeout(() => {
      setAuthResolved(true);
      router.replace("/login");
    }, REDIRECT_GRACE_MS);

    return () => {
      if (redirectTimerRef.current) {
        clearTimeout(redirectTimerRef.current);
        redirectTimerRef.current = null;
      }
    };
  }, [user, isUserLoading, router]);

  /**
   * Timeout až po připravení Firebase klienta — jinak 8–30 s „mrtvý“ stav jen kvůli pomalé inicializaci.
   * Při chybě env (firebaseConfigError) timer stejně poběží, aby šlo uniknout z rozbitého stavu.
   */
  useEffect(() => {
    if (!firebaseConfigError && !areServicesAvailable) {
      setShellTimedOut(false);
      return;
    }
    const t = window.setTimeout(() => setShellTimedOut(true), SHELL_LOADING_TIMEOUT_MS);
    return () => window.clearTimeout(t);
  }, [areServicesAvailable, firebaseConfigError, pathname]);

  /** Po úspěšném načtení obalu resetovat příznak timeoutu (uživatel nemá „zaseknutý“ shell). */
  useEffect(() => {
    if (
      user &&
      profile &&
      companyId &&
      !isUserLoading &&
      !isProfileLoading &&
      !companyBootstrapLoading &&
      !waitingForProfileResolution
    ) {
      setShellTimedOut(false);
    }
  }, [
    user,
    profile,
    companyId,
    isUserLoading,
    isProfileLoading,
    companyBootstrapLoading,
    waitingForProfileResolution,
  ]);

  useEffect(() => {
    if (process.env.NODE_ENV === "development") {
      console.log(
        "[PortalLayout] Auto auth creation disabled — ensureUserFirestoreDocument removed from portal layout"
      );
    }
  }, []);

  const shellTimeoutUi = (
    <div className="min-h-screen bg-background flex flex-col items-center justify-center gap-4 px-4 py-8">
      <Alert variant="destructive" className="max-w-lg w-full border-destructive/60">
        <AlertCircle className="h-4 w-4" />
        <AlertTitle>Načítání trvá příliš dlouho</AlertTitle>
        <AlertDescription>
          Zkuste obnovit stránku nebo se znovu přihlásit. Pokud problém přetrvává, zkontrolujte připojení
          a oprávnění účtu ve Firestore.
        </AlertDescription>
      </Alert>
      <div className="flex flex-col sm:flex-row gap-2 w-full max-w-lg">
        <Button type="button" className="min-h-11 flex-1" onClick={() => window.location.reload()}>
          Obnovit stránku
        </Button>
        <Button
          type="button"
          variant="outline"
          className="min-h-11 flex-1 border-border"
          onClick={() => router.replace("/login")}
        >
          Přihlásit se
        </Button>
      </div>
    </div>
  );

  const spinner = (label: string) => (
    <div className="min-h-screen bg-background flex flex-col items-center justify-center gap-4 px-4">
      <div
        className="w-10 h-10 border-4 border-primary border-t-transparent rounded-full animate-spin"
        aria-label={label}
      />
      <p className="text-sm text-muted-foreground text-center max-w-sm">{label}</p>
    </div>
  );

  if (userError) {
    return (
      <div className="min-h-screen bg-background flex items-center justify-center p-4">
        <Alert variant="destructive" className="max-w-xl border-destructive/60">
          <AlertCircle className="h-4 w-4" />
          <AlertTitle>Chyba ověření účtu</AlertTitle>
          <AlertDescription>{userError.message}</AlertDescription>
        </Alert>
      </div>
    );
  }

  if (isUserLoading || (!authResolved && !user)) {
    if (shellTimedOut) {
      return shellTimeoutUi;
    }
    return spinner("Ověřování přihlášení…");
  }

  if (!user) {
    return (
      <div className="min-h-screen bg-background flex flex-col items-center justify-center gap-4 px-4">
        <p className="text-sm text-muted-foreground text-center">
          Nejste přihlášeni. Přesměrování na přihlášení…
        </p>
        <Button type="button" variant="outline" className="min-h-11" onClick={() => router.replace("/login")}>
          Přihlásit se
        </Button>
      </div>
    );
  }

  if (profileError) {
    return (
      <div className="min-h-screen bg-background flex items-center justify-center p-4">
        <Alert variant="destructive" className="max-w-xl border-destructive/60">
          <AlertCircle className="h-4 w-4" />
          <AlertTitle>Profil se nepodařilo načíst</AlertTitle>
          <AlertDescription>
            Firestore odmítl přístup k dokumentu uživatele nebo došlo k chybě:{" "}
            {profileError.message}
            <span className="block mt-2 text-xs opacity-90">
              Zkontrolujte pravidla Firestore a přihlášení.
            </span>
          </AlertDescription>
        </Alert>
      </div>
    );
  }

  if (waitingForProfileResolution) {
    if (shellTimedOut) {
      return shellTimeoutUi;
    }
    return spinner("Načítání profilu…");
  }

  if (!profile) {
    return (
      <div className="min-h-screen bg-background flex items-center justify-center p-4">
        <Alert className="max-w-xl border-amber-500/50 bg-amber-500/10 text-amber-950 dark:text-amber-100 dark:border-amber-500/40 dark:bg-amber-500/10">
          <AlertCircle className="h-4 w-4 text-amber-700 dark:text-amber-400" />
          <AlertTitle>Uživatelský profil neexistuje</AlertTitle>
          <AlertDescription className="text-amber-950/90 dark:text-amber-50/90">
            V databázi chybí dokument{" "}
            <code className="text-xs rounded bg-background/80 dark:bg-background/30 px-1 py-0.5">
              users/{user.uid}
            </code>
            . Účet je v přihlášení, ale záznam ve Firestore nebyl vytvořen (např. nedokončená registrace).
            <span className="block mt-3 text-sm">
              Odhlaste se a přihlaste znovu, nebo kontaktujte administrátora.
            </span>
          </AlertDescription>
        </Alert>
      </div>
    );
  }

  if (!companyId) {
    return (
      <div className="min-h-screen bg-background flex items-center justify-center p-4">
        <Alert variant="destructive" className="max-w-xl border-destructive/60">
          <AlertCircle className="h-4 w-4" />
          <AlertTitle>
            {orgAccessEndedOnProfile ? "Přístup do organizace ukončen" : "Uživatel nemá přiřazenou firmu"}
          </AlertTitle>
          <AlertDescription>
            {orgAccessEndedOnProfile
              ? ORG_ACCESS_ENDED_MESSAGE_CS
              : "V profilu chybí platné companyId. Kontaktujte administrátora nebo se odhlaste a přihlaste znovu."}
          </AlertDescription>
        </Alert>
      </div>
    );
  }

  if (confirmedOrgAccessRevoked) {
    return spinner("Ukončování přístupu do organizace…");
  }

  if (
    isPortalEmployeeOnly &&
    !employeeMembershipResolving &&
    !profileEmployeeRow &&
    !profileEmployeeRowError &&
    profile?.employeeId
  ) {
    return (
      <div className="min-h-screen bg-background flex flex-col items-center justify-center gap-4 p-4">
        <Alert className="max-w-xl border-orange-400/60 bg-orange-50 text-orange-950 dark:bg-orange-950/20 dark:text-orange-50">
          <AlertCircle className="h-4 w-4 text-orange-700 dark:text-orange-300" />
          <AlertTitle>Profil zaměstnance se nepodařilo načíst</AlertTitle>
          <AlertDescription className="text-orange-900 dark:text-orange-100">
            Nepodařilo se ověřit vaše členství v organizaci. Zkuste obnovit stránku. Pokud problém
            přetrvává, kontaktujte správce organizace.
          </AlertDescription>
        </Alert>
        <Button type="button" variant="outline" onClick={() => window.location.reload()}>
          Obnovit stránku
        </Button>
      </div>
    );
  }

  if (companyBootstrapLoading) {
    if (shellTimedOut) {
      return shellTimeoutUi;
    }
    return spinner("Načítání firmy…");
  }

  if (companyDocMissing) {
    return (
      <div className="min-h-screen bg-background flex items-center justify-center p-4">
        <Alert variant="destructive" className="max-w-xl border-destructive/60">
          <AlertCircle className="h-4 w-4" />
          <AlertTitle>Firma neexistuje</AlertTitle>
          <AlertDescription>
            V databázi chybí dokument firmy pro{" "}
            <code className="text-xs rounded bg-background/80 px-1 py-0.5">
              companies/{companyId}
            </code>
            . Účet odkazuje na neexistující organizaci. Kontaktujte administrátora nebo podporu.
          </AlertDescription>
        </Alert>
      </div>
    );
  }

  if (tenantOrganizationIsDeleted && !isFirebaseSuperAdmin) {
    return (
      <div className="min-h-screen bg-background flex flex-col items-center justify-center gap-4 p-4">
        <Alert className="max-w-xl border-amber-500/50 bg-amber-500/10 text-amber-950 dark:text-amber-100 dark:border-amber-500/40 dark:bg-amber-500/10">
          <AlertCircle className="h-4 w-4 text-amber-700 dark:text-amber-400" />
          <AlertTitle>Organizace není dostupná</AlertTitle>
          <AlertDescription className="text-amber-950/90 dark:text-amber-50/90">
            Organizace je smazaná a čeká na trvalé odstranění. Kontaktujte podporu.
          </AlertDescription>
        </Alert>
        <Button
          type="button"
          variant="outline"
          className="min-h-11"
          onClick={() => void signOut(auth)}
        >
          Odhlásit se
        </Button>
      </div>
    );
  }

  if (companyHookError) {
    return (
      <div className="min-h-screen bg-background flex items-center justify-center p-4">
        <Alert variant="destructive" className="max-w-xl border-destructive/60">
          <AlertCircle className="h-4 w-4" />
          <AlertTitle>Firmu nelze načíst</AlertTitle>
          <AlertDescription>
            {companyHookError.message}
            <span className="block mt-2 text-xs opacity-90">
              Zkontrolujte pravidla Firestore a oprávnění účtu.
            </span>
          </AlertDescription>
        </Alert>
      </div>
    );
  }

  if (isPortalEmployeeOnly && !employeePortalPathAllowed) {
    if (shellTimedOut) {
      return (
        <div className="min-h-screen bg-background flex flex-col items-center justify-center gap-4 px-4">
          <p className="text-sm text-muted-foreground text-center">
            Přesměrování na zaměstnanecký portál se nepodařilo dokončit.
          </p>
          <Button type="button" onClick={() => router.replace("/portal/employee")}>
            Otevřít zaměstnanecký portál
          </Button>
        </div>
      );
    }
    return spinner("Otevírám zaměstnanecký portál…");
  }

  if (isPortalCustomerOnly && !isCustomerAllowedBranchPath) {
    if (shellTimedOut) {
      return (
        <div className="min-h-screen bg-background flex flex-col items-center justify-center gap-4 px-4">
          <p className="text-sm text-muted-foreground text-center">
            Tato část portálu není pro zákazníky dostupná.
          </p>
          <Button type="button" onClick={() => router.replace("/portal/customer")}>
            Otevřít klientský portál
          </Button>
        </div>
      );
    }
    return spinner("Otevírám klientský portál…");
  }

  const openMobileMenu = () => {
    releaseDocumentModalLocks();
    setMobileMenuOpen(true);
  };

  const closeMobileMenu = () => {
    setMobileMenuOpen(false);
    releaseDocumentModalLocks();
    releaseDocumentModalLocksAfterTransition(350);
  };

  const renderSidebar = (mobileClose?: () => void) =>
    isPortalEmployeeOnly ? (
      <EmployeePortalSidebar mobileSheetClose={mobileClose} />
    ) : isPortalCustomerOnly ? (
      <CustomerPortalSidebar mobileSheetClose={mobileClose} />
    ) : (
      <BizForgeSidebar mobileSheetClose={mobileClose} />
    );

  const licenseNotice = (() => {
    if (isPortalEmployeeOnly || isPortalCustomerOnly || !company) return null;
    if (isCompanyLicenseActive(company)) return null;

    if (shouldShowLicensePendingNotice(company)) {
      return (
        <Alert className="mb-4 border-amber-300 bg-amber-50 text-slate-900 shadow-sm dark:border-amber-400 dark:bg-amber-950/40 dark:text-amber-50">
          <AlertCircle className="h-4 w-4 text-amber-700 dark:text-amber-300" />
          <AlertTitle className="text-slate-900 dark:text-amber-50">Licence čeká na schválení</AlertTitle>
          <AlertDescription className="text-slate-800 dark:text-amber-50/90">
            Účet firmy zatím nebyl aktivován superadministrátorem. Placené moduly jsou vypnuté, dokud neproběhne
            aktivace licence.
          </AlertDescription>
        </Alert>
      );
    }
    if (isCompanyLicenseBlocking(company)) {
      return (
        <Alert variant="destructive" className="mb-4 border-destructive/50">
          <AlertCircle className="h-4 w-4" />
          <AlertTitle>Licence není aktivní</AlertTitle>
          <AlertDescription>
            Přístup k placeným modulům je omezený. Pro aktivaci nebo prodloužení kontaktujte podporu nebo
            administrátora platformy.
          </AlertDescription>
        </Alert>
      );
    }
    return null;
  })();

  const trialBanner =
    !isPortalEmployeeOnly && !isPortalCustomerOnly && company && isCompanyLicenseActive(company) ? (
      <PortalTrialStatusBanner
        trialEndsAt={
          (company as { trialEndsAt?: string | null }).trialEndsAt ??
          (company.platformLicense as { trialEndsAt?: string | null } | undefined)?.trialEndsAt
        }
        subscriptionStatus={
          (company as { subscriptionStatus?: string | null }).subscriptionStatus ??
          (company.platformLicense as { subscriptionStatus?: string | null } | undefined)
            ?.subscriptionStatus
        }
      />
    ) : null;

  return (
    <div className="flex min-h-screen bg-background text-foreground">
      {user && companyId ? <ActivitySessionBridge /> : null}
      {user && companyId ? <PortalAnalyticsBeacon /> : null}
      {user && companyId ? <AssistantActivityBridge /> : null}
      {user && companyId ? <SecretaryEmailVoiceOverlay /> : null}
      <aside className="hidden print:hidden lg:block shrink-0">
        {renderSidebar()}
      </aside>

      {belowLg ? (
        <Sheet
          open={mobileMenuOpen}
          onOpenChange={(open) => {
            setMobileMenuOpen(open);
            if (!open) {
              releaseDocumentModalLocks();
              releaseDocumentModalLocksAfterTransition(350);
            }
          }}
          modal
        >
          <SheetContent
            side="left"
            className="w-[min(280px,85vw)] max-w-full p-0 bg-sidebar border-sidebar-border rounded-r-lg z-[100] [&>button]:text-sidebar-foreground [&>button]:hover:bg-sidebar-accent [&>button]:hover:text-sidebar-primary"
          >
            <div className="flex flex-col h-full overflow-y-auto overscroll-contain">
              {renderSidebar(closeMobileMenu)}
            </div>
          </SheetContent>
        </Sheet>
      ) : null}

      <div
        className={cn(
          "flex-1 flex flex-col min-w-0 bg-slate-100 text-slate-900 dark:bg-background dark:text-foreground",
          mobileChatFullBleed ? "h-[100dvh] max-h-[100dvh] overflow-hidden" : "min-h-screen"
        )}
        data-portal-content
      >
        <PwaInstallBanner />
        {previewSession ? (
          <PortalPreviewBanner
            displayName={previewSession.displayName}
            subjectEmployeeId={previewSession.employeeId}
          />
        ) : null}
        {!hideMobileTopChrome ? (
          <TopHeader onOpenMobileMenu={openMobileMenu} />
        ) : null}
        <main
          className={cn(
            "flex-1 overflow-x-hidden min-w-0 print:p-2",
            mobileChatFullBleed
              ? "flex flex-col flex-1 min-h-0 overflow-hidden px-0 py-0"
              : "overflow-y-auto",
            !mobileChatFullBleed &&
              (hideMobileTopChrome
                ? "px-0 py-0"
                : "px-3 py-3 sm:px-4 sm:py-4 md:px-6 md:py-6 lg:px-8 lg:py-8")
          )}
        >
          {trialBanner}
          {licenseNotice}
          {profile?.role ? (
            <PortalPermissionsProvider
              role={portalContextRole}
              globalRoles={
                previewSession ? [] : (profile.globalRoles as string[] | undefined)
              }
              employeeDoc={portalContextEmployeeRow}
            >
              <PortalModuleAccessGate
                pathname={pathname}
                role={portalContextRole}
                globalRoles={
                  previewSession ? [] : (profile.globalRoles as string[] | undefined)
                }
                employeeDoc={portalContextEmployeeRow}
              >
                {children}
              </PortalModuleAccessGate>
            </PortalPermissionsProvider>
          ) : (
            children
          )}
        </main>
      </div>
      {!isPortalCustomerOnly && user ? (
        <LeadReminderAlarmHost canProcess={Boolean(
          portalPermissionsResolved && portalPermissionsResolved.leads !== "none"
        )} />
      ) : null}
      <RajmondataAIAssistant tutorEnabled={!isPortalEmployeeOnly && !isPortalCustomerOnly} />
      <OnboardingOverlay enabled={!isPortalEmployeeOnly && !isPortalCustomerOnly} />
      <MobilePushPromptSheet
        enabled={Boolean(user && authResolved && !isProfileLoading && profile)}
      />
    </div>
  );
}
