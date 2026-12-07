import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  mb,
  memorySnapshot,
  parseMemAvailable,
  parseProcStatus,
  readMemAvailable,
  topProcesses,
} from '../../src/ops/memory.js';

const MiB = 1024 * 1024;

/** A /proc/meminfo from a 512 MB Fly VM during the 2026-12-07 incident (MemAvailable 9 MB). */
const MEMINFO = `MemTotal:         473984 kB
MemFree:            6120 kB
MemAvailable:       9216 kB
Buffers:             104 kB
Cached:            12304 kB
SwapCached:            0 kB
Active:           231012 kB
Inactive:         198440 kB
SwapTotal:             0 kB
SwapFree:              0 kB
Dirty:                 8 kB
AnonPages:        410112 kB
Shmem:              1204 kB
Slab:              18904 kB
`;

/** A /proc/<pid>/status for the bot's node process (trimmed to realistic leading lines). */
const NODE_STATUS = `Name:\tnode
Umask:\t0022
State:\tS (sleeping)
Tgid:\t312
Ngid:\t0
Pid:\t312
PPid:\t301
TracerPid:\t0
Uid:\t0\t0\t0\t0
Gid:\t0\t0\t0\t0
FDSize:\t64
VmPeak:\t 1325568 kB
VmSize:\t 1290240 kB
VmLck:\t       0 kB
VmHWM:\t  420000 kB
VmRSS:\t  412345 kB
RssAnon:\t  398000 kB
RssFile:\t   14345 kB
VmData:\t  600000 kB
Threads:\t11
`;

/** A kernel thread: no Vm* lines at all. */
const KTHREAD_STATUS = `Name:\tkthreadd
Umask:\t0000
State:\tS (sleeping)
Tgid:\t2
Pid:\t2
PPid:\t0
Threads:\t1
`;

function status(name: string, rssKb: number | null): string {
  return `Name:\t${name}\nState:\tS (sleeping)\n${rssKb === null ? '' : `VmRSS:\t${String(rssKb).padStart(8)} kB\n`}Threads:\t1\n`;
}

describe('mb', () => {
  it('converts bytes to MiB rounded to one decimal place', () => {
    expect(mb(0), 'mb(0) is 0').toBe(0);
    expect(mb(MiB), 'mb(1 MiB) is 1').toBe(1);
    expect(mb(1.5 * MiB), 'mb(1.5 MiB) is 1.5').toBe(1.5);
    expect(mb(328 * MiB), 'mb(343932928 bytes) is 328').toBe(328);
    expect(mb(1.04 * MiB), 'mb(1.04 MiB) rounds down to 1').toBe(1);
    expect(mb(1.06 * MiB), 'mb(1.06 MiB) rounds up to 1.1').toBe(1.1);
    expect(mb(412345 * 1024), 'mb(412345 kB) is 402.7').toBe(402.7);
    expect(mb(512), 'mb(512 bytes) rounds to 0').toBe(0);
  });
});

describe('parseMemAvailable', () => {
  it('returns the MemAvailable line in bytes from a realistic /proc/meminfo', () => {
    expect(parseMemAvailable(MEMINFO), '/proc/meminfo with "MemAvailable: 9216 kB" gives 9216 * 1024 bytes').toBe(9216 * 1024);
  });

  it('returns null when the MemAvailable line is missing', () => {
    const without = MEMINFO.split('\n').filter((l) => !l.startsWith('MemAvailable')).join('\n');
    expect(parseMemAvailable(without), '/proc/meminfo without a MemAvailable line gives null').toBeNull();
    expect(parseMemAvailable(''), 'an empty meminfo gives null').toBeNull();
  });

  it('returns null when the MemAvailable line is malformed', () => {
    expect(
      parseMemAvailable(MEMINFO.replace('MemAvailable:       9216 kB', 'MemAvailable:       lots kB')),
      '"MemAvailable: lots kB" (not a number) gives null',
    ).toBeNull();
    expect(
      parseMemAvailable(MEMINFO.replace('MemAvailable:       9216 kB', 'MemAvailable:')),
      '"MemAvailable:" with no value gives null',
    ).toBeNull();
  });
});

describe('parseProcStatus', () => {
  it('reads Name and VmRSS (kB) from a realistic /proc/<pid>/status', () => {
    expect(parseProcStatus(NODE_STATUS), 'status with "Name: node" and "VmRSS: 412345 kB" gives node with 412345 * 1024 bytes').toEqual({
      name: 'node',
      rssBytes: 412345 * 1024,
    });
  });

  it('gives rssBytes 0 for a kernel thread with no VmRSS line', () => {
    expect(parseProcStatus(KTHREAD_STATUS), 'kthreadd status without VmRSS gives rssBytes 0').toEqual({ name: 'kthreadd', rssBytes: 0 });
  });

  it('returns null when Name is missing', () => {
    const noName = NODE_STATUS.split('\n').filter((l) => !l.startsWith('Name:')).join('\n');
    expect(parseProcStatus(noName), 'status without a Name line gives null').toBeNull();
    expect(parseProcStatus('not a status file at all'), 'garbage text gives null').toBeNull();
  });
});

describe('readers against the filesystem', () => {
  let dir = '';

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'memory-test-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('readMemAvailable returns null for a missing path and the parsed value for a real file', async () => {
    expect(readMemAvailable(join(dir, 'no-such-meminfo')), 'readMemAvailable on a missing path returns null instead of throwing').toBeNull();
    const path = join(dir, 'meminfo');
    await writeFile(path, MEMINFO);
    expect(readMemAvailable(path), 'readMemAvailable on a meminfo file with MemAvailable 9216 kB returns 9216 * 1024').toBe(9216 * 1024);
  });

  /** Builds a fake /proc: numeric pid dirs with status files, plus entries topProcesses must skip. */
  async function buildProc(procs: Array<{ pid: number; content: string | null }>, extras = true): Promise<string> {
    const proc = join(dir, 'proc');
    await mkdir(proc);
    for (const { pid, content } of procs) {
      await mkdir(join(proc, String(pid)));
      if (content !== null) await writeFile(join(proc, String(pid), 'status'), content);
    }
    if (extras) {
      // Non-numeric directories, even with a huge status, are not processes.
      await mkdir(join(proc, 'self'));
      await writeFile(join(proc, 'self', 'status'), status('impostor', 9_000_000));
      await mkdir(join(proc, 'net'));
      await writeFile(join(proc, 'meminfo'), MEMINFO);
      // A numeric plain file, not a directory.
      await writeFile(join(proc, '4242'), 'not a dir');
    }
    return proc;
  }

  it('topProcesses lists numeric pid dirs by rss descending, skipping non-numeric, unreadable, unparsable and zero-rss entries', async () => {
    const proc = await buildProc([
      { pid: 1, content: status('fly-init', 5000) },
      { pid: 2, content: KTHREAD_STATUS },
      { pid: 312, content: NODE_STATUS },
      { pid: 333, content: status('hallpass', 80000) },
      { pid: 44, content: null },
      { pid: 55, content: 'garbage without a Name line\n' },
      { pid: 66, content: status('zombie', 0) },
    ]);

    const top = topProcesses(8, proc);
    expect(top, 'fake /proc gives node, hallpass, fly-init by rss; skips self/net/4242, pid 44 (no status), 55 (no Name), 2 and 66 (rss 0)').toEqual([
      { pid: 312, name: 'node', rssMb: 402.7 },
      { pid: 333, name: 'hallpass', rssMb: 78.1 },
      { pid: 1, name: 'fly-init', rssMb: 4.9 },
    ]);
    expect(topProcesses(2, proc), 'topProcesses(2) returns only the two largest processes').toEqual([
      { pid: 312, name: 'node', rssMb: 402.7 },
      { pid: 333, name: 'hallpass', rssMb: 78.1 },
    ]);
  });

  it('topProcesses returns at most 8 entries by default', async () => {
    const proc = await buildProc(
      Array.from({ length: 10 }, (_, i) => ({ pid: 100 + i, content: status(`worker-${i}`, (i + 1) * 1024) })),
      false,
    );
    const top = topProcesses(undefined, proc);
    expect(top, 'with 10 processes and the default limit, topProcesses returns 8').toHaveLength(8);
    expect(top.map((p) => p.pid), 'the default-limit result holds the 8 largest, largest first').toEqual([109, 108, 107, 106, 105, 104, 103, 102]);
    expect(top[0], 'the largest worker has 10 MiB rss').toEqual({ pid: 109, name: 'worker-9', rssMb: 10 });
  });

  it('topProcesses returns [] when procDir cannot be read', () => {
    expect(topProcesses(8, join(dir, 'no-such-proc')), 'topProcesses on a missing procDir returns [] instead of throwing').toEqual([]);
  });
});

describe('memorySnapshot', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function fakeMemoryUsage() {
    const usage = {
      rss: 210 * MiB,
      heapTotal: 80 * MiB,
      heapUsed: 61.5 * MiB,
      external: 12.25 * MiB,
      arrayBuffers: 7 * MiB,
    };
    const fn = Object.assign(() => usage, { rss: () => usage.rss });
    vi.spyOn(process, 'memoryUsage').mockImplementation(fn as typeof process.memoryUsage);
  }

  it('reports process.memoryUsage() in MiB plus availMb from the injected reader', () => {
    fakeMemoryUsage();
    const reader = vi.fn(() => 327 * MiB);
    expect(memorySnapshot(reader), 'with rss 210 MiB, heapUsed 61.5, external 12.25, arrayBuffers 7 and 327 MiB available').toEqual({
      rssMb: 210,
      heapUsedMb: 61.5,
      externalMb: 12.3,
      arrayBuffersMb: 7,
      availMb: 327,
    });
    expect(reader, 'memorySnapshot calls the injected reader').toHaveBeenCalled();
  });

  it('reports availMb null when the reader returns null', () => {
    fakeMemoryUsage();
    const snapshot = memorySnapshot(() => null);
    expect(snapshot.availMb, 'a reader returning null (no /proc/meminfo) gives availMb null').toBeNull();
    expect(snapshot.rssMb, 'rssMb is still reported when avail is unknown').toBe(210);
  });
});
