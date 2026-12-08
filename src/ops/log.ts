import { extname } from 'node:path';

function serializeError(err: Error): Record<string, unknown> {
  const code = (err as { code?: unknown }).code;
  return { name: err.name, message: err.message, stack: err.stack, ...(code !== undefined ? { code } : {}) };
}

const replacer = (_key: string, value: unknown) => (value instanceof Error ? serializeError(value) : value);

/** The JSON line for an event; undefined fields are dropped, and fields that can't be serialised become a marker. */
export function formatEvent(evt: string, fields?: Record<string, unknown>): string {
  try {
    return JSON.stringify({ evt, ...fields }, replacer);
  } catch {
    // A fixed marker: JSON.stringify's own message can quote object keys.
    return JSON.stringify({ evt, logError: 'unserializable fields' });
  }
}

/** Writes one JSON line `{ evt, ...fields }` to stdout; it never throws. */
export function logEvent(evt: string, fields?: Record<string, unknown>): void {
  try {
    console.log(formatEvent(evt, fields));
  } catch {
    // Logging must never break the caller.
  }
}

/**
 * An error's type, HTTP status and code, without its message: database errors quote query parameters (which can
 * include filenames), so messages stay out of batch logs. A Denied message is our own text and is kept.
 */
export function describeError(err: unknown): string {
  try {
    if (!(err instanceof Error)) return typeof err;
    if (err.name === 'Denied') return `Denied: ${err.message}`;
    const { status, code } = err as { status?: unknown; code?: unknown };
    const parts = [String(err.name)];
    if (typeof status === 'number') parts.push(String(status));
    if ((typeof code === 'string' && /^[\w.-]{1,40}$/.test(code)) || typeof code === 'number') parts.push(String(code));
    return parts.join(' ');
  } catch {
    return 'Error';
  }
}

const LOGGED_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'heic', 'heif', 'avif', 'mp4', 'mov', 'm4v', 'webm']);

/** A known extension, 'other', or '' for none: the filename itself never goes in a log. */
export function logExt(filename: string): string {
  const ext = extname(filename).slice(1).toLowerCase();
  return !ext ? '' : LOGGED_EXTS.has(ext) ? ext : 'other';
}
