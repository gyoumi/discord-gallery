/*
 * The process-level log lines written by src/index.ts: the `crash` line (uncaughtException / unhandledRejection,
 * written with writeSync just before process.exit(1)) and the `gateway.error` line (discord.js ShardError). Neither may
 * carry raw error text: the error is logged as describeError(value), so an Error becomes its name (and safe code), a
 * rejected string becomes "string" and a rejected object becomes "object".
 *
 * src/index.ts is imported for real with Discord's Client, the database, memory telemetry, writeSync and process.exit
 * faked, so the handlers it registers can be called directly without logging in or ending the test process.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

const fake = vi.hoisted(() => ({
  writeSync: null as unknown as ReturnType<typeof import('vitest').vi.fn>,
  handlers: new Map<string, ((...args: unknown[]) => unknown)[]>(),
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const { vi: v } = await import('vitest');
  fake.writeSync = v.fn();
  return { ...actual, writeSync: fake.writeSync, default: { ...actual, writeSync: fake.writeSync } };
});

vi.mock('discord.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('discord.js')>();
  class Client {
    application = null;
    once(event: string, fn: (...args: unknown[]) => unknown) {
      return this.on(event, fn);
    }
    on(event: string, fn: (...args: unknown[]) => unknown) {
      fake.handlers.set(event, [...(fake.handlers.get(event) ?? []), fn]);
      return this;
    }
    async login() {
      return 'token';
    }
    async destroy() {}
  }
  return { ...actual, Client };
});

// src/db/client.ts connects to DATABASE_URL when imported; nothing here touches the database.
vi.mock('../../src/db/client.js', () => ({ db: {}, sql: { end: async () => {} } }));
vi.mock('../../src/ops/telemetry.js', () => ({ startMemoryTelemetry: () => () => {} }));

const PRIVATE = 'Lakeside Secret';
const PROCESS_EVENTS = ['uncaughtException', 'unhandledRejection', 'SIGINT', 'SIGTERM'] as const;
const added = new Map<string, ((...args: unknown[]) => void)[]>();
let exit: MockInstance;
let consoleLog: MockInstance;

beforeAll(async () => {
  vi.stubEnv('DISCORD_TOKEN', 'test-token');
  vi.stubEnv('PUBLIC_URL', '');
  const before = new Map(PROCESS_EVENTS.map((e) => [e, new Set(process.listeners(e))]));
  consoleLog = vi.spyOn(console, 'log').mockImplementation(() => {});
  exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  await import('../../src/index.js');
  for (const e of PROCESS_EVENTS) {
    added.set(e, process.listeners(e).filter((l) => !before.get(e)!.has(l)) as ((...args: unknown[]) => void)[]);
  }
});

afterAll(() => {
  for (const [e, listeners] of added) for (const l of listeners) process.off(e, l);
  exit.mockRestore();
  consoleLog.mockRestore();
  vi.unstubAllEnvs();
});

beforeEach(() => {
  fake.writeSync.mockClear();
  exit.mockClear();
  consoleLog.mockClear();
});

/** Calls the crash handler src/index.ts registered for `kind` and returns the one line it wrote with writeSync. */
function crash(kind: 'uncaughtException' | 'unhandledRejection', value: unknown): string {
  const listeners = added.get(kind) ?? [];
  if (listeners.length !== 1) throw new Error(`test setup: src/index.ts should register one process '${kind}' listener, found ${listeners.length}`);
  listeners[0]!(value, Promise.resolve());
  expect(fake.writeSync, `the ${kind} handler writes the crash line with writeSync exactly once`).toHaveBeenCalledTimes(1);
  const [fd, text] = fake.writeSync.mock.calls[0]! as [number, string];
  expect(fd, 'the crash line goes to stdout (fd 1)').toBe(1);
  expect(exit, 'the crash handler then exits with code 1').toHaveBeenCalledWith(1);
  return text.trimEnd();
}

describe('crash log line (src/index.ts)', () => {
  it("logs a rejected string as error 'string', never its text", () => {
    const line = crash('unhandledRejection', `couldn't post "${PRIVATE} 2026.mp4" to the DM`);
    const parsed = JSON.parse(line) as Record<string, unknown>;
    expect(
      { evt: parsed.evt, kind: parsed.kind, error: parsed.error },
      "an unhandled rejection with a string reason logs { evt: 'crash', kind: 'unhandledRejection', error: 'string' } (describeError of a string)",
    ).toEqual({ evt: 'crash', kind: 'unhandledRejection', error: 'string' });
    expect(line.includes(PRIVATE), `the crash line must not contain the rejected string's text; line: ${line.slice(0, 300)}`).toBe(false);
  });

  it("logs a rejected plain object as error 'object'", () => {
    const line = crash('unhandledRejection', { message: `${PRIVATE} 2026.mp4`, payload: { caption: PRIVATE } });
    const parsed = JSON.parse(line) as Record<string, unknown>;
    expect(parsed.error, "an unhandled rejection with a plain-object reason logs error: 'object' (describeError of an object)").toBe('object');
    expect(line.includes(PRIVATE), `the crash line must not contain any of the rejected object's fields; line: ${line.slice(0, 300)}`).toBe(false);
  });

  it("logs an uncaught Error as its describeError text, with neither its message nor its stack", () => {
    const error = Object.assign(new TypeError(`Cannot read "${PRIVATE} 2026.mp4"`), { code: 'ERR_INVALID_ARG_TYPE' });
    const line = crash('uncaughtException', error);
    const parsed = JSON.parse(line) as Record<string, unknown>;
    expect(
      { kind: parsed.kind, error: parsed.error },
      "an uncaught TypeError with code ERR_INVALID_ARG_TYPE logs kind 'uncaughtException' and error 'TypeError ERR_INVALID_ARG_TYPE'",
    ).toEqual({ kind: 'uncaughtException', error: 'TypeError ERR_INVALID_ARG_TYPE' });
    expect(line.includes(PRIVATE), `the crash line must not contain the error's message or stack; line: ${line.slice(0, 300)}`).toBe(false);
  });
});

describe('gateway.error log line (src/index.ts)', () => {
  it("logs a shard error as its describeError text, with neither its message nor its stack", () => {
    const handlers = fake.handlers.get('shardError') ?? [];
    expect(handlers, "test setup: src/index.ts registers one discord.js 'shardError' listener").toHaveLength(1);
    handlers[0]!(new Error(`WebSocket closed while sending "${PRIVATE} 2026.mp4"`), 0);

    const lines = consoleLog.mock.calls.map((args) => String(args[0]));
    const line = lines.find((l) => l.startsWith('{"evt":"gateway.error"'));
    expect(line, `a shard error logs one gateway.error line through console.log; console.log calls: ${JSON.stringify(lines)}`).toBeDefined();
    expect((JSON.parse(line!) as Record<string, unknown>).error, "the gateway.error line's error is describeError's text: 'Error'").toBe('Error');
    expect(line!.includes(PRIVATE), `the gateway.error line must not contain the error's message or stack; line: ${line!.slice(0, 300)}`).toBe(false);
  });
});
