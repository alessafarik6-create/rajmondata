"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Factory, Loader2 } from "lucide-react";
import { DashboardCompactCard } from "@/components/portal/dashboard-compact-card";
import { formatDurationCs } from "@/lib/production-qr/format-duration-cs";
import { formatTimeCs } from "@/lib/production-qr/format-datetime-cs";
import { Button } from "@/components/ui/button";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";

import type { ProductionQrDisplayStatus } from "@/lib/production-qr/production-qr-session-types";

export type ActiveProductionWorkerRow = {
  entryId: string;
  employeeId: string;
  employeeName: string;
  jobId: string;
  jobName: string;
  taskId: string;
  taskName: string;
  startedAt: string | null;
  sessionStartedAt?: string | null;
  runningSeconds: number;
  qrStatus?: ProductionQrDisplayStatus;
  qrStatusLabel?: string;
  activeTariffName?: string | null;
  tariffRunningSeconds?: number;
  isPaused?: boolean;
  activelyWorking?: boolean;
};

export type ProductionActiveWorkersFetchStatus =
  | "idle"
  | "loading"
  | "ready"
  | "empty"
  | "forbidden"
  | "error";

type Props = {
  /** Stabilní identita přihlášeného uživatele (ne nová funkce každý render). */
  authUid: string | null | undefined;
  getIdToken: () => Promise<string>;
  compact?: boolean;
  refreshMs?: number;
};

export function useProductionActiveWorkers(
  authUid: string | null | undefined,
  getIdToken: () => Promise<string>,
  refreshMs = 20_000
) {
  const [workers, setWorkers] = useState<ActiveProductionWorkerRow[]>([]);
  const [status, setStatus] = useState<ProductionActiveWorkersFetchStatus>("idle");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [fetchedAt, setFetchedAt] = useState(0);
  const [, tick] = useState(0);
  const tokenRef = useRef(getIdToken);
  useEffect(() => { tokenRef.current = getIdToken; }, [getIdToken]);
  const retryRef = useRef<() => void>(() => {});

  useEffect(() => {
    const id = window.setInterval(() => tick((n) => n + 1), 1000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    let disposed = false;
    let blocked = false;
    let pending = false;
    let controller: AbortController | undefined;
    setWorkers([]);
    setFetchedAt(0);
    setErrorMessage(null);
    setStatus(authUid ? "loading" : "idle");
    if (!authUid) return;

    const load = async () => {
      if (disposed || blocked || pending) return;
      pending = true;
      controller = new AbortController();
      const signal = controller.signal;
      const timeout = window.setTimeout(() => controller?.abort(), 15000);
      try {
        const token = await tokenRef.current();
        if (disposed || signal.aborted) throw new Error("Timeout");
        const res = await fetch("/api/company/production/active-workers", {
          headers: { Authorization: `Bearer ${token}` },
          cache: "no-store",
          signal,
        });
        const data = await res.json().catch(() => ({}));
        if (disposed) return;
        if (res.status === 401 || res.status === 403) {
          blocked = true;
          setWorkers([]);
          setFetchedAt(0);
          setErrorMessage(data.error || "Nemáte přístup k modulu Výroba.");
          setStatus("forbidden");
          return;
        }
        if (!res.ok || data.ok !== true || !Array.isArray(data.workers)) {
          throw new Error("Nepodařilo se načíst aktivní výrobu.");
        }
        setWorkers(data.workers);
        setFetchedAt(Date.now());
        setErrorMessage(null);
        setStatus(data.workers.length ? "ready" : "empty");
      } catch {
        if (!disposed) {
          setErrorMessage("Nepodařilo se aktualizovat výrobu. Zkuste to znovu.");
          setStatus("error");
        }
      } finally {
        window.clearTimeout(timeout);
        pending = false;
      }
    };
    retryRef.current = () => { blocked = false; void load(); };
    void load();
    const refresh = () => {
      if (document.visibilityState === "visible") void load();
    };
    const interval = window.setInterval(refresh, refreshMs);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      disposed = true;
      controller?.abort();
      retryRef.current = () => {};
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [authUid, refreshMs]);

  const loading = status === "loading" || status === "idle";
  const retry = useCallback(() => retryRef.current(), []);

  return { workers, loading, status, errorMessage, fetchedAt, retry };
}

export function liveProductionWorkedSeconds(
  w: ActiveProductionWorkerRow,
  fetchedAtMs: number,
  nowMs = Date.now()
): number {
  if (w.isPaused) return w.runningSeconds;
  if (w.activelyWorking === false) return w.runningSeconds;
  const drift = Math.max(0, Math.floor((nowMs - fetchedAtMs) / 1000));
  return w.runningSeconds + drift;
}

export function liveTariffSeconds(
  w: ActiveProductionWorkerRow,
  fetchedAtMs: number,
  nowMs = Date.now()
): number {
  const base = w.tariffRunningSeconds ?? 0;
  if (!w.activeTariffName) return base;
  const drift = Math.max(0, Math.floor((nowMs - fetchedAtMs) / 1000));
  return base + drift;
}

export function DashboardProductionActiveCompact(props: Props) {
  const { workers, loading, status, errorMessage, fetchedAt, retry } = useProductionActiveWorkers(
    props.authUid,
    props.getIdToken,
    props.refreshMs ?? 20_000
  );

  return (
    <DashboardCompactCard
      title={`Aktuálně ve výrobě${workers.length ? ` – ${workers.length}` : ""}`}
      icon={<Factory className="h-4 w-4 text-orange-600" />}
      accentClass="border-l-orange-500"
      href="/portal/vyroba/pracujici"
      footerLabel="Zobrazit všechny"
    >
      {loading ? (
        <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
      ) : status === "forbidden" || (status === "error" && workers.length === 0) ? (
        <p className="text-xs text-muted-foreground">{errorMessage ?? "Chyba načtení."}</p>
      ) : workers.length === 0 ? (
        <p className="text-xs text-muted-foreground">Nikdo právě neeviduje QR výrobu.</p>
      ) : (
        <ul className="space-y-2 text-xs">
          {workers.slice(0, 4).map((w) => (
            <li key={w.entryId} className="border-b border-border/40 pb-1.5 last:border-0">
              <p className="font-semibold text-foreground">{w.employeeName}</p>
              <p className="text-muted-foreground truncate">
                <Link href={`/portal/vyroba/zakazky/${w.jobId}`} className="hover:underline">
                  {w.jobName}
                </Link>
                {" · "}
                {w.taskName}
              </p>
              <p className="text-muted-foreground tabular-nums">
                {w.startedAt ? `Od ${formatTimeCs(w.startedAt)}` : "—"}
                {" · "}
                {formatDurationCs(liveProductionWorkedSeconds(w, fetchedAt))}
              </p>
            </li>
          ))}
        </ul>
      )}
      {status === "error" ? (
        <p className="mt-1 text-xs text-muted-foreground">{errorMessage}</p>
      ) : null}
      {status === "error" || status === "forbidden" ? (
        <Button type="button" variant="outline" size="sm" className="mt-2 h-7 text-xs" onClick={retry}>
          Zkusit znovu
        </Button>
      ) : null}
    </DashboardCompactCard>
  );
}

export function ProductionActiveWorkersErrorAlert(props: {
  status: ProductionActiveWorkersFetchStatus;
  message: string | null;
  onRetry: () => void;
}) {
  if (props.status !== "forbidden" && props.status !== "error") return null;
  const title =
    props.status === "forbidden" ? "Nedostatečné oprávnění" : "Chyba načítání";
  return (
    <Alert className="border-orange-400 bg-orange-100 text-orange-950">
      <AlertTitle className="text-orange-950 font-semibold">{title}</AlertTitle>
      <AlertDescription className="text-orange-900">
        {props.message ?? "Nepodařilo se načíst aktivní výrobu."}
      </AlertDescription>
      <Button type="button" variant="outline" size="sm" className="mt-3" onClick={props.onRetry}>
        Zkusit znovu
      </Button>
    </Alert>
  );
}