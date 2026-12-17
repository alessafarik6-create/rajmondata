import { getLoggedHours, type WorkTimeBlockMoney } from "@/lib/employee-money";
import type { WorkStatementIntervalRow } from "@/lib/labor/employee-work-statement";

type ReportJob = { jobId: string; jobName: string; hours: number };

export function payrollDailyReportJobs(report: Record<string, unknown>): ReportJob[] {
  const splits = Array.isArray(report.segmentJobSplits) ? report.segmentJobSplits : [];
  const jobs = splits.flatMap((split): ReportJob[] => {
    const jobId = String(split?.jobId ?? "").trim();
    if (!jobId) return [];
    const hours = Number(split.hours);
    return [{
      jobId,
      jobName: String(split.jobName ?? "").trim(),
      hours: Number.isFinite(hours) && hours > 0 ? hours : 0,
    }];
  });
  if (splits.length > 0) return jobs;

  const jobId = String(report.jobId ?? "").trim() || String(report.primaryJobId ?? "").trim();
  if (!jobId) return [];
  const hours = Number(report.hoursConfirmed ?? report.hoursFromAttendance ?? report.hoursSum);
  return [{
    jobId,
    jobName: String(report.jobName ?? "").trim() || String(report.primaryJobName ?? "").trim(),
    hours: Number.isFinite(hours) && hours > 0 ? hours : 0,
  }];
}

export function buildPayrollJobSummary(
  intervals: readonly WorkStatementIntervalRow[],
  workBlocks: readonly WorkTimeBlockMoney[],
  dailyReports: readonly Record<string, unknown>[],
) {
  const jobs = new Map<string, {
    jobId: string;
    jobName: string;
    jobNumber: string;
    qrMinutes: number;
    manualMinutes: number;
    blockHours: number;
    reportHours: number;
  }>();
  const getJob = (jobId: string, jobName?: string, jobNumber?: string) => {
    const job = jobs.get(jobId) ?? {
      jobId, jobName: "", jobNumber: "", qrMinutes: 0, manualMinutes: 0,
      blockHours: 0, reportHours: 0,
    };
    if (!job.jobName && jobName?.trim() !== jobId) job.jobName = jobName?.trim() || "";
    if (!job.jobNumber && jobNumber) job.jobNumber = jobNumber;
    jobs.set(jobId, job);
    return job;
  };

  for (const interval of intervals) {
    if (!interval.jobId) continue;
    const job = getJob(interval.jobId, interval.jobName, interval.jobNumber);
    if (interval.isRunning) continue;
    if (interval.source === "qr") job.qrMinutes += interval.durationMinutes;
    else job.manualMinutes += interval.durationMinutes;
  }
  for (const block of workBlocks) {
    if (block.jobId) getJob(block.jobId, block.jobName).blockHours += getLoggedHours(block);
  }
  for (const report of dailyReports) {
    for (const allocation of payrollDailyReportJobs(report)) {
      getJob(allocation.jobId, allocation.jobName).reportHours += allocation.hours;
    }
  }

  return [...jobs.values()].sort((a, b) =>
    (a.jobName || a.jobId).localeCompare(b.jobName || b.jobId, "cs")
  );
}
