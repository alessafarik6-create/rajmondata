"use client";

import { useCallback, useMemo, useState } from "react";
import Link from "next/link";
import { ArrowLeft, Factory, Loader2 } from "lucide-react";
import { useUser } from "@/firebase";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  useProductionActiveWorkers,
  liveProductionWorkedSeconds,
  liveTariffSeconds,
  ProductionActiveWorkersErrorAlert,
  type ActiveProductionWorkerRow,
} from "@/components/production/production-active-workers-dashboard";
import { formatDurationCs } from "@/lib/production-qr/format-duration-cs";
import { formatTimeCs } from "@/lib/production-qr/format-datetime-cs";
import type { ProductionQrDisplayStatus } from "@/lib/production-qr/production-qr-session-types";
import { VYROBA_CARD } from "@/lib/production-mobile-ui";
import { cn } from "@/lib/utils";

function statusBadgeClass(status: ProductionQrDisplayStatus | undefined): string {
  switch (status) {
    case "active":
      return "text-emerald-700 bg-emerald-50 dark:bg-emerald-950/40";
    case "paused_travel":
      return "text-orange-800 bg-orange-50 dark:bg-orange-950/40";
    case "paused_lunch":
      return "text-amber-800 bg-amber-50 dark:bg-amber-950/40";
    case "paused_tariff":
      return "text-slate-700 bg-slate-100 dark:bg-slate-800/60";
    case "ended":
      return "text-slate-500 bg-slate-100 dark:bg-slate-800/40";
    default:
      return "text-emerald-700 bg-emerald-50";
  }
}

export default function ProductionWorkforcePage() {
  const { user } = useUser();
  const getIdToken = useCallback(() => {
    if (!user) return Promise.reject(new Error("Nepřihlášen"));
    return user.getIdToken();
  }, [user]);
  const { workers, loading, status, errorMessage, fetchedAt, retry } = useProductionActiveWorkers(
    user?.uid,
    getIdToken,
    15_000
  );
  const dataReady = status === "ready" || status === "empty";

  const [jobFilter, setJobFilter] = useState("");
  const [employeeFilter, setEmployeeFilter] = useState("");
  const [taskFilter, setTaskFilter] = useState("");

  const filtered = useMemo(() => {
    const jf = jobFilter.trim().toLowerCase();
    const ef = employeeFilter.trim().toLowerCase();
    const tf = taskFilter.trim().toLowerCase();
    return workers.filter((w) => {
      if (jf && !w.jobName.toLowerCase().includes(jf) && !w.jobId.toLowerCase().includes(jf))
        return false;
      if (ef && !w.employeeName.toLowerCase().includes(ef)) return false;
      if (tf && !w.taskName.toLowerCase().includes(tf)) return false;
      return true;
    });
  }, [workers, jobFilter, employeeFilter, taskFilter]);

  const byJob = useMemo(() => {
    const map = new Map<string, { jobName: string; count: number; seconds: number }>();
    for (const w of filtered) {
      const cur = map.get(w.jobId) ?? { jobName: w.jobName, count: 0, seconds: 0 };
      cur.count += 1;
      cur.seconds += liveProductionWorkedSeconds(w, fetchedAt);
      map.set(w.jobId, cur);
    }
    return Array.from(map.entries());
  }, [filtered, fetchedAt]);

  const activelyWorking = dataReady
    ? filtered.filter((w) => w.activelyWorking !== false && !w.isPaused).length
    : null;
  const pausedCount = dataReady ? filtered.filter((w) => w.isPaused).length : null;
  const totalWorkedSeconds = dataReady
    ? filtered.reduce((s, w) => s + liveProductionWorkedSeconds(w, fetchedAt), 0)
    : null;

  return (
    <div className="mx-auto max-w-4xl space-y-4 p-4">
      <div className="flex items-center gap-3">
        <Button asChild variant="outline" size="sm">
          <Link href="/portal/dashboard">
            <ArrowLeft className="h-4 w-4 mr-1" /> Dashboard
          </Link>
        </Button>
        <h1 className="text-xl font-semibold flex items-center gap-2">
          <Factory className="h-5 w-5 text-orange-600" />
          Kdo právě pracuje
        </h1>
      </div>

      <Card className={VYROBA_CARD}>
        <CardHeader>
          <CardTitle className="text-base">Aktivní QR výroba</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-2 sm:grid-cols-3">
            <Input placeholder="Filtr zakázka" value={jobFilter} onChange={(e) => setJobFilter(e.target.value)} />
            <Input placeholder="Filtr zaměstnanec" value={employeeFilter} onChange={(e) => setEmployeeFilter(e.target.value)} />
            <Input placeholder="Filtr úkol" value={taskFilter} onChange={(e) => setTaskFilter(e.target.value)} />
          </div>

          {dataReady ? (
            <p className="text-sm text-muted-foreground">
              Ve výrobě: <strong>{filtered.length}</strong>
              {" · "}
              Aktivně pracuje: <strong className="text-emerald-700">{activelyWorking}</strong>
              {" · "}
              Pozastaveno: <strong className="text-amber-700">{pausedCount}</strong>
              {" · "}
              Součet odpracovaného QR času:{" "}
              <strong>{formatDurationCs(totalWorkedSeconds ?? 0)}</strong>
            </p>
          ) : null}

          <ProductionActiveWorkersErrorAlert
            status={status}
            message={errorMessage}
            onRetry={retry}
          />

          {loading ? (
            <div className="flex justify-center py-8">
              <Loader2 className="h-6 w-6 animate-spin" />
            </div>
          ) : status === "empty" ? (
            <p className="text-sm text-muted-foreground">Žádný zaměstnanec právě nepracuje ve výrobě.</p>
          ) : status === "ready" && filtered.length === 0 ? (
            <p className="text-sm text-muted-foreground">Žádný záznam nevyhovuje zadaným filtrům.</p>
          ) : status === "ready" ? (
            <ul className="space-y-3">
              {filtered.map((w) => (
                <WorkerRow key={w.entryId} w={w} fetchedAt={fetchedAt} />
              ))}
            </ul>
          ) : null}

          {dataReady && byJob.length > 0 ? (
            <div className="border-t pt-4 space-y-2">
              <p className="text-sm font-semibold">Podle zakázky</p>
              <ul className="text-sm space-y-1">
                {byJob.map(([jobId, info]) => (
                  <li key={jobId}>
                    <Link href={`/portal/vyroba/zakazky/${jobId}`} className="text-primary hover:underline">
                      {info.jobName}
                    </Link>
                    {" — "}
                    {info.count} pracovník(ů), {formatDurationCs(info.seconds)} odpracováno (QR)
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </CardContent>
      </Card>
    </div>
  );
}

function WorkerRow({ w, fetchedAt }: { w: ActiveProductionWorkerRow; fetchedAt: number }) {
  const worked = liveProductionWorkedSeconds(w, fetchedAt);
  const tariffSec = liveTariffSeconds(w, fetchedAt);
  const status = w.qrStatus ?? (w.isPaused ? "paused_tariff" : "active");
  const label = w.qrStatusLabel ?? (w.isPaused ? "Pozastaveno" : "Aktivní");
  const startLabel = w.sessionStartedAt ?? w.startedAt;

  return (
    <li
      className={cn(
        "rounded-md border p-3 text-sm",
        status === "active" && "border-emerald-200 dark:border-emerald-900/50",
        status === "paused_lunch" && "border-amber-200 dark:border-amber-900/50",
        status === "paused_travel" && "border-orange-200 dark:border-orange-900/50",
        status === "paused_tariff" && "border-slate-200 dark:border-slate-700"
      )}
    >
      <p className="font-semibold">{w.employeeName}</p>
      <p>
        Zakázka:{" "}
        <Link href={`/portal/vyroba/zakazky/${w.jobId}`} className="text-primary hover:underline">
          {w.jobName}
        </Link>
      </p>
      <p>Úkol: {w.taskName}</p>
      <p className="mt-1">
        <span
          className={cn(
            "inline-block rounded px-2 py-0.5 text-xs font-medium",
            statusBadgeClass(status)
          )}
        >
          {label}
        </span>
      </p>
      {w.activeTariffName ? (
        <p className="text-muted-foreground mt-1">
          Tarif: <strong>{w.activeTariffName}</strong>
          {tariffSec > 0 ? (
            <>
              {" "}
              · Doba tarifu: <span className="tabular-nums">{formatDurationCs(tariffSec)}</span>
            </>
          ) : null}
        </p>
      ) : null}
      <p className="text-muted-foreground tabular-nums mt-1">
        Zahájení QR úkolu: {startLabel ? formatTimeCs(startLabel) : "—"}
        {" · "}
        Odpracováno na úkolu: <strong>{formatDurationCs(worked)}</strong>
      </p>
    </li>
  );
}
