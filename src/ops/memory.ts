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
};

export function memorySnapshot(readAvail: () => number | null = readMemAvailable): MemorySnapshot {
  const usage = process.memoryUsage();
  const avail = readAvail();
  return {
    rssMb: mb(usage.rss),
    heapUsedMb: mb(usage.heapUsed),
    externalMb: mb(usage.external),
    arrayBuffersMb: mb(usage.arrayBuffers),
    availMb: avail === null ? null : mb(avail),
  };
}
