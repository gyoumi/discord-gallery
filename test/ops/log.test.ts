import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Denied } from '../../src/core/errors.js';
import { describeError, formatEvent, logEvent, stackFrames } from '../../src/ops/log.js';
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
  it('returns the JSON line with evt first, undefined fields dropped and Errors serialised, without printing anything', () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const err = Object.assign(new Error('boom'), { code: 'EPIPE' });
      const line = formatEvent('gateway.error', { error: err, skipped: undefined, n: 0 });
      expect(typeof line, 'formatEvent returns a string').toBe('string');
      expect(line.startsWith('{"evt":"gateway.error"'), 'the returned line starts with the evt key').toBe(true);
      const parsed = JSON.parse(line) as Record<string, unknown>;
      expect(Object.keys(parsed), 'an undefined field is dropped from the formatted line').not.toContain('skipped');
      expect(parsed, 'an Error field is serialised as { name, message, stack, code } and other fields kept').toMatchObject({
        evt: 'gateway.error',
        n: 0,
        error: { name: 'Error', message: 'boom', code: 'EPIPE', stack: err.stack },
      });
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

  it("keeps the message only for Denied, as 'Denied: <message>'", () => {
    expect(describeError(new Denied('Missing permissions')), "new Denied('Missing permissions') is 'Denied: Missing permissions'").toBe(
      'Denied: Missing permissions',
    );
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

describe('stackFrames', () => {
  it('returns the trimmed "at ..." lines of the stack without the message lines', () => {
    const err = new Error('ENOENT: open /tmp/discord-gallery-batch-x/Holiday-Secret 1.jpg\nsecond message line Holiday-Secret');
    const frames = stackFrames(err);
    expect(Array.isArray(frames) && frames.length > 0, 'a thrown Error has at least one stack frame').toBe(true);
    for (const frame of frames!) {
      expect(frame.startsWith('at '), `every frame starts with "at " (got ${frame})`).toBe(true);
      expect(frame, 'every frame is trimmed').toBe(frame.trim());
      expect(frame.includes('Holiday-Secret'), 'no frame contains the filename from the (multi-line) message').toBe(false);
    }
    const expected = err.stack!.split('\n').filter((l) => l.trimStart().startsWith('at ')).map((l) => l.trim());
    expect(frames, "the frames are exactly the stack's trimmed at-lines, in order").toEqual(expected);
  });

  /** Frames from this test file, proving real `at` lines (not just an empty list) came back. */
  const ownFrames = (frames: string[] | undefined) => (frames ?? []).filter((f) => f.includes('log.test.ts'));

  it('returns the frames of a hand-written stack whose first line holds the message', () => {
    const err = new Error('x');
    err.stack = 'Error: x\n    at a (f.js:1:1)\n    at b (f.js:2:2)';
    expect(stackFrames(err), "stack 'Error: x' plus two frames, for message 'x', gives exactly the two trimmed frames").toEqual([
      'at a (f.js:1:1)',
      'at b (f.js:2:2)',
    ]);
  });

  it("returns undefined when the stack's header does not contain the error's message", () => {
    const err = new Error('x');
    err.stack = 'PostgresError: duplicate key (name)=(Beach.jpg)\n    at query (db.js:10:5)\n    at async storeBatch (batch.js:20:3)';
    expect(stackFrames(err), "a stack whose header ('duplicate key ... Beach.jpg') is not the message 'x' gives undefined").toBeUndefined();

    const later = new Error('needle');
    later.stack = 'Error: something else\n    at a (f.js:1:1)\n    at needle (f.js:2:2)';
    expect(stackFrames(later), "a message found only on a later line, not the first, gives undefined").toBeUndefined();
  });

  it('returns undefined when the text right after the message is not a newline', () => {
    const err = new Error('x');
    err.stack = 'Error: x-and-more\n    at a (f.js:1:1)';
    expect(stackFrames(err), "message 'x' followed by '-and-more' on the header line gives undefined").toBeUndefined();
  });

  it('never returns message lines that look like frames (regression: a message with "\\n    at <filename>")', () => {
    const err = new Error('insert failed params: a.jpg\n    at Holiday_Secret.jpg\nmore');
    const frames = stackFrames(err);
    expect(frames, 'an Error whose message embeds an "at Holiday_Secret.jpg" line still gives frames').toBeDefined();
    expect(JSON.stringify(frames).includes('Holiday_Secret'), 'no returned frame contains the "at Holiday_Secret.jpg" line from the message').toBe(false);
    expect(JSON.stringify(frames).includes('a.jpg'), 'no returned frame contains other message text').toBe(false);
    expect(ownFrames(frames).length, 'the result contains real frames from this test file').toBeGreaterThan(0);
  });

  it('returns frames for a subclass that renames itself after construction (Denied)', () => {
    const err = new Denied('Missing permissions');
    expect(err.name, 'Denied renames itself after construction').toBe('Denied');
    const frames = stackFrames(err);
    expect(ownFrames(frames).length, 'a Denied error still gives real frames from this test file').toBeGreaterThan(0);
    expect(frames!.every((f) => f.startsWith('at ')), 'every Denied frame starts with "at "').toBe(true);
  });

  it('handles hand-written headers for a renamed subclass and an empty message', () => {
    const renamed = new Denied('Missing permissions');
    renamed.stack = 'Error: Missing permissions\n    at check (perm.js:3:9)';
    expect(stackFrames(renamed), "a Denied whose stack header says 'Error: Missing permissions' (name at construction) gives its frame").toEqual([
      'at check (perm.js:3:9)',
    ]);
    const empty = new Error();
    empty.stack = 'Error\n    at a (f.js:1:1)\n    at b (f.js:2:2)';
    expect(stackFrames(empty), "an empty-message Error with header 'Error' gives the frames after the first line").toEqual([
      'at a (f.js:1:1)',
      'at b (f.js:2:2)',
    ]);
  });

  it('returns frames for an Error with an empty message', () => {
    const err = new Error();
    const frames = stackFrames(err);
    expect(ownFrames(frames).length, 'new Error() still gives real frames from this test file').toBeGreaterThan(0);
    expect(frames!.every((f) => f.startsWith('at ')), 'every frame of new Error() starts with "at "').toBe(true);
  });

  it('returns undefined for non-Errors and Errors without a stack', () => {
    expect(stackFrames('Holiday.jpg failed'), 'a thrown string gives undefined').toBeUndefined();
    expect(stackFrames({ stack: '    at fake (x.js:1:1)' }), 'a plain object with a stack property gives undefined').toBeUndefined();
    expect(stackFrames(undefined), 'undefined gives undefined').toBeUndefined();
    const noStack = new Error('m');
    noStack.stack = undefined;
    expect(stackFrames(noStack), 'an Error with no stack gives undefined').toBeUndefined();
  });

  it('never throws, even when reading the stack throws', () => {
    const err = new Error('m');
    Object.defineProperty(err, 'stack', {
      get() {
        throw new Error('stack getter exploded');
      },
    });
    expect(() => stackFrames(err), 'stackFrames on an Error whose stack getter throws does not throw').not.toThrow();
    expect(stackFrames(err), 'an Error whose stack getter throws gives undefined').toBeUndefined();
  });
});
