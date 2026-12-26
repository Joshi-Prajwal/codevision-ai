import type { Engine, ScanJob, ScanStatus, SeverityCounts } from "./types";

// The mock queue driver. With an API configured, the /ws/queue stream drives the queue instead.

const ACTIVE: ScanStatus[] = ["cloning", "reviewing", "security", "validating"];
/** Jobs scanned in parallel; the rest wait in turn. */
export const CONCURRENCY = 3;

export const isActive = (job: ScanJob) => ACTIVE.includes(job.status);
/** Scanning proper (engines running) — excludes cloning. */
export const isScanning = (job: ScanJob) => job.status === "reviewing" || job.status === "security" || job.status === "validating";

/**
 * Stage for a running job's overall progress (0–100). Cloning is the first 15%,
 * validating the last 10%; the middle is split across the selected engines.
 */
export function stageFor(progress: number, engines: Engine[] = ["review", "security"]): ScanStatus {
  if (progress >= 100) return "done";
  if (progress >= 90) return "validating";
  if (progress < 15) return "cloning";
  const stages: ScanStatus[] = [];
  if (engines.includes("review")) stages.push("reviewing");
  if (engines.includes("security")) stages.push("security");
  if (stages.length === 0) return "validating";
  const slice = 75 / stages.length;
  return stages[Math.min(stages.length - 1, Math.floor((progress - 15) / slice))];
}

/** Where a running job is within its current stage, 0–1 (for partial results). */
export function stageProgress(job: ScanJob): number {
  if (!isActive(job)) return job.status === "done" ? 1 : 0;
  const engines = job.engines ?? ["review", "security"];
  const middle = engines.length || 1;
  const slice = 75 / middle;
  const bounds: Record<string, [number, number]> = {
    cloning: [0, 15],
    validating: [90, 100],
    reviewing: [15, 15 + slice],
    security: engines.includes("review") ? [15 + slice, 90] : [15, 90],
  };
  const [lo, hi] = bounds[job.status];
  return Math.max(0, Math.min(1, (job.progress - lo) / (hi - lo)));
}

/** Deterministic mock result for a finished job that has no counts yet. */
export function mockCounts(seed: string): SeverityCounts {
  let h = 0;
  for (const c of seed) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  // Unsigned shifts: h can exceed 2^31, and a signed `>>` would produce negative counts.
  return { critical: h % 2, high: (h >>> 3) % 4, medium: 1 + ((h >>> 6) % 5), low: (h >>> 9) % 4, info: (h >>> 12) % 2 };
}

/**
 * One tick of the mock queue: advance every running job by `step`, then start
 * queued jobs (oldest first) while fewer than CONCURRENCY are running.
 */
export function advanceQueue(jobs: ScanJob[], step: number, now = new Date().toISOString()): ScanJob[] {
  let next = jobs.map((j) => {
    if (!isActive(j)) return j;
    const progress = Math.min(100, j.progress + step);
    const status = stageFor(progress, j.engines);
    if (status !== "done") return { ...j, progress, status };
    return { ...j, progress, status, finishedAt: now, counts: j.resultCounts ?? j.counts ?? mockCounts(j.id) };
  });
  let running = next.filter(isActive).length;
  next = next.map((j) => {
    if (j.status !== "queued" || running >= CONCURRENCY) return j;
    running++;
    return { ...j, status: "cloning", progress: 0, startedAt: now };
  });
  return next;
}
