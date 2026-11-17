import { deny } from '../core/errors.js';
import { safe } from './ui.js';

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
