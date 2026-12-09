import { emitKeypressEvents } from 'node:readline';
import {
  branchLabel,
  commandLabel,
  formatMemory,
  formatRow,
  formatUptime,
  layoutColumns,
  locationLabel,
  palette,
  projectLabel,
  stripAnsi,
  truncate,
  type ColumnSpec,
  type Palette,
} from './format.js';
import { freeEntries } from './killer.js';
import { isDevPort, listPorts } from './scanner.js';
import { badge } from './table.js';
import type { KillOptions, KillResult, PortEntry } from './types.js';

export const entryKey = (e: PortEntry): string => `${e.protocol}:${e.port}:${e.pid ?? '-'}`;

export type Tone = 'info' | 'success' | 'warn' | 'error';

export interface TuiState {
  entries: PortEntry[];
  filter: string;
  mode: 'browse' | 'filter' | 'confirm' | 'busy';
  /** Index into the visible rows. */
  cursor: number;
  /** First visible row (scrolling). */
  offset: number;
  selected: Set<string>;
  message: { text: string; tone: Tone } | null;
  devOnly: boolean;
  /** Started with --force: system processes may be killed. */
  allowSystem: boolean;
  pending: PortEntry[];
}

export interface Key {
  name?: string;
  sequence?: string;
  ctrl?: boolean;
  meta?: boolean;
}

export type Effect = { type: 'quit' } | { type: 'refresh' } | { type: 'kill'; entries: PortEntry[] } | null;

export function initialState(entries: PortEntry[], options: { devOnly?: boolean; allowSystem?: boolean } = {}): TuiState {
  return {
    entries,
    filter: '',
    mode: 'browse',
    cursor: 0,
    offset: 0,
    selected: new Set(),
    message: null,
    devOnly: options.devOnly === true,
    allowSystem: options.allowSystem === true,
    pending: [],
  };
}

/** Rows after the dev-only switch and the `/` filter (port, project, branch, command, tag, container). */
export function visibleEntries(state: Pick<TuiState, 'entries' | 'filter' | 'devOnly'>): PortEntry[] {
  const needle = state.filter.trim().toLowerCase();
  return state.entries.filter((e) => {
    if (state.devOnly && !isDevPort(e)) return false;
    if (!needle) return true;
    const hay = [String(e.port), e.project?.name, e.gitBranch, e.command, e.name, e.tag, e.docker?.name, e.cwd, e.pid === null ? '' : String(e.pid)]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    return hay.includes(needle);
  });
}

const clamp = (n: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, n));

/** Replace the entries after a scan, keeping the cursor on the same row when it still exists. */
export function withEntries(state: TuiState, entries: PortEntry[]): TuiState {
  const current = visibleEntries(state)[state.cursor];
  const keys = new Set(entries.map(entryKey));
  const next: TuiState = { ...state, entries, selected: new Set([...state.selected].filter((k) => keys.has(k))) };
  const visible = visibleEntries(next);
  const at = current ? visible.findIndex((e) => entryKey(e) === entryKey(current)) : -1;
  next.cursor = at >= 0 ? at : clamp(state.cursor, 0, Math.max(0, visible.length - 1));
  return next;
}

const move = (state: TuiState, delta: number): TuiState => {
  const count = visibleEntries(state).length;
  return { ...state, cursor: count === 0 ? 0 : clamp(state.cursor + delta, 0, count - 1) };
};

const describe = (e: PortEntry): string => `${e.port} ${e.docker ? e.docker.name : (e.name ?? '?')}`;

/** Apply one key press. Pure: returns the next state and what the caller should do. */
export function reduce(state: TuiState, key: Key): { state: TuiState; effect: Effect } {
  const none = (s: TuiState): { state: TuiState; effect: Effect } => ({ state: s, effect: null });
  if (key.ctrl && key.name === 'c') return { state, effect: { type: 'quit' } };
  if (state.mode === 'busy') return none(state);

  if (state.mode === 'confirm') {
    if (key.name === 'y' || key.sequence === 'y' || key.sequence === 'Y') {
      return { state: { ...state, mode: 'busy', message: { text: 'Stopping…', tone: 'info' } }, effect: { type: 'kill', entries: state.pending } };
    }
    return none({ ...state, mode: 'browse', pending: [], message: { text: 'Cancelled.', tone: 'info' } });
  }

  if (state.mode === 'filter') {
    if (key.name === 'return' || key.name === 'enter') return none({ ...state, mode: 'browse' });
    if (key.name === 'escape') return none({ ...state, mode: 'browse', filter: '', cursor: 0, offset: 0 });
    if (key.name === 'backspace') return none({ ...state, filter: state.filter.slice(0, -1), cursor: 0, offset: 0 });
    if (key.name === 'up') return none(move(state, -1));
    if (key.name === 'down') return none(move(state, 1));
    const ch = key.sequence ?? '';
    if (!key.ctrl && !key.meta && ch.length === 1 && ch >= ' ') return none({ ...state, filter: state.filter + ch, cursor: 0, offset: 0 });
    return none(state);
  }

  const visible = visibleEntries(state);
  const page = 10;
  switch (key.name) {
    case 'up':
    case 'k':
      return none(move(state, -1));
    case 'down':
    case 'j':
      return none(move(state, 1));
    case 'pageup':
      return none(move(state, -page));
    case 'pagedown':
      return none(move(state, page));
    case 'home':
      return none(move(state, -Infinity));
    case 'end':
      return none(move(state, Infinity));
    case 'space': {
      const e = visible[state.cursor];
      if (!e) return none(state);
      const selected = new Set(state.selected);
      if (selected.has(entryKey(e))) selected.delete(entryKey(e));
      else selected.add(entryKey(e));
      return none(move({ ...state, selected, message: null }, 1));
    }
    case 'a': {
      const dev = visible.filter(isDevPort).map(entryKey);
      if (dev.length === 0) return none({ ...state, message: { text: 'No dev ports (TCP 3000–9999) in view.', tone: 'warn' } });
      const selected = new Set(state.selected);
      const all = dev.every((k) => selected.has(k));
      for (const k of dev) {
        if (all) selected.delete(k);
        else selected.add(k);
      }
      return none({ ...state, selected, message: { text: all ? 'Cleared dev port selection.' : `Selected ${dev.length} dev port${dev.length === 1 ? '' : 's'}.`, tone: 'info' } });
    }
    case 'd':
      return none({ ...state, devOnly: !state.devOnly, cursor: 0, offset: 0, message: { text: state.devOnly ? 'Showing all ports.' : 'Showing dev ports only (TCP 3000–9999).', tone: 'info' } });
    case 'r':
      return { state: { ...state, message: { text: 'Scanning…', tone: 'info' } }, effect: { type: 'refresh' } };
    case 'q':
      return { state, effect: { type: 'quit' } };
    case 'escape':
      if (state.filter) return none({ ...state, filter: '', cursor: 0, offset: 0 });
      return { state, effect: { type: 'quit' } };
    case 'return':
    case 'enter': {
      const chosen = state.selected.size > 0 ? visible.filter((e) => state.selected.has(entryKey(e))) : visible.slice(state.cursor, state.cursor + 1);
      if (chosen.length === 0) return none({ ...state, message: { text: 'Nothing to stop.', tone: 'warn' } });
      const blocked = chosen.filter((e) => !e.docker && (e.pid === null || (e.system && (!state.allowSystem || e.systemReason?.startsWith('this freeport')))));
      const targets = chosen.filter((e) => !blocked.includes(e));
      if (targets.length === 0) {
        const e = blocked[0]!;
        const hint = e.pid === null ? 'run freeport with sudo' : 'start freeport with --force';
        return none({ ...state, message: { text: `${e.port}: ${e.systemReason ?? 'protected'}; ${hint} to stop it.`, tone: 'error' } });
      }
      const list = targets.slice(0, 3).map(describe).join(', ') + (targets.length > 3 ? `, +${targets.length - 3} more` : '');
      const skip = blocked.length ? ` (${blocked.length} protected skipped)` : '';
      return none({ ...state, mode: 'confirm', pending: targets, message: { text: `Stop ${list}${skip}? y/N`, tone: 'warn' } });
    }
    default:
      if (key.sequence === '/') return none({ ...state, mode: 'filter', message: null });
      if (key.sequence === 'G') return none(move(state, Infinity));
      if (key.sequence === 'g') return none(move(state, -Infinity));
      return none(state);
  }
}

const COLUMNS: readonly ColumnSpec[] = [
  { header: '', min: 5 },
  { header: 'PORT', min: 4, align: 'right' },
  { header: 'PID', min: 3, align: 'right' },
  { header: 'PROJECT', min: 10, max: 26, shrink: 2 },
  { header: 'BRANCH', min: 8, max: 22, shrink: 1 },
  { header: 'COMMAND', min: 16, max: 120, shrink: 3, weight: 2 },
  { header: 'UPTIME', min: 6, drop: 1 },
  { header: 'MEM', min: 5, align: 'right', drop: 0 },
];

function rowCells(e: PortEntry, selected: boolean, p: Palette): string[] {
  return [
    selected ? p.green('[✓]') : p.dim('[ ]'),
    p.bold(String(e.port)),
    e.pid === null ? '-' : String(e.pid),
    p.cyan(projectLabel(e)),
    p.magenta(branchLabel(e)),
    badge(e, p) + commandLabel(e),
    p.dim(formatUptime(e.uptimeSeconds)),
    p.dim(formatMemory(e.memoryMB)),
  ];
}

function details(e: PortEntry | undefined, p: Palette): [string, string] {
  if (!e) return ['', ''];
  const parts = [`${e.protocol.toUpperCase()} ${e.addresses.join(', ')}`];
  if (e.tag) parts.push(e.tag);
  const where = locationLabel(e);
  if (where !== '-') parts.push(where);
  if (e.docker) parts.push(`container ${e.docker.name} (${e.docker.image}); Enter runs ${e.docker.runtime} stop`);
  if (e.supervisor) parts.push(p.yellow(`started by ${e.supervisor.kind} (PID ${e.supervisor.pid}); may restart it`));
  if (e.system && !e.docker) parts.push(p.yellow(`protected: ${e.systemReason}`));
  return [parts.join(p.dim(' · ')), p.dim(e.command ?? '')];
}

const HELP = '↑↓ move  space select  a dev ports  / filter  d dev only  enter stop  r refresh  q quit';

/** Draw the whole screen for a terminal of `width` × `height`. Keeps the scroll offset on `state`. */
export function renderScreen(state: TuiState, width: number, height: number, p: Palette): string[] {
  const visible = visibleEntries(state);
  const sel = state.selected.size;
  const title = `${p.bold('freeport')}  ${visible.length} port${visible.length === 1 ? '' : 's'}${sel ? ` · ${p.green(`${sel} selected`)}` : ''}${state.devOnly ? p.dim(' · dev only') : ''}`;
  const lines: string[] = [title];
  if (state.mode === 'filter' || state.filter) lines.push(`${p.cyan('/')} ${state.filter}${state.mode === 'filter' ? p.inverse(' ') : ''}`);
  else lines.push('');

  const footer: string[] = [];
  const [info, command] = details(visible[state.cursor], p);
  footer.push(truncate(stripAnsi(info), width) === stripAnsi(info) ? info : truncate(stripAnsi(info), width));
  footer.push(truncate(stripAnsi(command), width));
  if (state.message) {
    const tone = { info: p.cyan, success: p.green, warn: p.yellow, error: p.red }[state.message.tone];
    footer.push(tone(truncate(state.message.text, width)));
  } else footer.push(p.dim(truncate(HELP, width)));

  const room = Math.max(1, height - lines.length - 1 - footer.length);
  let offset = state.offset;
  if (state.cursor < offset) offset = state.cursor;
  if (state.cursor >= offset + room) offset = state.cursor - room + 1;
  offset = clamp(offset, 0, Math.max(0, visible.length - room));
  state.offset = offset;

  const rows = visible.map((e) => rowCells(e, state.selected.has(entryKey(e)), p));
  const widths = layoutColumns(COLUMNS, rows, Math.max(20, width - 2));
  lines.push(`  ${formatRow(COLUMNS.map((c) => p.dim(c.header)), COLUMNS, widths)}`);

  if (visible.length === 0) {
    lines.push(p.dim(state.filter ? `  No ports match "${state.filter}".` : '  No listening ports found.'));
  }
  for (let i = offset; i < Math.min(visible.length, offset + room); i++) {
    const e = visible[i]!;
    const text = formatRow(rows[i]!, COLUMNS, widths);
    const dimmed = e.system && !e.docker ? p.dim(text) : text;
    lines.push(i === state.cursor ? `${p.cyan('❯')} ${p.bold(dimmed)}` : `  ${dimmed}`);
  }
  while (lines.length < height - footer.length) lines.push('');
  return [...lines.slice(0, Math.max(0, height - footer.length)), ...footer].map((l) => (stripAnsi(l).length > width ? truncate(stripAnsi(l), width) : l));
}

export interface TuiOptions {
  devOnly?: boolean;
  kill: KillOptions;
  color?: boolean | undefined;
}

function summary(results: readonly KillResult[]): { text: string; tone: Tone } {
  const ok = results.filter((r) => r.ok);
  const bad = results.filter((r) => !r.ok);
  if (bad.length === 0) return { text: `Freed ${ok.map((r) => r.port).join(', ')}.`, tone: 'success' };
  const first = bad[0]!;
  return { text: `${ok.length ? `Freed ${ok.map((r) => r.port).join(', ')}. ` : ''}${first.port}: ${first.message ?? first.action}`, tone: 'error' };
}

/**
 * Run the interactive picker until the user quits. Uses the alternate screen and raw key
 * presses; the terminal is restored on every exit path. Returns what was stopped.
 */
export async function runTui(options: TuiOptions): Promise<KillResult[]> {
  const { stdin, stdout } = process;
  const p = palette(stdout, options.color);
  let state = initialState(await listPorts(), { devOnly: options.devOnly === true, allowSystem: options.kill.force === true || options.kill.allowSystem === true });
  const log: KillResult[] = [];

  const draw = (): void => {
    const lines = renderScreen(state, stdout.columns || 80, stdout.rows || 24, p);
    stdout.write(`\u001b[H${lines.map((l) => `${l}\u001b[K`).join('\r\n')}\u001b[J`);
  };
  let restored = false;
  const restore = (): void => {
    if (restored) return;
    restored = true;
    if (stdin.isTTY) stdin.setRawMode(false);
    stdin.pause();
    stdout.write('\u001b[?25h\u001b[?1049l');
  };
  process.once('exit', restore);

  stdout.write('\u001b[?1049h\u001b[?25l');
  emitKeypressEvents(stdin);
  stdin.setRawMode(true);
  stdin.resume();
  draw();

  return new Promise<KillResult[]>((resolve) => {
    let working = false;
    const finish = (): void => {
      stdin.off('keypress', onKey);
      stdout.off('resize', draw);
      restore();
      process.off('exit', restore);
      resolve(log);
    };
    const onKey = (_: string | undefined, key: Key | undefined): void => {
      if (!key) return;
      if (working && !(key.ctrl && key.name === 'c')) return;
      const { state: next, effect } = reduce(state, key);
      state = next;
      draw();
      if (!effect) return;
      if (effect.type === 'quit') {
        finish();
        return;
      }
      working = true;
      void (async () => {
        try {
          if (effect.type === 'kill') {
            const results = await freeEntries(effect.entries, options.kill);
            log.push(...results);
            const done = new Set(results.filter((r) => r.ok).map((r) => r.port));
            state = { ...state, mode: 'browse', pending: [], message: summary(results), selected: new Set([...state.selected].filter((k) => !done.has(Number(k.split(':')[1])))) };
          }
          const message = state.message?.text === 'Scanning…' ? null : state.message;
          state = { ...withEntries(state, await listPorts()), message, mode: 'browse' };
        } catch (error) {
          state = { ...state, mode: 'browse', message: { text: (error as Error).message, tone: 'error' } };
        } finally {
          working = false;
          draw();
        }
      })();
    };
    stdin.on('keypress', onKey);
    stdout.on('resize', draw);
  });
}
