import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { containerFor, listContainers, stopContainer } from './docker.js';
import { run } from './exec.js';
import { listPorts, listSockets, processTable, selfPids } from './scanner.js';
import type { KillOptions, KillResult, PortEntry } from './types.js';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * True while the process exists and is not a zombie. A process that has exited stays a zombie
 * until its parent collects it, and `kill(pid, 0)` still succeeds for it, so its state is read:
 * from /proc on Linux, from `ps` on macOS and BSD.
 */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
  if (process.platform === 'linux' || process.platform === 'android') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const state = stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3);
      if (state === 'Z' || state === 'X') return false;
    } catch {
      return false;
    }
  } else if (process.platform !== 'win32') {
    const r = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
    const state = r.stdout?.trim() ?? '';
    if (!r.error && (state === '' || state.startsWith('Z'))) return false;
  }
  return true;
}

/** PIDs still listening on a port (null: another user's process), from a fresh socket scan. */
export async function listenersOn(port: number): Promise<Array<number | null>> {
  const sockets = await listSockets();
  return [...new Set(sockets.filter((s) => s.port === port).map((s) => s.pid))];
}

/** Poll every `intervalMs` until `done()` or `timeoutMs` passes. */
async function waitUntil(done: () => Promise<boolean> | boolean, timeoutMs: number, intervalMs: number): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    if (await done()) return true;
    if (Date.now() >= end) return false;
    await sleep(intervalMs);
  }
}

const SHELLS = /^(?:bash|zsh|fish|sh|dash|ksh|tcsh|login|tmux.*|screen|sshd|systemd|launchd|init|code|Code)$/;

/**
 * Target for `--tree`: the negative process group id, so watcher parents (npm, nodemon) in the
 * same group stop too. Null when the group is unsafe to signal: ours, a shell's, or a system one.
 */
async function groupTarget(entry: PortEntry): Promise<number | null> {
  const pgid = entry.pgid;
  if (!pgid || pgid <= 1 || process.platform === 'win32') return null;
  const table = await processTable();
  const own = table.get(process.pid)?.pgid;
  if (own !== undefined && own === pgid) return null;
  if (selfPids(table).has(pgid)) return null;
  const leader = table.get(pgid);
  if (leader && SHELLS.test(leader.name)) return null;
  return -pgid;
}

function errorMessage(error: unknown, entry: PortEntry): string {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'EPERM') return `permission denied (${entry.user ? `owned by ${entry.user}` : 'another user'}); try again with sudo`;
  return (error as Error).message;
}

async function signalWindows(pid: number, tree: boolean, force: boolean): Promise<string | null> {
  const args = ['/PID', String(pid)];
  if (tree) args.push('/T');
  if (force) args.push('/F');
  const r = await run('taskkill', args, 15000);
  if (r.ok) return null;
  const text = (r.stderr || r.stdout).trim();
  return /access is denied/i.test(text) ? 'access denied; run the terminal as Administrator' : text.split(/\r?\n/)[0] || 'taskkill failed';
}

/**
 * Free one port entry: stop its Docker container, or SIGTERM the process (its group with
 * `tree`), poll every 100 ms for up to 2 s until the port is released, then SIGKILL.
 * System processes are refused unless `force` or `allowSystem`.
 */
export async function freeEntry(entry: PortEntry, options: KillOptions = {}): Promise<KillResult> {
  const started = Date.now();
  const timeoutMs = options.timeoutMs ?? 2000;
  const intervalMs = options.intervalMs ?? 100;
  const base = { port: entry.port, pid: entry.pid, name: entry.name };
  const done = (result: Omit<KillResult, 'port' | 'pid' | 'name' | 'durationMs'>): KillResult => ({
    ...base,
    ...result,
    durationMs: Date.now() - started,
  });

  if (entry.docker && options.dockerStop !== false) {
    const stopped = await stopContainer(entry.docker);
    if (!stopped.ok) return done({ ok: false, action: 'failed', container: entry.docker.name, message: stopped.message ?? 'container stop failed' });
    const freed = await waitUntil(async () => !(await listenersOn(entry.port)).length, 5000, intervalMs);
    return done({
      ok: freed,
      action: 'container-stopped',
      container: entry.docker.name,
      ...(freed ? {} : { message: 'container stopped, but the port is still in use' }),
    });
  }

  if (entry.pid === null) {
    return done({ ok: false, action: 'refused', message: 'owned by another user; run freeport with sudo to see and stop it' });
  }
  const pid = entry.pid;
  if (entry.systemReason?.startsWith('this freeport')) return done({ ok: false, action: 'refused', message: entry.systemReason });
  if (entry.system && !options.force && !options.allowSystem) {
    return done({ ok: false, action: 'refused', message: `${entry.systemReason}; use --force to kill it anyway` });
  }

  const released = async (): Promise<boolean> => !processAlive(pid) && !(await listenersOn(entry.port)).includes(pid);
  const gone = async (): Promise<boolean> => !processAlive(pid);

  if (process.platform === 'win32') {
    // taskkill without /F asks the process to close; console programs refuse, so fall back to /F.
    const tree = options.tree === true;
    let signal: 'SIGTERM' | 'SIGKILL' = options.force ? 'SIGKILL' : 'SIGTERM';
    let error = await signalWindows(pid, tree, signal === 'SIGKILL');
    if (error && processAlive(pid) && signal === 'SIGTERM') {
      signal = 'SIGKILL';
      error = await signalWindows(pid, tree, true);
    }
    if (error && processAlive(pid)) return done({ ok: false, action: 'failed', signal, message: error });
    if (!(await waitUntil(gone, timeoutMs, intervalMs)) && signal === 'SIGTERM') {
      signal = 'SIGKILL';
      await signalWindows(pid, tree, true);
      await waitUntil(gone, 1000, intervalMs);
    }
    return finish(entry, signal, done);
  }

  const group = options.tree ? await groupTarget(entry) : null;
  const target = group ?? pid;
  let signal: 'SIGTERM' | 'SIGKILL' = options.force ? 'SIGKILL' : 'SIGTERM';
  try {
    process.kill(target, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return done({ ok: false, action: 'failed', signal, message: errorMessage(error, entry) });
  }
  if (!(await waitUntil(released, timeoutMs, intervalMs)) && processAlive(pid) && signal === 'SIGTERM') {
    signal = 'SIGKILL';
    try {
      process.kill(target, 'SIGKILL');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return done({ ok: false, action: 'failed', signal, message: errorMessage(error, entry) });
    }
    await waitUntil(released, 1000, intervalMs);
  }
  return finish(entry, signal, done);
}

async function finish(
  entry: PortEntry,
  signal: 'SIGTERM' | 'SIGKILL',
  done: (r: Omit<KillResult, 'port' | 'pid' | 'name' | 'durationMs'>) => KillResult,
): Promise<KillResult> {
  const action = signal === 'SIGKILL' ? 'killed' : 'terminated';
  if (entry.pid !== null && processAlive(entry.pid)) {
    return done({ ok: false, action: 'failed', signal, message: 'the process is still running' });
  }
  const holders = (await listenersOn(entry.port)).filter((p) => p !== entry.pid);
  if (holders.length > 0) {
    const who = holders.map((p) => (p === null ? 'another user' : `PID ${p}`)).join(', ');
    return done({ ok: false, action, signal, message: `process stopped, but port ${entry.port} is still in use by ${who}` });
  }
  return done({ ok: true, action, signal });
}

/**
 * Free entries one process at a time. A process holding several of the ports is only
 * signalled once.
 */
export async function freeEntries(entries: readonly PortEntry[], options: KillOptions = {}): Promise<KillResult[]> {
  const results: KillResult[] = [];
  const handled = new Map<string, KillResult>();
  for (const entry of entries) {
    const key = entry.docker ? `docker:${entry.docker.id}` : entry.pid === null ? `port:${entry.port}` : `pid:${entry.pid}`;
    const previous = handled.get(key);
    if (previous) {
      const stillUsed = (await listenersOn(entry.port)).length > 0;
      results.push({ ...previous, port: entry.port, ok: previous.ok && !stillUsed });
      continue;
    }
    const result = await freeEntry(entry, options);
    handled.set(key, result);
    results.push(result);
  }
  return results;
}

/**
 * Free one or more ports: find what listens on them and stop it (see {@link freeEntry}).
 * A port with nothing on it reports `already-free`.
 */
export async function killPort(port: number | readonly number[], options: KillOptions = {}): Promise<KillResult[]> {
  const ports = typeof port === 'number' ? [port] : [...port];
  for (const p of ports) {
    if (!Number.isInteger(p) || p < 1 || p > 65535) throw new RangeError(`Invalid port: ${p}`);
  }
  const entries = await listPorts({ ports });
  const results: KillResult[] = [];
  let containers: Awaited<ReturnType<typeof listContainers>> | undefined;
  for (const p of ports) {
    const forPort = entries.filter((e) => e.port === p);
    if (forPort.length > 0) {
      results.push(...(await freeEntries(forPort, options)));
      continue;
    }
    // Docker without its userland proxy publishes through iptables: no socket to see.
    containers ??= options.dockerStop === false ? [] : await listContainers();
    const container = containerFor(containers, p, 'tcp');
    if (container) {
      const started = Date.now();
      const stopped = await stopContainer(container);
      results.push({
        port: p,
        pid: null,
        name: null,
        ok: stopped.ok,
        action: stopped.ok ? 'container-stopped' : 'failed',
        container: container.name,
        durationMs: Date.now() - started,
        ...(stopped.message ? { message: stopped.message } : {}),
      });
      continue;
    }
    results.push({ port: p, pid: null, name: null, ok: true, action: 'already-free', durationMs: 0 });
  }
  return results;
}
