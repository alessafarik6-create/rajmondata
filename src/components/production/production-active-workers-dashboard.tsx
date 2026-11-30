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
  const pollingBlockedRef = useRef(false);

  useEffect(() => {
    const tickId = window.setInterval(() => tick((n) => n + 1), 1000);
    return () => window.clearInterval(tickId);
  }, []);

  const load = useCallback(async () => {
    if (!authUid) {
      setStatus("idle");
      return;
    }
    if (pollingBlockedRef.current) return;

    setStatus((s) => (s === "ready" || s === "empty" ? s : "loading"));

    try {
      const token = await getIdToken();
      const res = await fetch("/api/company/production/active-workers", {
        headers: { Authorization: `Bearer ${token}` },
        cache: "no-store",
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        workers?: ActiveProductionWorkerRow[];
        error?: string;
      };

      if (res.status === 403) {
        pollingBlockedRef.current = true;
        setWorkers([]);
        setErrorMessage(
          typeof data.error === "string" ? data.error : "Nemáte přístup k modulu Výroba."
        );
        setStatus("forbidden");
        return;
      }

      if (!res.ok || data.ok !== true) {
        setErrorMessage(
          typeof data.error === "string" ? data.error : "Nepodařilo se načíst aktivní výrobu."
        );
        setStatus("error");
        return;
      }

      const list = Array.isArray(data.workers) ? data.workers : [];
      setWorkers(list);
      setFetchedAt(Date.now());
      setErrorMessage(null);
      setStatus(list.length > 0 ? "ready" : "empty");
    } catch {
      setErrorMessage("Nepodařilo se načíst aktivní výrobu. Zkontrolujte připojení.");
      setStatus("error");
    }
  }, [authUid, getIdToken]);

  useEffect(() => {
    if (!authUid) {
      setStatus("idle");
      setWorkers([]);
      return;
    }
    pollingBlockedRef.current = false;
    setStatus("loading");
    void load();

    const intervalId = window.setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, refreshMs);

    const onVis = () => {
      if (document.visibilityState === "visible") void load();
    };
    document.addEventListener("visibilitychange", onVis);

    return () => {
      window.clearInterval(intervalId);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [authUid, refreshMs, load]);

  const loading = status === "loading" || status === "idle";

  const retry = useCallback(() => {
    pollingBlockedRef.current = false;
    setStatus("loading");
    void load();
  }, [load]);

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
      ) : status === "forbidden" || status === "error" ? (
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