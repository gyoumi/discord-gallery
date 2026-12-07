function serializeError(err: Error): Record<string, unknown> {
  const code = (err as { code?: unknown }).code;
  return { name: err.name, message: err.message, stack: err.stack, ...(code !== undefined ? { code } : {}) };
}

const replacer = (_key: string, value: unknown) => (value instanceof Error ? serializeError(value) : value);

/** Writes one JSON line `{ evt, ...fields }` to stdout. Undefined fields are dropped; it never throws. */
export function logEvent(evt: string, fields?: Record<string, unknown>): void {
  let line: string;
  try {
    line = JSON.stringify({ evt, ...fields }, replacer);
  } catch (err) {
    line = JSON.stringify({ evt, logError: err instanceof Error ? err.message : String(err) });
  }
  console.log(line);
}
