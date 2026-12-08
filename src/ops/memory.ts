import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const MIB = 1024 * 1024;

/** Bytes as MiB, rounded to one decimal. */
export function mb(bytes: number): number {
  return Math.round((bytes / MIB) * 10) / 10;
}

const MEM_AVAILABLE = /^MemAvailable:[ \t]*(\d+)[ \t]*kB[ \t]*$/m;

/** The `MemAvailable:` value of /proc/meminfo in bytes, or null if it's missing or malformed. */
export function parseMemAvailable(meminfo: string): number | null {
  const match = MEM_AVAILABLE.exec(meminfo);
  return match ? Number(match[1]) * 1024 : null;
}

/** `Name` and `VmRSS` of a /proc/<pid>/status file; kernel threads have no VmRSS and get 0. */
export function parseProcStatus(status: string): { name: string; rssBytes: number } | null {
  const name = /^Name:[ \t]*(.*)$/m.exec(status)?.[1]?.trim();
  if (!name) return null;
  const rssLine = /^VmRSS:(.*)$/m.exec(status);
  if (!rssLine) return { name, rssBytes: 0 };
  const rss = /^[ \t]*(\d+)[ \t]*kB[ \t]*$/.exec(rssLine[1]!);
  return rss ? { name, rssBytes: Number(rss[1]) * 1024 } : null;
}

const KB_VALUE = /^[ \t]*(\d+)[ \t]*kB[ \t]*$/;

/** A `<label>: <n> kB` line of a /proc status file in bytes, or null if it's missing or malformed. */
function statusBytes(status: string, label: string): number | null {
  const line = new RegExp(`^${label}:(.*)$`, 'm').exec(status);
  const value = line ? KB_VALUE.exec(line[1]!) : null;
  return value ? Number(value[1]) * 1024 : null;
}

/**
 * RSS split into anonymous memory (heap, malloc, native buffers) and file-backed pages (mapped libraries), which
 * tells a native leak apart from shared libraries being paged in. Null unless both lines are present and well-formed.
 */
export function parseRssBreakdown(status: string): { rssAnonBytes: number; rssFileBytes: number } | null {
  const rssAnonBytes = statusBytes(status, 'RssAnon');
  const rssFileBytes = statusBytes(status, 'RssFile');
  return rssAnonBytes === null || rssFileBytes === null ? null : { rssAnonBytes, rssFileBytes };
}

/** This process's RSS split, or null where /proc/self/status can't be read (e.g. macOS). */
export function readRssBreakdown(path = '/proc/self/status'): ReturnType<typeof parseRssBreakdown> {
  try {
    return parseRssBreakdown(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

/** MemAvailable in bytes, or null where /proc/meminfo can't be read (e.g. macOS). */
export function readMemAvailable(path = '/proc/meminfo'): number | null {
  try {
    return parseMemAvailable(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

/** The `limit` processes using the most memory, so a low-memory log names whoever holds it. */
export function topProcesses(limit = 8, procDir = '/proc'): { pid: number; name: string; rssMb: number }[] {
  let entries: string[];
  try {
    entries = readdirSync(procDir);
  } catch {
    return [];
  }
  const found: { pid: number; name: string; rssBytes: number }[] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    let parsed: ReturnType<typeof parseProcStatus>;
    try {
      parsed = parseProcStatus(readFileSync(join(procDir, entry, 'status'), 'utf8'));
    } catch {
      continue;
    }
    if (!parsed || parsed.rssBytes <= 0) continue;
    found.push({ pid: Number(entry), ...parsed });
  }
  return found
    .sort((a, b) => b.rssBytes - a.rssBytes)
    .slice(0, limit)
    .map(({ pid, name, rssBytes }) => ({ pid, name, rssMb: mb(rssBytes) }));
}

export type MemorySnapshot = {
  rssMb: number;
  heapUsedMb: number;
  externalMb: number;
  arrayBuffersMb: number;
  availMb: number | null;
  heapTotalMb: number;
  rssAnonMb: number | null;
  rssFileMb: number | null;
};

export function memorySnapshot(
  readAvail: () => number | null = readMemAvailable,
  readBreakdown: () => ReturnType<typeof parseRssBreakdown> = readRssBreakdown,
): MemorySnapshot {
  const usage = process.memoryUsage();
  const avail = readAvail();
  const breakdown = readBreakdown();
  return {
    rssMb: mb(usage.rss),
    heapUsedMb: mb(usage.heapUsed),
    externalMb: mb(usage.external),
    arrayBuffersMb: mb(usage.arrayBuffers),
    availMb: avail === null ? null : mb(avail),
    heapTotalMb: mb(usage.heapTotal),
    rssAnonMb: breakdown === null ? null : mb(breakdown.rssAnonBytes),
    rssFileMb: breakdown === null ? null : mb(breakdown.rssFileBytes),
  };
}

/** Current RSS in bytes, or null if it can't be read. */
function currentRss(): number | null {
  try {
    return process.memoryUsage().rss;
  } catch {
    return null;
  }
}

/**
 * Tracks the RSS change across named steps of one piece of work, to show which step holds on to memory.
 * `steps` maps each step marked so far to the change in MiB since the previous one (or since creation). Best-effort:
 * a step whose RSS can't be read is left out, and `mark` never throws.
 */
export function rssSteps(readRss: () => number | null = currentRss): {
  steps: Record<string, number>;
  mark: (step: string) => void;
} {
  const steps: Record<string, number> = {};
  const read = () => {
    try {
      return readRss();
    } catch {
      return null;
    }
  };
  let last = read();
  return {
    steps,
    mark(step) {
      const rss = read();
      if (rss !== null && last !== null) steps[step] = mb(rss - last);
      last = rss;
    },
  };
}
