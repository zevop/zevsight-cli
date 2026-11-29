import chalk from 'chalk';
import { ctx } from './context.js';

/** NO_COLOR / non-TTY: chalk handles it (level 0). */
export const c = chalk;

export function printJson(data: unknown): void {
  process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
}

/** In --json mode print the data and stop; otherwise run the human renderer. */
export function out<T>(data: T, human: (d: T) => void): void {
  if (ctx.json) printJson(data);
  else human(data);
}

export function success(msg: string): void {
  if (!ctx.json) console.log(`${c.green('✓')} ${msg}`);
}

/** Notes for people go to stderr, so stdout stays the data. */
export function info(msg: string): void {
  if (!ctx.json) console.error(c.dim(msg));
}

export function warn(msg: string): void {
  console.error(`${c.yellow('!')} ${msg}`);
}

// eslint-disable-next-line no-control-regex -- ANSI escapes are control characters
const ANSI = /\u001b\[[0-9;]*m/g;
export const stripAnsi = (s: string) => s.replace(ANSI, '');
const width = (s: string) => [...stripAnsi(s)].length;

function truncate(s: string, max: number): string {
  if (width(s) <= max) return s;
  const plain = stripAnsi(s);
  return `${[...plain].slice(0, Math.max(1, max - 1)).join('')}…`;
}

/**
 * A plain table: header, aligned columns, the flexible column truncated to
 * the terminal. Piped output (not a TTY) is tab-separated with no header,
 * so scripts can `cut -f1`.
 */
export function table(headers: string[], rows: string[][], opts: { flex?: number } = {}): void {
  if (!process.stdout.isTTY) {
    for (const r of rows) console.log(r.map((x) => stripAnsi(x)).join('\t'));
    return;
  }
  const cols = process.stdout.columns || 120;
  const flex = opts.flex ?? headers.length - 1;
  const widths = headers.map((h, i) => Math.max(width(h), ...rows.map((r) => width(r[i] ?? ''))));
  const fixed = widths.reduce((n, w, i) => (i === flex ? n : n + w + 2), 0);
  widths[flex] = Math.max(12, Math.min(widths[flex]!, cols - fixed - 1));
  const line = (cells: string[]) =>
    cells
      .map((cell, i) => {
        const t = truncate(cell ?? '', widths[i]!);
        return i === cells.length - 1 ? t : t + ' '.repeat(widths[i]! - width(t) + 2);
      })
      .join('');
  console.log(c.dim(line(headers)));
  for (const r of rows) console.log(line(r));
}

export function kv(pairs: Array<[string, string | null | undefined]>): void {
  const w = Math.max(...pairs.map(([k]) => k.length));
  for (const [k, v] of pairs) if (v) console.log(`${c.dim(k.padEnd(w))}  ${v}`);
}

export function ago(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return '';
  const secs = Math.round((now - new Date(iso).getTime()) / 1000);
  if (secs < 0) return `in ${dur(-secs)}`;
  if (secs < 45) return 'just now';
  return `${dur(secs)} ago`;
}

function dur(secs: number): string {
  const mins = Math.round(secs / 60);
  if (mins < 60) return `${Math.max(1, mins)}m`;
  const h = Math.round(mins / 60);
  if (h < 48) return `${h}h`;
  return `${Math.round(h / 24)}d`;
}

export function shortDate(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', ...(d.getFullYear() !== new Date().getFullYear() ? { year: 'numeric' } : {}) });
}
