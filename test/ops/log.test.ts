import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { logEvent } from '../../src/ops/log.js';
import { captureEvents } from '../log-capture.js';

describe('logEvent', () => {
  let log: ReturnType<typeof captureEvents>;

  beforeEach(() => {
    log = captureEvents();
  });

  afterEach(() => {
    log.restore();
  });

  it('writes exactly one single-line JSON string through console.log, with evt first and the fields after it', () => {
    logEvent('batch.run.start', { session: 'abcd1234', run: 'run12345', galleries: 2 });

    expect(log.spy, "logEvent('batch.run.start', {...}) calls console.log exactly once").toHaveBeenCalledTimes(1);
    const args = log.spy.mock.calls[0]!;
    expect(args, 'console.log receives a single argument').toHaveLength(1);
    expect(typeof args[0], 'the single console.log argument is a string').toBe('string');
    const line = args[0] as string;
    expect(line.includes('\n'), 'the logged line contains no newline, so one event is one log line').toBe(false);
    expect(line, 'the line is JSON.stringify({ evt, ...fields }), with evt as the first key').toBe(
      JSON.stringify({ evt: 'batch.run.start', session: 'abcd1234', run: 'run12345', galleries: 2 }),
    );
  });

  it('logs just { evt } when called without fields', () => {
    logEvent('gateway.resume');
    expect(log.spy, "logEvent('gateway.resume') with no fields calls console.log once").toHaveBeenCalledTimes(1);
    expect(JSON.parse(log.spy.mock.calls[0]![0] as string), "logEvent('gateway.resume') with no fields logs only the evt key").toEqual({
      evt: 'gateway.resume',
    });
  });

  it('omits fields whose value is undefined but keeps null, 0, false and empty strings', () => {
    logEvent('batch.file', { reason: undefined, availMb: null, bytes: 0, ok: false, ext: '' });
    const parsed = JSON.parse(log.spy.mock.calls[0]![0] as string) as Record<string, unknown>;
    expect(Object.keys(parsed), 'an undefined field (reason) is left out of the logged object entirely').not.toContain('reason');
    expect(parsed, 'null, 0, false and empty-string fields are kept as given').toEqual({
      evt: 'batch.file',
      availMb: null,
      bytes: 0,
      ok: false,
      ext: '',
    });
  });

  it('serialises an Error field as { name, message, stack, code } and leaves code out when the error has none', () => {
    const withCode = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    const plain = new TypeError('bad thing');
    logEvent('gateway.error', { error: withCode, other: plain });

    const parsed = JSON.parse(log.spy.mock.calls[0]![0] as string) as {
      error: Record<string, unknown>;
      other: Record<string, unknown>;
    };
    expect(parsed.error, 'an Error with code ECONNRESET is logged with its name, message and code').toMatchObject({
      name: 'Error',
      message: 'read ECONNRESET',
      code: 'ECONNRESET',
    });
    expect(typeof parsed.error.stack, 'an Error field is logged with its stack as a string').toBe('string');
    expect(parsed.error.stack, "the logged stack is the error's own stack").toBe(withCode.stack);
    expect(parsed.other, 'a TypeError without a code is logged with name TypeError and its message').toMatchObject({
      name: 'TypeError',
      message: 'bad thing',
    });
    expect(Object.keys(parsed.other), 'an Error without a code has no code key in the logged object').not.toContain('code');
    expect(Object.keys(parsed.other).sort(), 'an Error without a code is logged as exactly { name, message, stack }').toEqual([
      'message',
      'name',
      'stack',
    ]);
  });

  it('never throws on a circular field, logging { evt, logError } with the serialisation error message instead', () => {
    const circular: Record<string, unknown> = { a: 1 };
    circular.self = circular;

    expect(() => logEvent('mem', { circular }), 'logEvent with a circular field value does not throw').not.toThrow();
    expect(log.spy, 'logEvent with a circular field still logs exactly one line').toHaveBeenCalledTimes(1);
    const parsed = JSON.parse(log.spy.mock.calls[0]![0] as string) as Record<string, unknown>;
    expect(Object.keys(parsed).sort(), 'the fallback line for a circular field holds only evt and logError').toEqual(['evt', 'logError']);
    expect(parsed.evt, 'the fallback line keeps the original evt name').toBe('mem');
    expect(typeof parsed.logError, 'logError is the serialisation error message (a string)').toBe('string');
    expect((parsed.logError as string).toLowerCase(), "logError carries JSON.stringify's circular-structure message").toContain('circular');
  });

  it('never throws on a BigInt field either, falling back to { evt, logError }', () => {
    expect(() => logEvent('mem', { big: 10n }), 'logEvent with a BigInt field value does not throw').not.toThrow();
    expect(log.spy, 'logEvent with a BigInt field logs exactly one line').toHaveBeenCalledTimes(1);
    const parsed = JSON.parse(log.spy.mock.calls[0]![0] as string) as Record<string, unknown>;
    expect(parsed.evt, 'the BigInt fallback line keeps the evt name').toBe('mem');
    expect(typeof parsed.logError === 'string' && parsed.logError.length > 0, 'the BigInt fallback line has a non-empty logError').toBe(true);
  });
});
