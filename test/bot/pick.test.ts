import { describe, expect, it } from 'vitest';
import { pickByName } from '../../src/bot/pick.js';
import { Denied } from '../../src/core/errors.js';

const refusals = { missing: 'Nobody called {name}.', ambiguous: 'More than one matches {name}.' };
const people = [{ name: 'Ann Max' }, { name: 'Max' }, { name: 'Maxine' }];

const refused = (found: { name: string }[], typed: string) => {
  try {
    pickByName(found, typed, refusals);
  } catch (error) {
    expect(error).toBeInstanceOf(Denied);
    return (error as Denied).message;
  }
  throw new Error('expected a refusal');
};

describe('pickByName', () => {
  it('prefers an exact name, ignoring case and outer spaces, over earlier partial matches', () => {
    expect(pickByName(people, ' max ', refusals)).toBe(people[1]);
  });

  it('takes a partial match only when it is the only one', () => {
    expect(pickByName([{ name: 'Maxine' }], 'xin', refusals).name).toBe('Maxine');
    expect(refused([{ name: 'Ann Max' }, { name: 'Maxine' }], 'Max')).toBe('More than one matches Max. Pick one from the list.');
  });

  it('refuses two people with the same name, and no matches', () => {
    expect(refused([{ name: 'Max' }, { name: 'max' }], 'Max')).toContain('More than one matches Max.');
    expect(refused([], 'Zo_e')).toBe('Nobody called Zo\\_e.');
  });
});
