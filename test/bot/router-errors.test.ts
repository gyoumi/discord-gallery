/*
 * handleInteraction's catch paths (src/bot/router.ts) must log what failed without the raw error: an error's message
 * can quote a filename, caption or Discord's echo of the request. The log keeps the fixed message text, the
 * interaction id and the error's name (describeError from src/ops/log.ts), and never the message or stack.
 *
 * The command table is replaced by one test command whose handler throws, so the real router runs without Discord or
 * a database: the command opens a form ('form' defer), so the router neither defers nor records the user first.
 */
import { inspect } from 'node:util';
import type { Interaction } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

const state = vi.hoisted(() => ({ error: null as unknown }));

// src/db/client.ts connects to DATABASE_URL when imported; the 'form' command below never touches the database.
vi.mock('../../src/db/client.js', () => ({ db: {}, sql: {} }));

vi.mock('../../src/bot/commands.js', () => ({
  commands: [
    {
      data: { name: 'boom' },
      defer: 'form',
      run: async () => {
        throw state.error;
      },
      autocomplete: async () => {
        throw state.error;
      },
    },
  ],
  messageCommands: [],
  components: [],
  modals: [],
}));

const { handleInteraction } = await import('../../src/bot/router.js');

/** Private text that only ever appears in the thrown error's message. */
const FILENAME = 'Lakeside Secret 2026.mp4';
const INTERACTION_ID = '1312345678901234567';

const METHODS = ['log', 'info', 'warn', 'error', 'debug'] as const;
let spies: MockInstance[] = [];

beforeEach(() => {
  spies = METHODS.map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
});
afterEach(() => {
  for (const spy of spies) spy.mockRestore();
  state.error = null;
});

/** Every console call, as `method: arg arg …`, with non-string arguments shown the way Node's console prints them. */
function consoleLines(): string[] {
  return METHODS.flatMap((m, i) =>
    spies[i]!.mock.calls.map((args) => `${m}: ${args.map((a) => (typeof a === 'string' ? a : inspect(a, { depth: 5 }))).join(' ')}`),
  );
}

function errorCalls(): unknown[][] {
  return spies[METHODS.indexOf('error')]!.mock.calls;
}

/** A slash command interaction for `/boom` that hasn't been acknowledged yet. */
function slashCommand() {
  const reply = vi.fn(async () => {});
  const interaction = {
    id: INTERACTION_ID,
    commandName: 'boom',
    isAutocomplete: () => false,
    isChatInputCommand: () => true,
    isMessageContextMenuCommand: () => false,
    isMessageComponent: () => false,
    isModalSubmit: () => false,
    isRepliable: () => true,
    deferred: false,
    replied: false,
    reply,
    editReply: vi.fn(async () => {}),
    followUp: vi.fn(async () => {}),
    user: { id: 'user-1', globalName: 'Olive', username: 'olive', avatar: null },
  } as unknown as Interaction;
  return { interaction, reply };
}

function autocomplete() {
  const respond = vi.fn(async () => {});
  const interaction = {
    id: INTERACTION_ID,
    commandName: 'boom',
    isAutocomplete: () => true,
    respond,
  } as unknown as Interaction;
  return { interaction, respond };
}

describe('router catch path logging', () => {
  it("logs 'Interaction failed' with the interaction id and the error's name, but not its message (which names a file)", async () => {
    state.error = new TypeError(`Cannot read the attachment "${FILENAME}"`);
    const { interaction, reply } = slashCommand();

    await handleInteraction(interaction);

    expect(reply, "existing behaviour: the user still gets the generic 'Something went wrong' reply").toHaveBeenCalledWith(
      expect.objectContaining({ content: 'Something went wrong. Try again in a moment.' }),
    );
    const failed = errorCalls().filter((args) => args[0] === 'Interaction failed');
    expect(
      failed,
      "a /boom handler throwing TypeError should log exactly one console.error whose first argument is 'Interaction failed'; " +
        `console calls seen: ${JSON.stringify(consoleLines())}`,
    ).toHaveLength(1);
    const line = consoleLines().find((l) => l.startsWith('error: Interaction failed'))!;
    expect(line, `the 'Interaction failed' line should include the interaction id ${INTERACTION_ID}`).toContain(INTERACTION_ID);
    expect(line, "the 'Interaction failed' line should include the error's name 'TypeError' (describeError(error))").toContain('TypeError');
    for (const l of consoleLines()) {
      expect(
        l.includes('Lakeside Secret'),
        `the handler threw TypeError('Cannot read the attachment "${FILENAME}"'); no console output may contain that filename ` +
          `(log describeError(error), never the error itself, whose message and stack carry it). Offending line: ${l.slice(0, 300)}`,
      ).toBe(false);
    }
  });

  it("logs 'Autocomplete failed' with the interaction id and the error's name, but not its message", async () => {
    state.error = new RangeError(`No gallery matches "${FILENAME}"`);
    const { interaction, respond } = autocomplete();

    await handleInteraction(interaction);

    expect(respond, 'existing behaviour: a failed autocomplete still answers with an empty list').toHaveBeenCalledWith([]);
    const line = consoleLines().find((l) => l.startsWith('error: Autocomplete failed'));
    expect(line, `an autocomplete handler throwing should log console.error('Autocomplete failed', …); seen: ${JSON.stringify(consoleLines())}`).toBeDefined();
    expect(line, `the 'Autocomplete failed' line should include the interaction id ${INTERACTION_ID}`).toContain(INTERACTION_ID);
    expect(line, "the 'Autocomplete failed' line should include the error's name 'RangeError'").toContain('RangeError');
    for (const l of consoleLines()) {
      expect(
        l.includes('Lakeside Secret'),
        `the autocomplete handler threw RangeError('No gallery matches "${FILENAME}"'); no console output may contain that text. ` +
          `Offending line: ${l.slice(0, 300)}`,
      ).toBe(false);
    }
  });
});
