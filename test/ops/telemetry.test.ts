import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startMemoryTelemetry } from '../../src/ops/telemetry.js';
import { captureEvents } from '../log-capture.js';

const MiB = 1024 * 1024;

const TOP = [
  { pid: 312, name: 'node', rssMb: 402.7 },
  { pid: 333, name: 'hallpass', rssMb: 78.1 },
];

/**
 * The checkpoints below avoid exact multiples of the log intervals, so they hold whether the first sample runs at start
 * or after one sampleMs, and whether "has passed" is >= or >.
 */
describe('startMemoryTelemetry', () => {
  let log: ReturnType<typeof captureEvents>;
  let stop: (() => void) | null = null;
  let stats = { sessions: 0, activeRuns: 0, stagedBytes: 0 };
  let avail: number | null = 300 * MiB;
  const readAvail = vi.fn(() => avail);
  const processes = vi.fn(() => TOP);

  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'Date', 'performance', 'hrtime'],
    });
    log = captureEvents();
    stats = { sessions: 0, activeRuns: 0, stagedBytes: 0 };
    avail = 300 * MiB;
    readAvail.mockClear();
    processes.mockClear();
  });

  afterEach(() => {
    stop?.();
    stop = null;
    log.restore();
    vi.useRealTimers();
  });

  function start(extra: Record<string, unknown> = {}) {
    stop = startMemoryTelemetry({ stats: () => ({ ...stats }), readAvail, processes, ...extra });
    expect(typeof stop, 'startMemoryTelemetry returns a stop function').toBe('function');
  }

  /** Advances fake time to `ms` after start. */
  let elapsed = 0;
  function advanceTo(ms: number) {
    vi.advanceTimersByTime(ms - elapsed);
    elapsed = ms;
  }
  beforeEach(() => {
    elapsed = 0;
  });

  const memCount = () => log.named('mem').length;
  const lowCount = () => log.named('mem.low').length;

  it('logs the first sample with the memory snapshot, session counts and stagedMb', () => {
    stats = { sessions: 1, activeRuns: 1, stagedBytes: 3 * MiB };
    start();
    advanceTo(5_000);

    expect(memCount(), 'after the first 5 s sample there is exactly one mem line').toBe(1);
    const line = log.named('mem')[0]!;
    expect(line, 'the first mem line carries availMb 300, sessions 1, activeRuns 1 and stagedMb 3').toMatchObject({
      evt: 'mem',
      availMb: 300,
      sessions: 1,
      activeRuns: 1,
      stagedMb: 3,
    });
    for (const key of ['rssMb', 'heapUsedMb', 'externalMb', 'arrayBuffersMb']) {
      expect(typeof line[key], `the mem line has a numeric ${key} from process.memoryUsage()`).toBe('number');
    }
    expect(readAvail, 'the sample reads available memory through the injected readAvail').toHaveBeenCalled();
  });

  it('includes heapTotalMb and the anonymous/file-backed RSS split in mem and mem.low lines, after the original snapshot fields', () => {
    stats = { sessions: 1, activeRuns: 1, stagedBytes: 0 };
    avail = 50 * MiB;
    start();
    advanceTo(5_000);
    for (const evt of ['mem', 'mem.low']) {
      const line = log.named(evt)[0];
      expect(line, `a ${evt} line is logged by 5 s (avail 50 MiB)`).toBeDefined();
      expect(typeof line!.heapTotalMb, `the ${evt} line has a numeric heapTotalMb (got ${String(line!.heapTotalMb)})`).toBe('number');
      for (const key of ['rssAnonMb', 'rssFileMb']) {
        expect(key in line!, `the ${evt} line has a ${key} key (null where /proc/self/status can't be read)`).toBe(true);
        expect(line![key] === null || typeof line![key] === 'number', `the ${evt} line's ${key} is a number or null (got ${String(line![key])})`).toBe(true);
      }
      expect(line!.availMb, `the ${evt} line still reports availMb 50 from the injected readAvail`).toBe(50);
      const keys = Object.keys(line!);
      expect(
        keys.slice(0, 9),
        `the ${evt} line starts with evt, the five original snapshot fields, then heapTotalMb, rssAnonMb, rssFileMb`,
      ).toEqual(['evt', 'rssMb', 'heapUsedMb', 'externalMb', 'arrayBuffersMb', 'availMb', 'heapTotalMb', 'rssAnonMb', 'rssFileMb']);
    }
  });

  it('logs the first sample even when idle with no sessions', () => {
    start();
    advanceTo(5_000);
    expect(memCount(), 'with 0 sessions the first sample still logs one mem line').toBe(1);
    expect(log.named('mem')[0], 'the idle first mem line reports sessions 0 and stagedMb 0').toMatchObject({ sessions: 0, activeRuns: 0, stagedMb: 0 });
  });

  it('logs every 30 s while there are sessions', () => {
    stats = { sessions: 1, activeRuns: 0, stagedBytes: 0 };
    start();
    advanceTo(5_000);
    expect(memCount(), 'active: 1 mem line by 5 s').toBe(1);
    advanceTo(25_000);
    expect(memCount(), 'active: still 1 mem line at 25 s (30 s have not passed)').toBe(1);
    advanceTo(40_000);
    expect(memCount(), 'active: a 2nd mem line by 40 s').toBe(2);
    advanceTo(55_000);
    expect(memCount(), 'active: still 2 mem lines at 55 s').toBe(2);
    advanceTo(75_000);
    expect(memCount(), 'active: a 3rd mem line by 75 s').toBe(3);
  });

  it('logs only every 10 min while there are no sessions', () => {
    start();
    advanceTo(5_000);
    expect(memCount(), 'idle: 1 mem line by 5 s').toBe(1);
    advanceTo(40_000);
    expect(memCount(), 'idle: no 2nd mem line at 40 s (the 30 s active cadence does not apply)').toBe(1);
    advanceTo(590_000);
    expect(memCount(), 'idle: still 1 mem line at 590 s').toBe(1);
    advanceTo(615_000);
    expect(memCount(), 'idle: a 2nd mem line by 615 s (10 min after the first)').toBe(2);
  });

  it('switches to the 30 s cadence as soon as a session opens after a long idle stretch', () => {
    start();
    advanceTo(5_000);
    advanceTo(300_000);
    expect(memCount(), 'idle for 300 s: only the first mem line').toBe(1);
    stats = { sessions: 1, activeRuns: 1, stagedBytes: 0 };
    advanceTo(310_000);
    expect(memCount(), 'a session opened at 300 s, more than 30 s after the last line, logs a mem line within 10 s').toBe(2);
    expect(log.named('mem')[1], 'the new mem line reports the open session').toMatchObject({ sessions: 1, activeRuns: 1 });
  });

  it('honours injected sampleMs, activeLogMs and idleLogMs', () => {
    stats = { sessions: 2, activeRuns: 0, stagedBytes: 0 };
    start({ sampleMs: 1_000, activeLogMs: 4_500, idleLogMs: 60_000 });
    advanceTo(1_000);
    expect(memCount(), 'custom cadence: 1 mem line by 1 s').toBe(1);
    advanceTo(3_000);
    expect(memCount(), 'custom cadence: still 1 at 3 s (4.5 s not passed)').toBe(1);
    advanceTo(7_000);
    expect(memCount(), 'custom cadence: a 2nd mem line by 7 s').toBe(2);
  });

  it('logs mem.low with top processes when avail drops below 120 MiB, at most once per 30 s', () => {
    stats = { sessions: 1, activeRuns: 1, stagedBytes: 20 * MiB };
    avail = 50 * MiB;
    start();
    advanceTo(5_000);
    expect(lowCount(), 'avail 50 MiB < 120 MiB: one mem.low line by 5 s').toBe(1);
    const low = log.named('mem.low')[0]!;
    expect(low, 'mem.low carries availMb 50, the session counts, stagedMb 20 and top from processes()').toMatchObject({
      evt: 'mem.low',
      availMb: 50,
      sessions: 1,
      activeRuns: 1,
      stagedMb: 20,
      top: TOP,
    });
    expect(typeof low.rssMb, 'mem.low carries the snapshot rssMb').toBe('number');
    expect(processes, 'mem.low gets its top list from the injected processes()').toHaveBeenCalled();

    advanceTo(25_000);
    expect(lowCount(), 'still low at 25 s: no 2nd mem.low within 30 s (rate-limited)').toBe(1);
    advanceTo(40_000);
    expect(lowCount(), 'still low at 40 s: a 2nd mem.low once 30 s have passed').toBe(2);
    advanceTo(55_000);
    expect(lowCount(), 'still low at 55 s: no 3rd mem.low yet').toBe(2);
  });

  it('honours injected lowBytes and lowRepeatMs', () => {
    avail = 150 * MiB;
    start({ lowBytes: 200 * MiB, lowRepeatMs: 10_000 });
    advanceTo(5_000);
    expect(lowCount(), 'avail 150 MiB under a 200 MiB lowBytes logs mem.low').toBe(1);
    advanceTo(21_000);
    expect(lowCount(), 'with lowRepeatMs 10 s, at least a 2nd mem.low by 21 s (the 30 s default would allow only one)').toBeGreaterThanOrEqual(2);
  });

  it('does not log mem.low when avail is at or above 120 MiB', () => {
    avail = 120 * MiB;
    stats = { sessions: 1, activeRuns: 1, stagedBytes: 0 };
    start();
    advanceTo(120_000);
    expect(lowCount(), 'avail exactly 120 MiB for 2 minutes logs no mem.low').toBe(0);
    expect(memCount(), 'avail 120 MiB still logs regular mem lines').toBeGreaterThan(0);
  });

  it('never logs mem.low when avail is unknown (null)', () => {
    avail = null;
    stats = { sessions: 1, activeRuns: 1, stagedBytes: 0 };
    start();
    advanceTo(120_000);
    expect(lowCount(), 'readAvail returning null for 2 minutes logs no mem.low').toBe(0);
    expect(log.named('mem')[0]?.availMb, 'the mem line reports availMb null').toBeNull();
  });

  it('uses the injected clock: a stalled event loop that skips ticks still logs mem on the next tick once 30 s have passed', () => {
    stats = { sessions: 1, activeRuns: 1, stagedBytes: 0 };
    let clock = 1_000_000;
    start({ now: () => clock });
    clock += 5_000;
    advanceTo(5_000);
    expect(memCount(), 'the first tick logs one mem line').toBe(1);

    clock += 5_000;
    advanceTo(10_000);
    expect(memCount(), 'a normal tick 5 s later (clock +5 s) logs nothing more').toBe(1);

    // The event loop stalls: the clock moves 60 s but no interval fires.
    clock += 60_000;
    expect(memCount(), 'no mem line while the loop is stalled').toBe(1);
    clock += 5_000;
    advanceTo(15_000);
    expect(memCount(), 'the one tick after a 60 s stall logs mem, since the clock says 30 s have passed (tick counting would not)').toBe(2);
  });

  it('logs nothing after stop()', () => {
    stats = { sessions: 1, activeRuns: 1, stagedBytes: 0 };
    avail = 10 * MiB;
    start();
    advanceTo(5_000);
    const before = log.all().length;
    expect(before, 'something was logged before stop()').toBeGreaterThan(0);
    stop!();
    advanceTo(3_600_000);
    expect(log.all().length, 'after stop(), an hour of fake time with low memory logs no further lines').toBe(before);
    expect(vi.getTimerCount(), 'stop() clears every timer it started').toBe(0);
  });
});
