"use client";

import { useEffect, useState } from "react";
import { collection } from "firebase/firestore";
import { useCollection, useFirestore, useMemoFirebase, useUser } from "@/firebase";
import { usePortalPermissionsOptional } from "@/contexts/portal-permissions-context";

type EmployeeOptionsModule = "overview" | "jobs" | "schedule" | "chat" | "labor" | "employees" | "leads" | "payroll";
type EmployeeOption = Record<string, unknown> & { id: string };
type OptionsResult = {
  key: string;
  data: EmployeeOption[] | null;
  error: Error | null;
};

export function usePortalEmployeeOptions(
  companyId: string | null | undefined,
  moduleId: EmployeeOptionsModule,
  enabled = true
) {
  const { user } = useUser();
  const firestore = useFirestore();
  const permissions = usePortalPermissionsOptional();
  const isManager = permissions?.role === "manager";
  const canRead = permissions?.canRead(moduleId === "payroll" ? "labor" : moduleId) ?? false;

  const query = useMemoFirebase(() => {
    if (!enabled || isManager || !firestore || !companyId) return null;
    return collection(firestore, "companies", companyId, "employees");
  }, [enabled, isManager, firestore, companyId]);
  const firestoreResult = useCollection<EmployeeOption>(query);

  const key = enabled && isManager && canRead && user && companyId
    ? JSON.stringify([user.uid, companyId, moduleId])
    : null;
  const [result, setResult] = useState<OptionsResult | null>(null);

  useEffect(() => {
    if (!key || !user) return;
    const controller = new AbortController();
    void (async () => {
      const token = await user.getIdToken();
      const response = await fetch(`/api/company/employees/options?module=${moduleId}`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`Načtení zaměstnanců selhalo (${response.status}).`);
      const body = await response.json() as { companyId: string; employees: EmployeeOption[] };
      if (body.companyId !== companyId || !Array.isArray(body.employees)) {
        throw new Error("Odpověď neobsahuje zaměstnance přihlášené organizace.");
      }
      if (!controller.signal.aborted) setResult({ key, data: body.employees, error: null });
    })().catch((error: Error) => {
      if (!controller.signal.aborted) setResult({ key, data: null, error });
    });

    return () => controller.abort();
  }, [key, user, companyId, moduleId]);

  if (!isManager) return firestoreResult;
  const current = result?.key === key ? result : null;
  return { data: current?.data ?? null, error: current?.error ?? null, isLoading: Boolean(key && !current) };
}
