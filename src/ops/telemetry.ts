import { describeError, logEvent } from './log.js';
import { mb, memorySnapshot, readMemAvailable, topProcesses } from './memory.js';

export type TelemetryStats = { sessions: number; activeRuns: number; stagedBytes: number };

export type MemoryTelemetryOptions = {
  stats: () => TelemetryStats;
  readAvail?: () => number | null;
  processes?: () => unknown[];
  sampleMs?: number;
  /** How often to log `mem` while batch sessions are open. */
  activeLogMs?: number;
  /** How often to log `mem` while none are. */
  idleLogMs?: number;
  /** Below this MemAvailable, log `mem.low` with the top processes. */
  lowBytes?: number;
  lowRepeatMs?: number;
  now?: () => number;
};

/** Samples memory every `sampleMs` and logs it, more often while uploads are open; returns `stop`. */
export function startMemoryTelemetry(opts: MemoryTelemetryOptions): () => void {
  const readAvail = opts.readAvail ?? readMemAvailable;
  const processes = opts.processes ?? topProcesses;
  const sampleMs = opts.sampleMs ?? 5000;
  const activeLogMs = opts.activeLogMs ?? 30_000;
  const idleLogMs = opts.idleLogMs ?? 600_000;
  const lowBytes = opts.lowBytes ?? 120 * 1024 * 1024;
  const lowRepeatMs = opts.lowRepeatMs ?? 30_000;
  const now = opts.now ?? Date.now;

  // Deadlines read the clock: ticks missed while the event loop stalls (as it does when the VM thrashes) still count.
  let lastMem: number | null = null;
  let lastLow: number | null = null;
  let stopped = false;

  const sample = () => {
    if (stopped) return;
    const elapsed = now();
    // A throw here would be an uncaught exception, which exits the process.
    try {
      const { sessions, activeRuns, stagedBytes } = opts.stats();
      const avail = readAvail();
      const fields = { ...memorySnapshot(() => avail), sessions, activeRuns, stagedMb: mb(stagedBytes) };
      const every = sessions > 0 ? activeLogMs : idleLogMs;
      if (lastMem === null || elapsed - lastMem >= every) {
        lastMem = elapsed;
        logEvent('mem', fields);
      }
      if (avail !== null && avail < lowBytes && (lastLow === null || elapsed - lastLow >= lowRepeatMs)) {
        lastLow = elapsed;
        logEvent('mem.low', { ...fields, top: processes() });
      }
    } catch (err) {
      console.error('Memory telemetry failed', describeError(err));
    }
  };

  const timer = setInterval(sample, sampleMs);
  timer.unref();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
