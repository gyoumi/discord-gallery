function serializeError(err: Error): Record<string, unknown> {
  const code = (err as { code?: unknown }).code;
  return { name: err.name, message: err.message, stack: err.stack, ...(code !== undefined ? { code } : {}) };
}

const replacer = (_key: string, value: unknown) => (value instanceof Error ? serializeError(value) : value);

/** Writes one JSON line `{ evt, ...fields }` to stdout. Undefined fields are dropped; it never throws. */
export function logEvent(evt: string, fields?: Record<string, unknown>): void {
  try {
    let line: string;
    try {
      line = JSON.stringify({ evt, ...fields }, replacer);
    } catch (err) {
      // JSON.stringify's own TypeError (e.g. a circular structure); its message names no field values.
      line = JSON.stringify({ evt, logError: err instanceof TypeError ? err.message : 'unserializable fields' });
    }
    console.log(line);
  } catch {
    // Logging must never break the caller.
  }
}

/**
 * An error's type, HTTP status and code, without its message: database errors quote query parameters (which can
 * include filenames), so messages stay out of batch logs. A Denied message is our own text and is kept.
 */
export function describeError(err: unknown): string {
  if (!(err instanceof Error)) return typeof err;
  if (err.name === 'Denied') return `Denied: ${err.message}`;
  const { status, code } = err as { status?: unknown; code?: unknown };
  const parts = [err.name];
  if (typeof status === 'number') parts.push(String(status));
  if ((typeof code === 'string' && /^[\w.-]{1,40}$/.test(code)) || typeof code === 'number') parts.push(String(code));
  return parts.join(' ');
}
