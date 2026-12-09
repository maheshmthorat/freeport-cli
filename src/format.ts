import { homedir } from 'node:os';
import { shortenPath } from './context.js';
import type { PortEntry } from './types.js';

export interface Palette {
  enabled: boolean;
  bold: (s: string) => string;
  dim: (s: string) => string;
  red: (s: string) => string;
  green: (s: string) => string;
  yellow: (s: string) => string;
  blue: (s: string) => string;
  magenta: (s: string) => string;
  cyan: (s: string) => string;
  inverse: (s: string) => string;
}

const wrap = (open: number, close: number) => (s: string): string => (s ? `\u001b[${open}m${s}\u001b[${close}m` : s);
const plain = (s: string): string => s;

/** Colors for a stream: `override` (--color/--no-color), then NO_COLOR / FORCE_COLOR, then TTY. */
export function palette(stream: { isTTY?: boolean }, override?: boolean, env: NodeJS.ProcessEnv = process.env): Palette {
  let on: boolean;
  if (override !== undefined) on = override;
  else if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') on = false;
  else if (env.FORCE_COLOR !== undefined) on = env.FORCE_COLOR !== '0' && env.FORCE_COLOR !== 'false';
  else on = stream.isTTY === true && env.TERM !== 'dumb';
  if (!on) {
    return { enabled: false, bold: plain, dim: plain, red: plain, green: plain, yellow: plain, blue: plain, magenta: plain, cyan: plain, inverse: plain };
  }
  return {
    enabled: true,
    bold: wrap(1, 22),
    dim: wrap(2, 22),
    red: wrap(31, 39),
    green: wrap(32, 39),
    yellow: wrap(33, 39),
    blue: wrap(34, 39),
    magenta: wrap(35, 39),
    cyan: wrap(36, 39),
    inverse: wrap(7, 27),
  };
}

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;
export const stripAnsi = (s: string): string => s.replace(ANSI, '');

/** Terminal cells a string takes (wide East Asian characters count two). */
export function displayWidth(s: string): number {
  let w = 0;
  for (const ch of stripAnsi(s)) {
    const cp = ch.codePointAt(0)!;
    if (cp < 32) continue;
    w += (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0x1f300 && cp <= 0x1faff) ? 2 : 1;
  }
  return w;
}

/** Cut plain text to `width` cells, ending with `…` when shortened. */
export function truncate(s: string, width: number): string {
  if (width <= 0) return '';
  if (displayWidth(s) <= width) return s;
  let out = '';
  let w = 0;
  for (const ch of s) {
    const cw = displayWidth(ch);
    if (w + cw > width - 1) break;
    out += ch;
    w += cw;
  }
  return `${out}…`;
}

export const padEnd = (s: string, width: number): string => s + ' '.repeat(Math.max(0, width - displayWidth(s)));
export const padStart = (s: string, width: number): string => ' '.repeat(Math.max(0, width - displayWidth(s))) + s;

/** `45s`, `12m`, `2h 13m`, `3d 4h`. */
export function formatUptime(seconds: number | null): string {
  if (seconds === null) return '-';
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

export function formatMemory(mb: number | null): string {
  if (mb === null) return '-';
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`;
  return `${Math.round(mb)} MB`;
}

/**
 * Command line made readable: the executable as its name (`node`, not
 * `~/.nvm/versions/node/v24/bin/node`), the project folder as `.`, the repository root as its
 * folder name, and the home folder as `~`.
 */
export function commandLabel(entry: PortEntry, home: string = homedir()): string {
  if (entry.pid === null) return entry.docker ? 'docker-proxy' : '(another user)';
  let cmd = (entry.command ?? entry.name ?? '').replace(/\s+/g, ' ').trim();
  const exe = /^(\/[^\s]+|"[^"]+"|[A-Za-z]:\\\S+)/.exec(cmd)?.[1];
  if (exe) cmd = exe.replace(/^"|"$/g, '').split(/[\\/]/).pop()! + cmd.slice(exe.length);
  const replace = (from: string | undefined, to: string): void => {
    if (from && from.length > 1) cmd = cmd.split(`${from}/`).join(`${to}/`);
  };
  replace(entry.project?.root ?? entry.cwd ?? undefined, '.');
  const gitRoot = entry.git?.root;
  if (gitRoot && gitRoot !== entry.project?.root) replace(gitRoot, gitRoot.split(/[\\/]/).pop() ?? gitRoot);
  replace(home, '~');
  return cmd || '-';
}

export const projectLabel = (e: PortEntry): string => e.docker?.name ?? e.project?.name ?? '-';
export const branchLabel = (e: PortEntry): string => e.gitBranch ?? '-';
export const locationLabel = (e: PortEntry): string => (e.cwd ? shortenPath(e.cwd) : e.project ? shortenPath(e.project.root) : '-');

export interface ColumnSpec {
  header: string;
  /** Shrinks down to this width before columns are dropped. */
  min: number;
  max?: number;
  align?: 'left' | 'right';
  /** The column can shrink to fit; columns are shrunk evenly, relative to `weight`. */
  shrink?: number;
  /** Share of the width a shrinking column keeps compared to the others. Default 1. */
  weight?: number;
  /** May be dropped when the terminal is too narrow (lower drops first). */
  drop?: number;
}

/**
 * Fit columns into `width` cells: shrink flexible columns in order, then drop optional ones.
 * Returns the width of each column (0 = dropped). `Infinity` keeps everything full width.
 */
export function layoutColumns(specs: readonly ColumnSpec[], rows: readonly string[][], width: number, gap = 2): number[] {
  const widths = specs.map((spec, i) => {
    const natural = Math.max(displayWidth(spec.header), ...rows.map((r) => displayWidth(r[i] ?? '')));
    return Math.min(spec.max ?? Infinity, natural);
  });
  if (!Number.isFinite(width)) return widths;
  const total = (): number => {
    const shown = widths.filter((w) => w > 0);
    return shown.reduce((a, b) => a + b, 0) + gap * Math.max(0, shown.length - 1);
  };
  const order = specs.map((s, i) => ({ s, i })).filter(({ s }) => s.shrink !== undefined);
  const floor = widths.map((w, i) => Math.min(specs[i]!.min, w));
  // Take one cell at a time from the widest flexible column (relative to its weight).
  for (let over = total() - width; over > 0; over--) {
    let pick = -1;
    let best = -1;
    for (const { s, i } of order) {
      if (widths[i]! <= floor[i]!) continue;
      const score = widths[i]! / (s.weight ?? 1);
      if (score > best) {
        best = score;
        pick = i;
      }
    }
    if (pick === -1) break;
    widths[pick]!--;
  }
  const drops = specs.map((s, i) => ({ s, i })).filter(({ s }) => s.drop !== undefined).sort((a, b) => a.s.drop! - b.s.drop!);
  for (const { i } of drops) {
    if (total() <= width) break;
    widths[i] = 0;
  }
  // Still too wide: squeeze the flexible columns below their minimum.
  for (const { i } of order) {
    const over = total() - width;
    if (over <= 0) break;
    widths[i] = Math.max(3, widths[i]! - over);
  }
  return widths;
}

/** One table row, cells truncated and padded to the column widths. */
export function formatRow(cells: readonly string[], specs: readonly ColumnSpec[], widths: readonly number[], gap = 2): string {
  const out: string[] = [];
  cells.forEach((cell, i) => {
    const w = widths[i] ?? 0;
    if (w === 0) return;
    const text = truncate(stripAnsi(cell), w) === stripAnsi(cell) ? cell : truncate(stripAnsi(cell), w);
    out.push(specs[i]?.align === 'right' ? padStart(text, w) : padEnd(text, w));
  });
  return out.join(' '.repeat(gap)).replace(/\s+$/, '');
}
