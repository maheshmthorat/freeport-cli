import {
  branchLabel,
  commandLabel,
  formatMemory,
  formatRow,
  formatUptime,
  layoutColumns,
  projectLabel,
  type ColumnSpec,
  type Palette,
} from './format.js';
import type { PortEntry } from './types.js';

export const LIST_COLUMNS: readonly ColumnSpec[] = [
  { header: 'PORT', min: 4, align: 'right' },
  { header: 'PROTO', min: 5, drop: 2 },
  { header: 'PID', min: 3, align: 'right' },
  { header: 'PROJECT', min: 10, max: 28, shrink: 2 },
  { header: 'BRANCH', min: 8, max: 24, shrink: 1 },
  { header: 'COMMAND', min: 16, max: 90, shrink: 3, weight: 2 },
  { header: 'UPTIME', min: 6, drop: 3 },
  { header: 'MEM', min: 5, align: 'right', drop: 1 },
  { header: 'SERVICE', min: 5, max: 16, drop: 0 },
];

/** `[SYSTEM]` / `[DOCKER]` badge for the command column. */
export function badge(e: PortEntry, p: Palette): string {
  if (e.docker) return p.cyan('[DOCKER] ');
  if (e.system) return p.yellow('[SYSTEM] ');
  return '';
}

export function listCells(e: PortEntry, p: Palette): string[] {
  const proto = e.protocol.toUpperCase() + (e.addresses.some((a) => a.includes(':') || a === '*') ? '6' : '');
  return [
    p.bold(String(e.port)),
    p.dim(proto),
    e.pid === null ? p.dim('-') : String(e.pid),
    p.cyan(projectLabel(e)),
    p.magenta(branchLabel(e)),
    badge(e, p) + commandLabel(e),
    p.dim(formatUptime(e.uptimeSeconds)),
    p.dim(formatMemory(e.memoryMB)),
    p.dim(e.tag ?? ''),
  ];
}

/** The enriched port table for `--list` and kill previews. `width` Infinity: no truncation. */
export function renderPortTable(entries: readonly PortEntry[], p: Palette, width: number): string[] {
  const rows = entries.map((e) => listCells(e, p));
  const widths = layoutColumns(LIST_COLUMNS, rows, width);
  const header = formatRow(LIST_COLUMNS.map((c) => p.dim(c.header)), LIST_COLUMNS, widths);
  return [header, ...rows.map((r, i) => {
    const line = formatRow(r, LIST_COLUMNS, widths);
    return entries[i]!.system && !entries[i]!.docker ? p.dim(line) : line;
  })];
}
