import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Denied } from '../../src/core/errors.js';
import { describeError, formatEvent, logEvent } from '../../src/ops/log.js';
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

  it("logs an Error field as describeError's text only, never its message or stack, even when they name a file", () => {
    class PostgresError extends Error {
      override name = 'PostgresError';
      readonly code = '23505';
    }
    const duplicate = new PostgresError('duplicate key value violates unique constraint: (name)=(Lakeside Secret 2026.mp4)');
    duplicate.stack = 'PostgresError: duplicate key (name)=(Lakeside Secret 2026.mp4)\n    at /srv/Lakeside Secret 2026.mp4:1:1';
    const plain = new TypeError("Cannot read 'Lakeside Secret 2026.mp4'");
    logEvent('gateway.error', { error: duplicate, other: plain, shard: 0 });

    expect(log.spy, 'logEvent with Error fields still logs exactly one line').toHaveBeenCalledTimes(1);
    const line = log.spy.mock.calls[0]![0] as string;
    expect(
      JSON.parse(line),
      "an Error field becomes the string describeError(err) gives: 'PostgresError 23505' (name and safe code) and 'TypeError' (name only); " +
        'other fields are kept as given',
    ).toEqual({ evt: 'gateway.error', error: 'PostgresError 23505', other: 'TypeError', shard: 0 });
    expect(
      line.includes('Lakeside Secret'),
      `the logged line must not contain the errors' messages or stacks, which quote "Lakeside Secret 2026.mp4"; line: ${line}`,
    ).toBe(false);
  });

  it('logs a nested Error (inside an object or an array) as describeError text too', () => {
    const inner = Object.assign(new RangeError('Offset out of range reading Lakeside Secret 2026.mp4'), { code: 'ERR_OUT_OF_RANGE' });
    logEvent('crash', { kind: 'uncaughtException', detail: { step: 'cut', cause: inner }, errors: [new Error('Lakeside Secret 2026.mp4')] });

    const line = log.spy.mock.calls[0]![0] as string;
    expect(
      JSON.parse(line),
      "an Error nested in an object field (detail.cause) becomes 'RangeError ERR_OUT_OF_RANGE', and one inside an array becomes 'Error'",
    ).toEqual({ evt: 'crash', kind: 'uncaughtException', detail: { step: 'cut', cause: 'RangeError ERR_OUT_OF_RANGE' }, errors: ['Error'] });
    expect(line.includes('Lakeside Secret'), `no nested error's message or stack may reach the line; line: ${line}`).toBe(false);
  });

  it("never throws on a circular field, logging the fixed marker { evt, logError: 'unserializable fields' } without quoting its keys", () => {
    const circular: Record<string, unknown> = { a: 1 };
    // V8's circular-structure message names the property that closes the circle.
    circular.Holiday_Secret_jpg = circular;

    expect(() => logEvent('mem', { circular }), 'logEvent with a circular field value does not throw').not.toThrow();
    expect(log.spy, 'logEvent with a circular field still logs exactly one line').toHaveBeenCalledTimes(1);
    const line = log.spy.mock.calls[0]![0] as string;
    expect(JSON.parse(line), "a circular field logs exactly { evt: 'mem', logError: 'unserializable fields' }").toEqual({
      evt: 'mem',
      logError: 'unserializable fields',
    });
    expect(line.includes('Holiday_Secret_jpg'), "the fallback line never contains the circular object's key name").toBe(false);
  });

  it("never throws on a BigInt field either, logging the same fixed marker", () => {
    expect(() => logEvent('mem', { big: 10n }), 'logEvent with a BigInt field value does not throw').not.toThrow();
    expect(log.spy, 'logEvent with a BigInt field logs exactly one line').toHaveBeenCalledTimes(1);
    expect(JSON.parse(log.spy.mock.calls[0]![0] as string), "a BigInt field logs exactly { evt: 'mem', logError: 'unserializable fields' }").toEqual({
      evt: 'mem',
      logError: 'unserializable fields',
    });
  });

  it('prints exactly the line formatEvent returns', () => {
    const fields = { session: 'abcd1234', bytes: 1.5, reason: undefined };
    logEvent('batch.file', fields);
    expect(log.spy.mock.calls[0]![0], "logEvent('batch.file', fields) prints formatEvent('batch.file', fields)").toBe(formatEvent('batch.file', fields));
  });
});

describe('formatEvent', () => {
  it("redacts an Error even when its own toJSON() would expose the message", () => {
    const err = new Error('Holiday Beach.jpg upload failed');
    Object.assign(err, { toJSON: () => ({ message: err.message }) });
    const line = formatEvent('gateway.error', { error: err, nested: { err } });
    expect(line, 'an Error with toJSON() is still logged as its category only, not its message').not.toContain('Holiday Beach');
    expect(JSON.parse(line), 'both the top-level and the nested Error become describeError output').toMatchObject({ error: 'Error', nested: { err: 'Error' } });
  });

  it('returns the JSON line with evt first, undefined fields dropped and Errors as describeError text, without printing anything', () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const err = Object.assign(new Error('boom while writing Lakeside Secret 2026.mp4'), { code: 'EPIPE' });
      const line = formatEvent('gateway.error', { error: err, skipped: undefined, n: 0 });
      expect(typeof line, 'formatEvent returns a string').toBe('string');
      expect(line.startsWith('{"evt":"gateway.error"'), 'the returned line starts with the evt key').toBe(true);
      const parsed = JSON.parse(line) as Record<string, unknown>;
      expect(Object.keys(parsed), 'an undefined field is dropped from the formatted line').not.toContain('skipped');
      expect(parsed, "an Error field becomes describeError(err), here 'Error EPIPE' (no message or stack), and other fields are kept").toEqual({
        evt: 'gateway.error',
        error: 'Error EPIPE',
        n: 0,
      });
      expect(line.includes('Lakeside Secret'), `formatEvent's line must not contain the error's message or stack; line: ${line}`).toBe(false);
      expect(formatEvent('gateway.resume'), "formatEvent('gateway.resume') with no fields is just the evt").toBe('{"evt":"gateway.resume"}');
      expect(spy, 'formatEvent itself never writes to console.log').not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('returns the fixed marker for unserializable fields instead of throwing', () => {
    const circular: Record<string, unknown> = {};
    circular.loop = circular;
    expect(() => formatEvent('mem', { circular }), 'formatEvent with a circular field does not throw').not.toThrow();
    expect(formatEvent('mem', { circular }), "formatEvent with a circular field returns the fixed 'unserializable fields' marker line").toBe(
      JSON.stringify({ evt: 'mem', logError: 'unserializable fields' }),
    );
  });
});

describe('describeError', () => {
  class DiscordAPIError extends Error {
    override name = 'DiscordAPIError';
    readonly status = 413;
    readonly code = 40005;
  }
  class PostgresError extends Error {
    override name = 'PostgresError';
    readonly code = '23505';
  }

  it('gives just the name for a plain Error, never its message', () => {
    expect(describeError(new Error('ENOENT /tmp/Holiday.jpg')), "new Error('ENOENT /tmp/Holiday.jpg') is described as 'Error'").toBe('Error');
    expect(describeError(new TypeError('x is not a function')), "a TypeError is described as 'TypeError'").toBe('TypeError');
  });

  it('appends a numeric status and a simple code, joined by spaces', () => {
    expect(describeError(new DiscordAPIError('Request entity too large: Holiday.jpg')), "a DiscordAPIError with status 413 and code 40005 is 'DiscordAPIError 413 40005'").toBe(
      'DiscordAPIError 413 40005',
    );
    expect(
      describeError(new PostgresError('duplicate key value violates unique constraint (name)=(Holiday.jpg)')),
      "a PostgresError with code '23505' is 'PostgresError 23505', without the message quoting the filename",
    ).toBe('PostgresError 23505');
    expect(describeError(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })), "an Error with code 'ECONNRESET' is 'Error ECONNRESET'").toBe(
      'Error ECONNRESET',
    );
  });

  it('leaves out a status that is not a number and a code that is not simple', () => {
    expect(describeError(Object.assign(new Error('m'), { status: '413' })), "a string status '413' is left out").toBe('Error');
    expect(describeError(Object.assign(new Error('m'), { code: { nested: true } })), 'an object code is left out').toBe('Error');
    expect(
      describeError(Object.assign(new Error('m'), { code: 'key (name)=(Holiday Secret.jpg) exists' })),
      'a code containing spaces and punctuation (which could quote a filename) is left out',
    ).toBe('Error');
  });

  it("logs only 'Denied' for a Denied error, never its user-facing text, which can name a file", () => {
    const denied = new Denied('Lakeside Secret 2026.mp4 seems to be cut off partway.');
    expect(describeError(denied), "a Denied whose message names a file is described as just 'Denied'").toBe('Denied');
  });

  it('keeps a name like DiscordAPIError[50035] but never a name that carries free text', () => {
    const coded = Object.assign(new Error('x'), { name: 'DiscordAPIError[50035]' });
    expect(describeError(coded), 'a Discord name with a numeric code is kept as-is').toBe('DiscordAPIError[50035]');
    const texty = Object.assign(new Error('x'), { name: 'DiscordAPIError[Holiday Beach.jpg is invalid]' });
    expect(describeError(texty), "a name carrying free text (here a filename) is replaced by 'Error'").toBe('Error');
    const wordy = Object.assign(new Error('x'), { name: 'Lakeside_Secret_2026' });
    expect(describeError(wordy), "an identifier-shaped name that isn't an error type is replaced by 'Error'").toBe('Error');
    expect(describeError(Object.assign(new Error('x'), { name: 'PostgresError', code: '23505' })), 'error-type names are kept').toBe('PostgresError 23505');
  });

  it('gives typeof for a non-Error value', () => {
    expect(describeError('Holiday.jpg failed'), "a thrown string is described as 'string', not its text").toBe('string');
    expect(describeError(42), "a thrown number is 'number'").toBe('number');
    expect(describeError(undefined), "undefined is 'undefined'").toBe('undefined');
    expect(describeError(null), "null is 'object'").toBe('object');
    expect(describeError({ message: 'Holiday.jpg' }), "a plain object with a message is 'object'").toBe('object');
  });
});

describe('describeError never throws', () => {
  it("gives 'Error' when reading status or code throws", () => {
    const badStatus = new Error('m');
    Object.defineProperty(badStatus, 'status', {
      get() {
        throw new Error('status getter exploded');
      },
    });
    const badCode = new Error('m');
    Object.defineProperty(badCode, 'code', {
      get() {
        throw new Error('code getter exploded');
      },
    });
    expect(() => describeError(badStatus), 'describeError on an Error whose status getter throws does not throw').not.toThrow();
    expect(describeError(badStatus), "an Error whose status getter throws is described as 'Error'").toBe('Error');
    expect(describeError(badCode), "an Error whose code getter throws is described as 'Error'").toBe('Error');
  });
});
