#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { palette, type Palette } from './format.js';
import { freeEntries } from './killer.js';
import { isDevPort, listPorts } from './scanner.js';
import { renderPortTable } from './table.js';
import { runTui } from './tui.js';
import type { KillOptions, KillResult, PortEntry } from './types.js';
import { VERSION } from './version.js';

const HELP = `freeport-cli ${VERSION}: see which project and branch hold your ports, and free them

Usage
  npx freeport-cli                    interactive picker
  npx freeport-cli 3000               show what holds port 3000, then stop it
  npx freeport-cli 3000 5173 8000     several ports
  npx freeport-cli 3000-3010          every listening port in a range
  npx freeport-cli --list             print the port table and exit

Options
  -l, --list         print the port table and exit
  -d, --dev-only     only TCP ports 3000–9999 held by your own processes
      --json         JSON output: the port list, or the results of stopping
  -y, --yes          stop without asking
  -f, --force        SIGKILL at once instead of SIGTERM first; also allows system processes
  -t, --tree         stop the whole process group, so npm or nodemon cannot restart the server
      --no-color, --color
  -h, --help         show this help
  -v, --version      show the version

Interactive keys
  ↑ ↓ / j k  move       space  select       a  select dev ports    / filter
  enter      stop       r      refresh      d  dev ports only      q quit

Docker-published ports are freed with "docker stop <container>" instead of killing the proxy.
Installed globally (npm i -g freeport-cli), the command is also available as "freeport".
`;

class UsageError extends Error {}

/** `3000`, `3000-3010`, `3000,5173` → ports (ranges kept apart for messages). */
export function parsePortArgs(args: readonly string[]): { ports: number[]; explicit: Set<number>; ranges: Array<[number, number]> } {
  const ports = new Set<number>();
  const explicit = new Set<number>();
  const ranges: Array<[number, number]> = [];
  for (const raw of args.flatMap((a) => a.split(',')).map((a) => a.trim()).filter(Boolean)) {
    const range = /^(\d+)\s*-\s*(\d+)$/.exec(raw);
    if (range) {
      const from = Number(range[1]);
      const to = Number(range[2]);
      if (from < 1 || to > 65535 || from > to) throw new UsageError(`invalid port range "${raw}" (use 1-65535, low-high)`);
      ranges.push([from, to]);
      for (let p = from; p <= to; p++) ports.add(p);
      continue;
    }
    if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > 65535) throw new UsageError(`"${raw}" is not a port (1-65535) or range (3000-3010)`);
    ports.add(Number(raw));
    explicit.add(Number(raw));
  }
  return { ports: [...ports], explicit, ranges };
}

function ask(question: string): Promise<boolean> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    rl.question(question, (answer) => {
      rl.close();
      resolve(/^y(es)?$/i.test(answer.trim()));
    });
    rl.on('SIGINT', () => {
      rl.close();
      resolve(false);
    });
  });
}

const tableWidth = (): number => (process.stdout.isTTY ? process.stdout.columns || 100 : Infinity);

function warnings(entries: readonly PortEntry[], p: Palette, force: boolean, tree: boolean): string[] {
  const out: string[] = [];
  for (const e of entries) {
    if (e.docker) {
      out.push(`${p.cyan('ℹ')} ${e.port} is published by container ${p.bold(e.docker.name)} (${e.docker.image}); it will be stopped with "${e.docker.runtime} stop".`);
    } else if (e.pid === null) {
      out.push(`${p.yellow('⚠')} ${e.port} belongs to another user's process; run with sudo to stop it.`);
    } else if (e.system) {
      out.push(`${p.yellow('⚠')} ${e.port} ${e.name}: ${e.systemReason}.${force ? ' Stopping anyway (--force).' : ' Skipped; use --force to stop it.'}`);
    }
    if (e.supervisor?.kind === 'pm2') {
      out.push(`${p.yellow('⚠')} ${e.port} is managed by PM2, which restarts it; "pm2 stop <app>" stops it for good.`);
    } else if (e.supervisor && !tree) {
      out.push(`${p.yellow('⚠')} ${e.port} was started by ${e.supervisor.kind} (PID ${e.supervisor.pid}), which may restart it; add --tree to stop both.`);
    }
    if (e.name === 'ControlCenter' && (e.port === 5000 || e.port === 7000)) {
      out.push(`${p.cyan('ℹ')} macOS AirPlay Receiver holds ${e.port}: turn it off in System Settings → General → AirDrop & Handoff.`);
    }
  }
  return out;
}

const killable = (e: PortEntry, force: boolean): boolean =>
  e.docker !== null || (e.pid !== null && (!e.system || (force && !e.systemReason?.startsWith('this freeport'))));

function resultLine(r: KillResult, p: Palette): string {
  const who = r.container ? `container ${r.container}` : `${r.name ?? 'process'}${r.pid === null ? '' : ` (PID ${r.pid})`}`;
  const timing = p.dim(`${r.signal ? `${r.signal} · ` : ''}${r.durationMs} ms`);
  if (r.action === 'already-free') return `${p.green('✔')} ${r.port} is already free`;
  if (r.ok) return `${p.green('✔')} ${r.port} freed  ${who}  ${timing}`;
  if (r.action === 'refused') return `${p.yellow('↷')} ${r.port} skipped  ${who}: ${r.message}`;
  return `${p.red('✖')} ${r.port} not freed  ${who}: ${r.message ?? r.action}`;
}

interface Options {
  list: boolean;
  devOnly: boolean;
  json: boolean;
  yes: boolean;
  force: boolean;
  tree: boolean;
  color: boolean | undefined;
  ports: string[];
}

async function listMode(opts: Options): Promise<number> {
  const entries = await listPorts({ devOnly: opts.devOnly });
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(entries, null, 2)}\n`);
    return 0;
  }
  const p = palette(process.stdout, opts.color);
  if (entries.length === 0) {
    process.stdout.write(`${opts.devOnly ? 'No dev ports (TCP 3000–9999) in use.' : 'No listening ports found.'}\n`);
    return 0;
  }
  const lines = renderPortTable(entries, p, tableWidth());
  const dev = entries.filter(isDevPort).length;
  const hidden = entries.filter((e) => e.pid === null && !e.docker).length;
  lines.push('', p.dim(`${entries.length} port${entries.length === 1 ? '' : 's'}${opts.devOnly ? '' : ` · ${dev} dev`}. Free one with: npx freeport-cli <port>`));
  if (hidden) lines.push(p.dim(`${hidden} belong to other users' processes; run with sudo to see them.`));
  process.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

async function killMode(opts: Options): Promise<number> {
  const { ports, explicit, ranges } = parsePortArgs(opts.ports);
  const killOptions: KillOptions = { force: opts.force, tree: opts.tree };
  const p = palette(process.stderr, opts.color);
  const entries = (await listPorts({ ports })).filter((e) => !opts.devOnly || isDevPort(e));
  const found = new Set(entries.map((e) => e.port));
  const free: KillResult[] = [...explicit].filter((port) => !found.has(port)).map((port) => ({ port, pid: null, name: null, ok: true, action: 'already-free' as const, durationMs: 0 }));

  if (entries.length === 0) {
    // Ports published by Docker without a visible proxy process are handled by killPort.
    const { killPort } = await import('./killer.js');
    const results = opts.yes || opts.json ? await killPort([...explicit], { ...killOptions, dockerStop: true }) : free;
    if (opts.json) process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
    else {
      for (const r of results) process.stderr.write(`${resultLine(r, p)}\n`);
      for (const [a, b] of ranges) process.stderr.write(`${p.green('✔')} nothing is listening on ${a}–${b}\n`);
    }
    return results.every((r) => r.ok) ? 0 : 1;
  }

  const out = palette(process.stdout, opts.color);
  if (!opts.json) {
    process.stdout.write(`${renderPortTable(entries, out, tableWidth()).join('\n')}\n`);
    const notes = warnings(entries, p, opts.force, opts.tree);
    if (notes.length) process.stderr.write(`\n${notes.join('\n')}\n`);
  }
  const targets = entries.filter((e) => killable(e, opts.force));
  const refused = entries.filter((e) => !killable(e, opts.force));
  if (targets.length === 0) {
    const results = await freeEntries(refused, killOptions);
    if (opts.json) process.stdout.write(`${JSON.stringify([...free, ...results], null, 2)}\n`);
    else process.stderr.write(`\n${[...free, ...results].map((r) => resultLine(r, p)).join('\n')}\n`);
    return 1;
  }
  if (!opts.yes) {
    if (opts.json || !process.stdin.isTTY) {
      throw new UsageError('refusing to stop processes without confirmation; add --yes');
    }
    const n = new Set(targets.map((e) => e.docker?.id ?? e.pid)).size;
    const ok = await ask(`\nStop ${n === 1 ? 'it' : `these ${n}`}? ${p.dim('[y/N]')} `);
    if (!ok) {
      process.stderr.write('Cancelled.\n');
      return 1;
    }
  }
  const results = [...free, ...(await freeEntries([...targets, ...refused], killOptions))];
  if (opts.json) process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
  else process.stderr.write(`\n${results.map((r) => resultLine(r, p)).join('\n')}\n`);
  return results.every((r) => r.ok) ? 0 : 1;
}

async function main(argv: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      list: { type: 'boolean', short: 'l' },
      'dev-only': { type: 'boolean', short: 'd' },
      json: { type: 'boolean' },
      yes: { type: 'boolean', short: 'y' },
      force: { type: 'boolean', short: 'f' },
      tree: { type: 'boolean', short: 't' },
      color: { type: 'boolean' },
      'no-color': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
  });
  if (values.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (values.version) {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  const opts: Options = {
    list: values.list === true,
    devOnly: values['dev-only'] === true,
    json: values.json === true,
    yes: values.yes === true,
    force: values.force === true,
    tree: values.tree === true,
    color: values['no-color'] ? false : values.color ? true : undefined,
    ports: positionals,
  };
  if (opts.ports.length > 0) {
    if (opts.list) throw new UsageError('--list prints every port; leave out the port numbers, or drop --list to stop them');
    return killMode(opts);
  }
  if (opts.list || opts.json || !process.stdin.isTTY || !process.stdout.isTTY) return listMode(opts);

  const results = await runTui({ devOnly: opts.devOnly, kill: { force: opts.force, tree: opts.tree }, color: opts.color });
  if (results.length) {
    const p = palette(process.stdout, opts.color);
    process.stdout.write(`${results.map((r) => resultLine(r, p)).join('\n')}\n`);
  }
  return results.every((r) => r.ok) ? 0 : 1;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    if (error instanceof UsageError || (error as { code?: string }).code?.startsWith('ERR_PARSE_ARGS')) {
      process.stderr.write(`freeport: ${(error as Error).message}\nRun "freeport-cli --help" for usage.\n`);
      process.exitCode = 2;
    } else {
      process.stderr.write(`freeport: unexpected error\n${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
      process.exitCode = 1;
    }
  },
);
