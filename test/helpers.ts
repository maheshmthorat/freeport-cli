import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after } from 'node:test';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const CLI = join(ROOT, 'dist', 'cli.js');
export const posix = process.platform !== 'win32';
/** How a cleanly exiting server is reported: Windows console programs need taskkill /F. */
export const STOPPED = process.platform === 'win32' ? ['terminated', 'killed'] : ['terminated'];
export const hasCommand = (cmd: string): boolean => !spawnSync(cmd, ['-v'], { stdio: 'ignore' }).error;

const dirs: string[] = [];
const pids: number[] = [];
/** Stop a process if it is still running. */
export function stop(pid: number | undefined): void {
  if (!pid) return;
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // already gone
  }
}
after(() => {
  for (const pid of pids) stop(pid);
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** A temporary folder with the given files. */
export function fixture(files: Record<string, string> = {}): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'freeport-test-')));
  dirs.push(dir);
  for (const [path, content] of Object.entries(files)) {
    const abs = join(dir, path);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return dir;
}

const SERVER = `
const net = require('net');
if (process.env.IGNORE_TERM) process.on('SIGTERM', () => {});
const s = net.createServer().listen(0, '127.0.0.1', () => console.log('PORT ' + s.address().port));
setInterval(() => {}, 1000);
`;

const WATCHER = `
const { spawn } = require('child_process');
if (process.env.IGNORE_TERM) process.on('SIGTERM', () => {});
const child = spawn(process.execPath, ['-e', ${JSON.stringify(SERVER)}], { stdio: ['ignore', 'pipe', 'ignore'] });
child.stdout.on('data', (d) => process.stdout.write(d.toString().replace('PORT', 'PORT ' + child.pid)));
setInterval(() => {}, 1000);
`;

export interface Server {
  child: ChildProcess;
  pid: number;
  port: number;
}

function waitForPort(child: ChildProcess): Promise<{ port: number; childPid?: number }> {
  return new Promise((resolveP, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error('server did not start')), 10000);
    child.stdout!.on('data', (d: Buffer) => {
      buf += d.toString();
      const m = /PORT (?:(\d+) )?(\d+)/.exec(buf);
      if (m) {
        clearTimeout(timer);
        resolveP({ port: Number(m[2]), ...(m[1] ? { childPid: Number(m[1]) } : {}) });
      }
    });
    child.on('exit', () => reject(new Error('server exited early')));
  });
}

/** A Node TCP server on a random port, running in `cwd`. */
export async function startServer(cwd: string, options: { ignoreTerm?: boolean } = {}): Promise<Server> {
  // stderr is ignored: an inherited pipe kept open by a stray process would stall the runner.
  const child = spawn(process.execPath, ['-e', SERVER], {
    cwd,
    stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, ...(options.ignoreTerm ? { IGNORE_TERM: '1' } : {}) },
  });
  pids.push(child.pid!);
  const { port } = await waitForPort(child);
  return { child, pid: child.pid!, port };
}

/**
 * A watcher process (like nodemon) that starts the server as its child. `detached` gives it its
 * own process group, as a terminal job would have.
 */
export async function startWatcher(cwd: string, options: { detached?: boolean; ignoreTerm?: boolean } = {}): Promise<{ watcher: ChildProcess; pid: number; childPid: number; port: number }> {
  const watcher = spawn(process.execPath, ['-e', WATCHER], {
    cwd,
    detached: options.detached === true,
    stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, ...(options.ignoreTerm ? { IGNORE_TERM: '1' } : {}) },
  });
  pids.push(watcher.pid!);
  const { port, childPid } = await waitForPort(watcher);
  pids.push(childPid!);
  return { watcher, pid: watcher.pid!, childPid: childPid!, port };
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Run the built CLI (not a TTY: no interactive mode, no prompts). */
export function cli(args: string[], options: { cwd?: string } = {}): RunResult {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    cwd: options.cwd ?? ROOT,
    env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: undefined } as NodeJS.ProcessEnv,
    encoding: 'utf8',
    timeout: 60000,
  });
  return { code: r.status ?? -1, stdout: r.stdout, stderr: r.stderr };
}

/** True while `pid` exists (zombies count as gone on Linux). */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform === 'linux') {
    const r = spawnSync('cat', [`/proc/${pid}/stat`], { encoding: 'utf8' });
    const state = r.stdout.slice(r.stdout.lastIndexOf(')') + 2, r.stdout.lastIndexOf(')') + 3);
    if (!r.stdout || state === 'Z') return false;
  }
  return true;
}

export async function waitFor(cond: () => boolean, timeoutMs = 5000): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return cond();
}
