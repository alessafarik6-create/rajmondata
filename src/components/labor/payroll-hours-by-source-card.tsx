"use client";

import { useEffect, useMemo, useState } from "react";
import { useUser } from "@/firebase";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import type {
  WorkStatementHoursBySource,
  WorkStatementIntervalRow,
} from "@/lib/labor/employee-work-statement";
import { getLoggedHours, getReviewLabel, type WorkTimeBlockMoney } from "@/lib/employee-money";
import { buildPayrollJobSummary } from "@/lib/labor/payroll-job-summary";

const hoursFormat = new Intl.NumberFormat("cs-CZ", { maximumFractionDigits: 2 });
const timeFormat = new Intl.DateTimeFormat("cs-CZ", {
  hour: "2-digit", minute: "2-digit", timeZone: "Europe/Prague",
});
const hoursLabel = (hours: number) => `${hoursFormat.format(hours)} h`;

function localTimeLabel(iso: string) {
  const instant = Date.parse(iso);
  return Number.isFinite(instant) ? timeFormat.format(instant) : "—";
}

type WorkStatement = {
  hoursBySource: WorkStatementHoursBySource;
  intervalRows: WorkStatementIntervalRow[];
};

export function usePayrollWorkStatement(
  companyId: string | null | undefined,
  employeeId: string | undefined,
  fromIso: string,
  toIso: string,
) {
  const { user } = useUser();
  const key = user && companyId && employeeId
    ? JSON.stringify([user.uid, companyId, employeeId, fromIso, toIso])
    : null;
  const [result, setResult] = useState<{ key: string; data: WorkStatement | null } | null>(null);

  useEffect(() => {
    if (!user || !key || !employeeId) return;
    const controller = new AbortController();
    const load = async () => {
      try {
        const token = await user.getIdToken();
        const qs = new URLSearchParams({ employeeId, from: fromIso, to: toIso });
        const res = await fetch(`/api/company/labor/employee-work-statement?${qs}`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: controller.signal,
        });
        const data = (await res.json()) as Partial<WorkStatement> & { ok?: boolean };
        if (!res.ok || !data.ok || !data.hoursBySource || !Array.isArray(data.intervalRows)) {
          throw new Error("Načtení výkazu selhalo.");
        }
        if (!controller.signal.aborted) {
          setResult({ key, data: { hoursBySource: data.hoursBySource, intervalRows: data.intervalRows } });
        }
      } catch {
        if (!controller.signal.aborted) setResult({ key, data: null });
      }
    };
    void load();
    return () => controller.abort();
  }, [user, key, employeeId, fromIso, toIso]);

  const current = key && result?.key === key ? result : null;
  return { data: current?.data ?? null, loading: Boolean(key && !current) };
}

function jobLabel(row: { jobId: string; jobNumber?: string; jobName?: string }) {
  return [row.jobNumber, row.jobName || row.jobId].filter(Boolean).join(" · ") || "—";
}

export function PayrollHoursBySourceCard({
  statement,
  workBlocks,
  dailyReports,
}: {
  statement: ReturnType<typeof usePayrollWorkStatement>;
  workBlocks: WorkTimeBlockMoney[];
  dailyReports: Record<string, unknown>[];
}) {
  const { data, loading } = statement;
  const jobs = useMemo(
    () => buildPayrollJobSummary(data?.intervalRows ?? [], workBlocks, dailyReports),
    [data, workBlocks, dailyReports],
  );
  const hours = data?.hoursBySource;

  return (
    <Card className="min-w-0 border-slate-200 bg-white">
      <CardHeader className="pb-2">
        <CardTitle className="text-base text-black">Odpracované hodiny podle zdroje</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {hours ? (
          <ul className="grid gap-1 text-sm sm:grid-cols-2">
            <li>Celkem uznáno pro mzdu: <strong>{hoursLabel(hours.recognizedPayableHours)}</strong></li>
            <li>Docházka (terminál): <strong>{hoursLabel(hours.attendanceNetHours)}</strong></li>
            <li>QR zakázky (alokace): <strong>{hoursLabel(hours.qrJobHours)}</strong></li>
            <li>Nepřiřazeno k zakázce: <strong>{hoursLabel(hours.unassignedToJobHours)}</strong></li>
            <li>Terminálové úseky: <strong>{hoursLabel(hours.terminalSegmentHours)}</strong></li>
            <li>Čeká na schválení: <strong>{hoursLabel(hours.pendingApprovalHours)}</strong></li>
          </ul>
        ) : (
          <p role="status" className="text-sm text-slate-700">
            {loading ? "Načítám hodiny a QR záznamy…" : "Hodiny a QR záznamy se nepodařilo načíst."}
          </p>
        )}

        <section>
          <h3 className="mb-1 font-semibold">Odpracované zakázky</h3>
          <p className="mb-2 text-xs text-slate-600">
            Zdroje mohou zachycovat stejnou práci. Hodiny ve sloupcích se nesčítají do výplaty.
          </p>
          {jobs.length > 0 ? (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Zakázka</TableHead>
                  <TableHead>QR</TableHead>
                  <TableHead>Ruční úseky</TableHead>
                  <TableHead>Pracovní výkazy</TableHead>
                  <TableHead>Denní výkazy</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {jobs.map((job) => (
                  <TableRow key={job.jobId}>
                    <TableCell className="font-medium">{jobLabel(job)}</TableCell>
                    <TableCell>{data ? hoursLabel(job.qrMinutes / 60) : "—"}</TableCell>
                    <TableCell>{data ? hoursLabel(job.manualMinutes / 60) : "—"}</TableCell>
                    <TableCell>{hoursLabel(job.blockHours)}</TableCell>
                    <TableCell>{hoursLabel(job.reportHours)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          ) : !loading && (
            <p className="text-sm text-slate-600">V načtených záznamech nejsou přiřazené zakázky.</p>
          )}
        </section>

        {data && (
          <section>
            <h3 className="mb-2 font-semibold">Záznamy z QR kódů a ruční úseky</h3>
            {data.intervalRows.length === 0 ? (
              <p className="text-sm text-slate-600">Za vybrané období tu nejsou žádné záznamy.</p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Datum</TableHead>
                    <TableHead>Zakázka / operace</TableHead>
                    <TableHead>Od–do</TableHead>
                    <TableHead>Trvání</TableHead>
                    <TableHead>Zdroj</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.intervalRows.map((row) => (
                    <TableRow key={row.id}>
                      <TableCell>{row.workDateIso}</TableCell>
                      <TableCell>
                        {jobLabel(row)}
                        {row.operationName && <span className="block text-xs">{row.operationName}</span>}
                      </TableCell>
                      <TableCell className="whitespace-nowrap">
                        {localTimeLabel(row.startedAtIso)}–{row.endedAtIso
                          ? localTimeLabel(row.endedAtIso)
                          : "běží"}
                      </TableCell>
                      <TableCell>{row.isRunning ? "—" : row.durationLabel}</TableCell>
                      <TableCell>{row.source === "qr" ? "QR" : "Ručně"}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </section>
        )}

        {workBlocks.length > 0 && (
          <section>
            <h3 className="mb-2 font-semibold">Pracovní výkazy</h3>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Datum</TableHead>
                  <TableHead>Zakázka / popis práce</TableHead>
                  <TableHead>Vykázáno</TableHead>
                  <TableHead>Stav</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {workBlocks.map((block, index) => (
                  <TableRow key={block.id || index}>
                    <TableCell>{block.date || "—"}</TableCell>
                    <TableCell>
                      {jobLabel({ jobId: block.jobId || "", jobName: block.jobName })}
                      {block.description && <span className="block whitespace-pre-wrap text-xs">{block.description}</span>}
                    </TableCell>
                    <TableCell>{hoursLabel(getLoggedHours(block))}</TableCell>
                    <TableCell>{getReviewLabel(block.reviewStatus)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </section>
        )}
      </CardContent>
    </Card>
  );
}
