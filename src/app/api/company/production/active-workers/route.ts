import { NextRequest, NextResponse } from "next/server";
import { Timestamp } from "firebase-admin/firestore";
import { verifyCompanyBearer } from "@/lib/api-company-auth";
import { assertProductionPortalReadAccess } from "@/lib/production-portal-access-server";
import { productionTasksCol, productionTimeEntriesCol } from "@/lib/production-qr/production-task-paths";
import {
  loadPausedProductionQrSessions,
  sumProductionWorkedSecondsForTask,
} from "@/lib/production-qr/production-qr-session-server";
import {
  productionQrStatusLabelCs,
  type ProductionQrDisplayStatus,
} from "@/lib/production-qr/production-qr-session-types";
import {
  buildTerminalActiveSegmentMapFromDocs,
  segmentStartMillisFromWorkSegmentData,
  type TerminalActiveSegment,
} from "@/lib/terminal-active-segment";

export type ActiveProductionWorkerApiRow = {
  entryId: string;
  employeeId: string;
  employeeName: string;
  jobId: string;
  jobName: string;
  taskId: string;
  taskName: string;
  startedAt: string | null;
  sessionStartedAt: string | null;
  runningSeconds: number;
  qrStatus: ProductionQrDisplayStatus;
  qrStatusLabel: string;
  activeTariffId: string | null;
  activeTariffName: string | null;
  tariffRunningSeconds: number;
  isPaused: boolean;
  activelyWorking: boolean;
};

export async function GET(request: NextRequest) {
  const startedMs = Date.now();
  const v = await verifyCompanyBearer(request.headers.get("authorization"));
  if (!v.ok) return NextResponse.json({ error: v.error }, { status: v.status });

  const access = await assertProductionPortalReadAccess(v.db, v.caller);
  if (!access.ok) {
    return NextResponse.json({ error: access.error }, { status: access.status });
  }

  const db = v.db;
  const todayIso = new Date().toISOString().split("T")[0]!;
  const now = Date.now();
  const companyId = v.caller.companyId;

  const openSegSnapPromise = db
    .collection("companies")
    .doc(companyId)
    .collection("work_segments")
    .where("date", "==", todayIso)
    .where("closed", "==", false)
    .limit(80)
    .get();

  const [activeSnap, pausedSessions, openSegSnap] = await Promise.all([
    productionTimeEntriesCol(db, companyId).where("endedAt", "==", null).limit(50).get(),
    loadPausedProductionQrSessions(db, companyId, todayIso),
    openSegSnapPromise,
  ]);

  const openSegments = buildTerminalActiveSegmentMapFromDocs(openSegSnap.docs);
  const openSegmentStartMs = new Map<string, number>();
  for (const doc of openSegSnap.docs) {
    const eid = String((doc.data() as { employeeId?: string }).employeeId ?? "");
    if (!eid) continue;
    const ms = segmentStartMillisFromWorkSegmentData(doc.data() as Record<string, unknown>);
    if (ms > 0) openSegmentStartMs.set(eid, ms);
  }

  function tariffSecondsForEmployee(employeeId: string): number {
    const seg = openSegments.get(employeeId);
    if (seg?.sourceType !== "tariff") return 0;
    const startMs = openSegmentStartMs.get(employeeId);
    if (!startMs) return 0;
    return Math.max(0, Math.round((now - startMs) / 1000));
  }

  const workedCache = new Map<string, Promise<number>>();

  function workedSecondsKey(employeeId: string, jobId: string, taskId: string): string {
    return `${employeeId}|${jobId}|${taskId}`;
  }

  function loadWorkedSeconds(employeeId: string, jobId: string, taskId: string): Promise<number> {
    const key = workedSecondsKey(employeeId, jobId, taskId);
    let p = workedCache.get(key);
    if (!p) {
      p = sumProductionWorkedSecondsForTask(db, companyId, employeeId, jobId, taskId, now);
      workedCache.set(key, p);
    }
    return p;
  }

  const pendingRows: {
    entryId: string;
    employeeId: string;
    jobId: string;
    taskId: string;
    startedAt: string | null;
    isPaused: boolean;
    activelyWorking: boolean;
    qrStatus: ProductionQrDisplayStatus;
    sessionStartedAt?: string | null;
    session?: (typeof pausedSessions)[number];
  }[] = [];

  const seenEmployees = new Set<string>();

  for (const doc of activeSnap.docs) {
    const d = doc.data() as Record<string, unknown>;
    const employeeId = String(d.employeeId ?? "");
    const jobId = String(d.jobId ?? "");
    const taskId = String(d.productionTaskId ?? "");
    const startedAt =
      d.startedAt instanceof Timestamp ? d.startedAt.toDate().toISOString() : null;

    if (!employeeId) continue;
    seenEmployees.add(employeeId);
    pendingRows.push({
      entryId: doc.id,
      employeeId,
      jobId,
      taskId,
      startedAt,
      sessionStartedAt: startedAt,
      isPaused: false,
      activelyWorking: true,
      qrStatus: "active",
    });
  }

  for (const session of pausedSessions) {
    if (seenEmployees.has(session.employeeId)) continue;
    seenEmployees.add(session.employeeId);
    pendingRows.push({
      entryId: `paused-${session.employeeId}`,
      employeeId: session.employeeId,
      jobId: session.jobId,
      taskId: session.productionTaskId,
      startedAt: session.sessionStartedAt ?? session.pausedAt ?? null,
      sessionStartedAt: session.sessionStartedAt ?? null,
      isPaused: true,
      activelyWorking: false,
      qrStatus: session.displayStatus,
      session,
    });
  }

  const employeeIds = [...new Set(pendingRows.map((r) => r.employeeId).filter(Boolean))];
  const jobIds = [...new Set(pendingRows.map((r) => r.jobId).filter(Boolean))];

  const empMap = new Map<string, Record<string, unknown>>();
  await Promise.all(
    employeeIds.map(async (id) => {
      const snap = await db
        .collection("companies")
        .doc(companyId)
        .collection("employees")
        .doc(id)
        .get();
      if (snap.exists) empMap.set(id, snap.data() as Record<string, unknown>);
    })
  );

  const jobMap = new Map<string, Record<string, unknown>>();
  await Promise.all(
    jobIds.map(async (jobId) => {
      const snap = await db.collection("companies").doc(companyId).collection("jobs").doc(jobId).get();
      if (snap.exists) jobMap.set(jobId, snap.data() as Record<string, unknown>);
    })
  );

  const taskMap = new Map<string, Record<string, unknown>>();
  const taskKeys = [
    ...new Set(pendingRows.map((r) => (r.jobId && r.taskId ? `${r.jobId}|${r.taskId}` : "")).filter(Boolean)),
  ];
  await Promise.all(
    taskKeys.map(async (key) => {
      const [jobId, taskId] = key.split("|");
      const snap = await productionTasksCol(db, companyId, jobId).doc(taskId).get();
      if (snap.exists) taskMap.set(key, snap.data() as Record<string, unknown>);
    })
  );

  const workedResults = await Promise.all(
    pendingRows.map(async (row) => {
      if (!row.jobId || !row.taskId) return 0;
      return loadWorkedSeconds(row.employeeId, row.jobId, row.taskId);
    })
  );

  const rows: ActiveProductionWorkerApiRow[] = pendingRows.map((row, idx) => {
    const emp = empMap.get(row.employeeId) ?? {};
    const job = row.jobId ? jobMap.get(row.jobId) ?? {} : {};
    const taskKey = row.jobId && row.taskId ? `${row.jobId}|${row.taskId}` : "";
    const task = taskKey ? taskMap.get(taskKey) ?? {} : {};
    const seg = openSegments.get(row.employeeId) as TerminalActiveSegment | undefined;
    const tariffRunningSeconds = tariffSecondsForEmployee(row.employeeId);
    const session = row.session;
    const qrStatus = row.qrStatus;

    return {
      entryId: row.entryId,
      employeeId: row.employeeId,
      employeeName:
        `${String(emp.firstName ?? "")} ${String(emp.lastName ?? "")}`.trim() || row.employeeId,
      jobId: row.jobId,
      jobName: String(
        session?.jobName ?? job.productionInternalLabel ?? job.name ?? row.jobId
      ).trim() || row.jobId,
      taskId: row.taskId,
      taskName: String(session?.taskName ?? task.name ?? row.taskId),
      startedAt: row.startedAt,
      sessionStartedAt: row.sessionStartedAt ?? row.startedAt,
      runningSeconds: workedResults[idx] ?? 0,
      qrStatus,
      qrStatusLabel: productionQrStatusLabelCs(qrStatus),
      activeTariffId:
        seg?.sourceType === "tariff"
          ? seg.tariffId ?? session?.pauseTariffId ?? null
          : session?.pauseTariffId ?? null,
      activeTariffName:
        seg?.sourceType === "tariff"
          ? seg.displayName ?? session?.pauseTariffName ?? null
          : session?.pauseTariffName ?? null,
      tariffRunningSeconds,
      isPaused: row.isPaused,
      activelyWorking: row.activelyWorking,
    };
  });

  const activelyWorkingCount = rows.filter((r) => r.activelyWorking).length;
  const pausedCount = rows.filter((r) => r.isPaused).length;
  const durationMs = Date.now() - startedMs;

  return NextResponse.json({
    ok: true,
    workers: rows,
    summary: {
      total: rows.length,
      activelyWorking: activelyWorkingCount,
      paused: pausedCount,
    },
    meta: { durationMs },
  });
}