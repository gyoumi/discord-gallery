import { extname } from 'node:path';

// Errors become their category only: messages and stacks can quote filenames, query parameters or request payloads.
// Checks the holder's own value: JSON.stringify calls an Error's toJSON() before the replacer sees it.
function replacer(this: Record<string, unknown>, key: string, value: unknown) {
  const raw = this[key];
  return raw instanceof Error ? describeError(raw) : value;
}

/**
 * The JSON line for an event; undefined fields are dropped, errors become `describeError` text, and fields that can't
 * be serialised become a marker.
 */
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
 * include filenames), so messages stay out of logs. That includes Denied: its user-facing text can name a file.
 */
export function describeError(err: unknown): string {
  try {
    if (!(err instanceof Error)) return typeof err;
    const { status, code } = err as { status?: unknown; code?: unknown };
    // Only error-type names (TypeError, PostgresError, DiscordAPIError[50035]) and our own Denied; any other name could
    // be free text, so it becomes 'Error'.
    const name = String(err.name);
    const parts = [/^[A-Z][A-Za-z]{0,40}Error(\[\d{1,10}\])?$/.test(name) || name === 'Denied' ? name : 'Error'];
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
