import { vi, type MockInstance } from 'vitest';

export type LoggedEvent = { evt: string } & Record<string, unknown>;

/**
 * Silences console.log and records every structured event line (a single JSON object with an `evt` string) it receives.
 * `raw()` returns every string argument passed to console.log, so tests can check what never appears in any line.
 */
export function captureEvents() {
  const spy: MockInstance<typeof console.log> = vi.spyOn(console, 'log').mockImplementation(() => {});

  function raw(): string[] {
    return spy.mock.calls.flatMap((args) => args.map((a) => (typeof a === 'string' ? a : String(a))));
  }

  function all(): LoggedEvent[] {
    const events: LoggedEvent[] = [];
    for (const args of spy.mock.calls) {
      if (args.length !== 1 || typeof args[0] !== 'string') continue;
      try {
        const parsed = JSON.parse(args[0]) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof (parsed as { evt?: unknown }).evt === 'string') {
          events.push(parsed as LoggedEvent);
        }
      } catch {
        // Not a structured event line.
      }
    }
    return events;
  }

  /** Every logged event named `evt`, oldest first. */
  function named(evt: string): LoggedEvent[] {
    return all().filter((e) => e.evt === evt);
  }

  return { spy, raw, all, named, restore: () => spy.mockRestore() };
}

/** bytes in MiB rounded to one decimal place, matching the spec's `mb()` (kept independent of the code under test). */
export function expectedMb(bytes: number): number {
  return Math.round((bytes / 1048576) * 10) / 10;
}
