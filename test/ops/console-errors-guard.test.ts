// Logs must never carry a raw error: Discord API errors echo the request payload, database errors echo query
// parameters and ffmpeg output can quote metadata, so a raw error (or a rejection reason) printed with console.* can put
// filenames, names or captions in the logs. Errors go through describeError() from src/ops/log.ts instead, which keeps
// only the error's name, HTTP status and a safe code. This guard reads every .ts file under src/ and lists each
// console call that still passes an error value directly.
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = fileURLToPath(new URL('../../src/', import.meta.url));
const ROOT = join(SRC, '..');

/** Every .ts file under src/, as paths relative to the repo root with forward slashes. */
function sourceFiles(dir = SRC): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.(c|m)?tsx?$/.test(entry.name) ? [relative(ROOT, path).split(sep).join('/')] : [];
  });
}

const blank = (s: string) => s.replace(/[^\n]/g, ' ');

/**
 * `src` with comments, string literals and template-literal text replaced by spaces (newlines kept, so line numbers
 * still match). Template `${...}` expressions are kept as code. Console calls inside comments or strings then disappear,
 * and commas or brackets inside strings no longer split or end an argument list.
 */
function codeOnly(src: string): string {
  let out = '';
  let i = 0;

  function quoted() {
    const quote = src[i];
    let end = i + 1;
    while (end < src.length && src[end] !== quote && src[end] !== '\n') end += src[end] === '\\' ? 2 : 1;
    end = Math.min(end + 1, src.length);
    out += blank(src.slice(i, end));
    i = end;
  }

  function template() {
    out += '`';
    i++;
    while (i < src.length) {
      const c = src[i]!;
      if (c === '\\') {
        out += blank(src.slice(i, i + 2));
        i += 2;
      } else if (c === '`') {
        out += '`';
        i++;
        return;
      } else if (c === '$' && src[i + 1] === '{') {
        out += '${';
        i += 2;
        code(true);
        if (i < src.length) {
          out += '}';
          i++;
        }
      } else {
        out += c === '\n' ? '\n' : ' ';
        i++;
      }
    }
  }

  /** A `/` here starts a regex literal (not a division) when what precedes it can't end an expression. */
  function startsRegex(): boolean {
    const before = out.trimEnd();
    return !before || /[(,=:[!&|?{};+\-*%<>~^]$/.test(before) || /\b(?:return|typeof|case|in|of|void|yield|await)$/.test(before);
  }

  /** Blanks the regex literal at `i` (character classes may hold an unescaped `/`), and its flags. */
  function regex() {
    let end = i + 1;
    let inClass = false;
    while (end < src.length && src[end] !== '\n') {
      const c = src[end]!;
      if (c === '\\') end++;
      else if (c === '[') inClass = true;
      else if (c === ']') inClass = false;
      else if (c === '/' && !inClass) break;
      end++;
    }
    end++;
    while (end < src.length && /[a-z]/.test(src[end]!)) end++;
    out += blank(src.slice(i, end));
    i = end;
  }

  /** Copies code; inside a template expression (`inExpression`) it stops at the `}` that closes it. */
  function code(inExpression: boolean) {
    let depth = 0;
    while (i < src.length) {
      const c = src[i]!;
      const next = src[i + 1];
      if (c === '/' && next === '/') {
        const nl = src.indexOf('\n', i);
        const end = nl < 0 ? src.length : nl;
        out += blank(src.slice(i, end));
        i = end;
      } else if (c === '/' && next === '*') {
        const close = src.indexOf('*/', i + 2);
        const end = close < 0 ? src.length : close + 2;
        out += blank(src.slice(i, end));
        i = end;
      } else if (c === '"' || c === "'") {
        quoted();
      } else if (c === '/' && startsRegex()) {
        regex();
      } else if (c === '`') {
        template();
      } else {
        if (inExpression && c === '{') depth++;
        else if (inExpression && c === '}') {
          if (depth === 0) return;
          depth--;
        }
        out += c;
        i++;
      }
    }
  }

  code(false);
  return out;
}

/**
 * In `codeOnly` output: scans from `i` to the first unmatched closing bracket, stepping over template literals.
 * Returns that bracket's index and the indexes of the top-level commas (the separators between call arguments).
 */
function scanArgs(code: string, i: number): { end: number; commas: number[] } {
  const commas: number[] = [];
  let depth = 0;
  let inTemplate = false;
  for (; i < code.length; i++) {
    const c = code[i]!;
    if (c === '`') inTemplate = !inTemplate;
    if (inTemplate) continue;
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') {
      if (depth === 0) return { end: i, commas };
      depth--;
    } else if (c === ',' && depth === 0) commas.push(i);
  }
  return { end: code.length, commas };
}

const ERROR_NAMES = '(?:error|err|e|reason|cause)';
const IDENT = '[A-Za-z_$][\\w$]*';
/**
 * Arguments that hand a raw error to the console:
 * - a bare `error`, `err`, `e`, `reason` or `cause`;
 * - a property chain ending in one of those, such as `result.reason` from Promise.allSettled;
 * - an error's own text: `error.message`, `err.stack`, or `String(error)`.
 */
const RAW_ERROR = new RegExp(
  `^(?:${ERROR_NAMES}|${IDENT}(?:\\??\\.${IDENT})*\\??\\.${ERROR_NAMES}|${ERROR_NAMES}\\??\\.(?:message|stack)|String\\(\\s*${ERROR_NAMES}\\s*\\))$`,
);
const CONSOLE_CALL = /\bconsole\s*\.\s*(log|warn|error|info|debug)\s*\(/g;

/** Every console call in `source` with a raw-error argument, as `file:line: console.method(...) passes \`arg\``. */
function rawErrorLogs(file: string, source: string): string[] {
  const code = codeOnly(source);
  const found: string[] = [];
  for (const match of code.matchAll(CONSOLE_CALL)) {
    const open = match.index + match[0].length;
    const { end, commas } = scanArgs(code, open);
    const bounds = [open - 1, ...commas, end];
    const line = code.slice(0, match.index).split('\n').length;
    for (let k = 0; k + 1 < bounds.length; k++) {
      const arg = code.slice(bounds[k]! + 1, bounds[k + 1]).trim().replace(/^\.\.\./, '');
      if (RAW_ERROR.test(arg)) found.push(`${file}:${line}: console.${match[1]}(...) passes \`${arg}\``);
    }
  }
  return found;
}

describe('the raw-error scanner (checks the guard itself)', () => {
  it('flags bare error identifiers and rejection reasons, on single- and multi-line calls, with the line of the call', () => {
    const sample = [
      "import { describeError } from './log.js';", // 1
      "console.error('Interaction failed', interaction.id, error);", // 2
      'work().catch((error) =>', // 3
      "  console.warn('Split result reply failed', user.id, error),", // 4
      ');', // 5
      "if (result.status === 'rejected') console.error('Shutdown step failed', result.reason);", // 6
      'console.error(', // 7
      "  'Job failed',", // 8
      '  job.id,', // 9
      '  err,', // 10
      ');', // 11
      "console.log(`a ${b}, c`, 'd, (e', e);", // 12
      "console.warn('Copy failed', String(cause), error.message);", // 13
      "const MARKDOWN = /[\\\\*_~`|<>#\\-[\\]()]/; // a regex holding a backtick must not hide the next call", // 14
      "console.warn('Download failed', host, error);", // 15
    ].join('\n');
    expect(
      rawErrorLogs('src/sample.ts', sample),
      'the guard must find every console call in this sample that passes an error value directly (line numbers are those of the `console.` token)',
    ).toEqual([
      'src/sample.ts:2: console.error(...) passes `error`',
      'src/sample.ts:4: console.warn(...) passes `error`',
      'src/sample.ts:6: console.error(...) passes `result.reason`',
      'src/sample.ts:7: console.error(...) passes `err`',
      'src/sample.ts:12: console.log(...) passes `e`',
      'src/sample.ts:13: console.warn(...) passes `String(cause)`',
      'src/sample.ts:13: console.warn(...) passes `error.message`',
      'src/sample.ts:15: console.warn(...) passes `error`',
    ]);
  });

  it('does not flag describeError(...), counts, ids, objects without errors, or calls inside comments and strings', () => {
    const sample = [
      "console.error('Interaction failed', interaction.id, describeError(error));",
      "promise.catch((err) => console.warn('Avatar emoji failed', user.id, describeError(err)));",
      "console.warn('Split part still has metadata:', found.length, 'findings');",
      "console.info('Upload over the size limit', { reported: source.size, limit: sizeLimit });",
      "console.log(`Forgot ${ids.length} image(s): ${what}`);",
      "// console.error('old', error);",
      "/* console.warn('older', err); */",
      "const hint = \"console.error('x', error)\";",
      "console.error('Shutdown step failed', describeError(result.reason));",
      "console.warn('Errors so far', errors, errorCount, e2);",
      "const MARKDOWN = /[\\\\*_~`|<>#\\-[\\]()]/;",
      "console.info('After a regex with a backtick and quote', /'`/.test(x), ids.length);",
    ].join('\n');
    expect(rawErrorLogs('src/sample.ts', sample), 'none of these calls passes a raw error value, so the guard must report nothing').toEqual([]);
  });
});

describe('guard: console calls under src/ never pass a raw error', () => {
  it('every console.log/warn/error/info/debug argument that is an error value is wrapped in describeError(...)', () => {
    const offenders = sourceFiles().flatMap((file) => rawErrorLogs(file, readFileSync(join(ROOT, file), 'utf8')));
    expect(
      offenders,
      'these console calls under src/ pass an error value itself (a bare `error`/`err`/`e`/`reason`/`cause`, a property ' +
        'such as `result.reason`, or the error\'s message/stack). Raw errors can echo filenames, captions or metadata into ' +
        'the logs; pass describeError(value) from src/ops/log.ts instead, keeping the message text and id arguments as they ' +
        'are. Offenders (file:line)',
    ).toEqual([]);
  });
});
