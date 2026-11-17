import { describe, expect, it } from 'vitest';
import { pickByName, pickOption } from '../../src/bot/pick.js';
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

describe('pickOption', () => {
  type P = { id: string; name: string };
  const ID = '123456789012345678';
  const victim: P = { id: ID, name: 'Ann' };
  const impostor: P = { id: '876543210987654321', name: ID };
  const id = (p: P) => p.id;
  const optionRefused = (raw: string, byId: P | undefined, byName: P[]) => {
    try {
      pickOption(raw, byId, byName, id, refusals);
    } catch (error) {
      expect(error).toBeInstanceOf(Denied);
      return (error as Denied).message;
    }
    throw new Error('expected a refusal');
  };

  it('takes the entry an autocomplete ID points at', () => {
    expect(pickOption(ID, victim, [], id, refusals)).toBe(victim);
  });

  it('refuses text that is both one entry\'s ID and another entry\'s name, rather than guessing', () => {
    expect(optionRefused(ID, victim, [impostor])).toBe(`More than one matches ${ID}. Pick one from the list.`);
  });

  it('falls back to names when the text is no entry\'s ID', () => {
    expect(pickOption(ID, undefined, [impostor], id, refusals)).toBe(impostor);
    expect(optionRefused(ID, undefined, [])).toBe(`Nobody called ${ID}.`);
  });

  it('still takes the ID when the only exact name match is that same entry', () => {
    const self: P = { id: ID, name: ID };
    expect(pickOption(ID, self, [{ ...self }], id, refusals)).toBe(self);
  });
});
