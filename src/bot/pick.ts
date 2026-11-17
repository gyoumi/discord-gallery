import { deny } from '../core/errors.js';
import { safe } from './ui.js';

/** The shapes of the IDs autocomplete puts in an option's value: gallery IDs and Discord user IDs. */
export const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
export const SNOWFLAKE = /^\d{17,20}$/;

/**
 * Typed text instead of an autocomplete suggestion: an exact name (ignoring case), or else the only partial match.
 * Never a guess between several, since the result may be removed.
 */
export function pickByName<T extends { name: string }>(found: T[], typed: string, refusals: { missing: string; ambiguous: string }): T {
  const want = typed.trim().toLowerCase();
  const exact = found.filter((f) => f.name.trim().toLowerCase() === want);
  const pool = exact.length ? exact : found;
  if (pool.length === 1) return pool[0]!;
  const shown = safe(typed.trim(), 80);
  deny(pool.length ? `${refusals.ambiguous.replace('{name}', shown)} Pick one from the list.` : refusals.missing.replace('{name}', shown));
}

/**
 * An option that autocomplete fills with an entry's ID but that someone may also type. `byId` is the candidate whose ID
 * is exactly the text, if any; `byName` holds the name matches. A typed name that happens to equal another entry's ID
 * must not pick that entry, so the ID wins only when no other entry is called exactly that, and both at once is refused.
 */
export function pickOption<T extends { name: string }>(
  raw: string,
  byId: T | undefined,
  byName: T[],
  idOf: (t: T) => string,
  refusals: { missing: string; ambiguous: string },
): T {
  if (!byId) return pickByName(byName, raw, refusals);
  const want = raw.trim().toLowerCase();
  if (!byName.some((t) => idOf(t) !== idOf(byId) && t.name.trim().toLowerCase() === want)) return byId;
  deny(`${refusals.ambiguous.replace('{name}', safe(raw.trim(), 80))} Pick one from the list.`);
}
