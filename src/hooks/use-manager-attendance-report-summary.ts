"use client";

import { useEffect, useState } from "react";
import type { User } from "firebase/auth";

type Report = Record<string, unknown> & { employeeId: string; status: string };
type Result = { key: string; data: Report[] | null; error: boolean };

export function useManagerAttendanceReportSummary(
  user: User | null,
  companyId: string | null | undefined,
  enabled: boolean
) {
  const key = enabled && user && companyId ? JSON.stringify([user.uid, companyId]) : null;
  const [result, setResult] = useState<Result | null>(null);

  useEffect(() => {
    if (!key || !user) return;
    const controller = new AbortController();
    void (async () => {
      const token = await user.getIdToken();
      const response = await fetch("/api/company/daily-work-reports/attendance-summary", {
        headers: { Authorization: `Bearer ${token}` },
        signal: controller.signal,
      });
      if (!response.ok) throw new Error("Denní výkazy se nepodařilo načíst.");
      const body = await response.json() as { companyId: string; reports: Report[] };
      if (body.companyId !== companyId || !Array.isArray(body.reports)) {
        throw new Error("Neplatná odpověď serveru.");
      }
      if (!controller.signal.aborted) setResult({ key, data: body.reports, error: false });
    })().catch(() => {
      if (!controller.signal.aborted) setResult({ key, data: null, error: true });
    });
    return () => controller.abort();
  }, [key, user, companyId]);

  const current = result?.key === key ? result : null;
  return { data: current?.data ?? null, error: current?.error ?? false, isLoading: Boolean(key && !current) };
}
