import { existsSync, readFileSync, readlinkSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { run } from './exec.js';
import { parseLsofCwd } from './parsers.js';
import type { GitInfo, ProjectInfo, ProjectType } from './types.js';

const readText = (path: string): string | null => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
};

/** Value of `name = "…"` inside a TOML section. */
function tomlName(text: string, sections: readonly string[]): string | null {
  let section = '';
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const header = /^\[([^\]]+)\]$/.exec(line);
    if (header) {
      section = header[1]!.trim();
      continue;
    }
    if (!sections.includes(section)) continue;
    const m = /^name\s*=\s*["']([^"']+)["']/.exec(line);
    if (m) return m[1]!;
  }
  return null;
}

/** Project manifest in one folder, or null. */
export function readProject(dir: string): ProjectInfo | null {
  const base = dir.split(/[\\/]/).filter(Boolean).pop() ?? dir;
  const pkg = readText(join(dir, 'package.json'));
  if (pkg !== null) {
    let name: unknown;
    try {
      name = (JSON.parse(pkg) as { name?: unknown }).name;
    } catch {
      name = undefined;
    }
    return { name: typeof name === 'string' && name ? name : base, root: dir, type: 'node' };
  }
  const checks: Array<[file: string, type: ProjectType, name: (text: string) => string | null]> = [
    ['pyproject.toml', 'python', (t) => tomlName(t, ['project', 'tool.poetry'])],
    ['Cargo.toml', 'rust', (t) => tomlName(t, ['package', 'workspace.package'])],
    ['go.mod', 'go', (t) => /^module\s+(\S+)/m.exec(t)?.[1]?.split('/').pop() ?? null],
    ['deno.json', 'deno', (t) => (/"name"\s*:\s*"([^"]+)"/.exec(t)?.[1] ?? null)],
    ['composer.json', 'php', (t) => (/"name"\s*:\s*"([^"]+)"/.exec(t)?.[1] ?? null)],
  ];
  for (const [file, type, getName] of checks) {
    const text = readText(join(dir, file));
    if (text !== null) return { name: getName(text) ?? base, root: dir, type };
  }
  return null;
}

/** Walk up from `start` to the nearest folder with a project manifest. */
export function findProject(start: string, cache: Map<string, ProjectInfo | null> = new Map()): ProjectInfo | null {
  const visited: string[] = [];
  let dir = resolve(start);
  for (let depth = 0; depth < 40; depth++) {
    const hit = cache.get(dir);
    if (hit !== undefined) {
      for (const v of visited) cache.set(v, hit);
      return hit;
    }
    visited.push(dir);
    const project = readProject(dir);
    if (project) {
      for (const v of visited) cache.set(v, project);
      return project;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  for (const v of visited) cache.set(v, null);
  return null;
}

/**
 * Branch from `.git/HEAD`, read straight from disk. A `.git` file (`gitdir: …`) marks a
 * worktree or submodule; its HEAD lives in the directory it points to.
 */
export function readGitHead(gitPath: string): Omit<GitInfo, 'root'> | null {
  let gitDir = gitPath;
  try {
    if (statSync(gitPath).isFile()) {
      const pointer = /^gitdir:\s*(.+)$/m.exec(readFileSync(gitPath, 'utf8'))?.[1]?.trim();
      if (!pointer) return null;
      gitDir = isAbsolute(pointer) ? pointer : resolve(dirname(gitPath), pointer);
    }
  } catch {
    return null;
  }
  const head = readText(join(gitDir, 'HEAD'))?.trim();
  if (!head) return null;
  const worktree = /[\\/]worktrees[\\/][^\\/]+[\\/]?$/.test(gitDir);
  const ref = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
  if (ref) return { branch: ref[1]!, detached: false, worktree };
  if (/^[0-9a-f]{7,64}$/i.test(head)) return { branch: `detached@${head.slice(0, 7)}`, detached: true, worktree };
  return null;
}

/** Walk up from `start` to the nearest `.git` and read its branch. */
export function findGit(start: string, cache: Map<string, GitInfo | null> = new Map()): GitInfo | null {
  const visited: string[] = [];
  let dir = resolve(start);
  for (let depth = 0; depth < 40; depth++) {
    const hit = cache.get(dir);
    if (hit !== undefined) {
      for (const v of visited) cache.set(v, hit);
      return hit;
    }
    visited.push(dir);
    const gitPath = join(dir, '.git');
    if (existsSync(gitPath)) {
      const head = readGitHead(gitPath);
      const info = head ? { ...head, root: dir } : null;
      for (const v of visited) cache.set(v, info);
      return info;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  for (const v of visited) cache.set(v, null);
  return null;
}

/** Working directories of processes. Linux: /proc; macOS: one lsof call; Windows: none. */
export async function resolveCwds(pids: readonly number[], platform: NodeJS.Platform = process.platform): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  if (pids.length === 0) return out;
  if (platform === 'linux' || platform === 'android') {
    for (const pid of pids) {
      try {
        out.set(pid, readlinkSync(`/proc/${pid}/cwd`));
      } catch {
        // another user's process
      }
    }
    return out;
  }
  if (platform === 'darwin' || platform === 'freebsd' || platform === 'openbsd') {
    const r = await run('lsof', ['-a', '-d', 'cwd', '-p', pids.join(','), '-Fpn']);
    return parseLsofCwd(r.stdout);
  }
  return out;
}

/**
 * When the working directory is unknown (Windows, other users), use the first absolute path in
 * the command line that exists: `node C:\work\app\server.js` → `C:\work\app`.
 */
export function dirFromCommand(command: string): string | null {
  const candidates = command.match(/"[^"]+"|\S+/g) ?? [];
  for (const raw of candidates.slice(1)) {
    const token = raw.replace(/^"|"$/g, '').replace(/^--?[\w-]+=/, '');
    if (!isAbsolute(token)) continue;
    try {
      const s = statSync(token);
      return s.isDirectory() ? token : dirname(token);
    } catch {
      // not a path
    }
  }
  return null;
}

/** `/home/me/projects/app` → `~/projects/app`. */
export function shortenPath(path: string, home: string = homedir()): string {
  if (home && (path === home || path.startsWith(home + sep) || path.startsWith(`${home}/`))) return `~${path.slice(home.length)}`;
  return path;
}

const PORT_TAGS: Record<number, string> = {
  1313: 'Hugo',
  1433: 'SQL Server',
  3000: 'Next.js / React',
  3001: 'Dev server',
  3306: 'MySQL',
  4000: 'Dev server',
  4173: 'Vite preview',
  4200: 'Angular',
  4321: 'Astro',
  4566: 'LocalStack',
  5000: 'Flask / AirPlay',
  5001: 'Dev server',
  5173: 'Vite',
  5174: 'Vite',
  5432: 'PostgreSQL',
  5555: 'Prisma Studio',
  5672: 'RabbitMQ',
  6006: 'Storybook',
  6379: 'Redis',
  7000: 'AirPlay',
  8000: 'Django / HTTP',
  8080: 'HTTP / Proxy',
  8081: 'Metro / HTTP',
  8787: 'Wrangler',
  8888: 'Jupyter',
  9000: 'PHP-FPM / MinIO',
  9200: 'Elasticsearch',
  9229: 'Node inspector',
  11434: 'Ollama',
  15672: 'RabbitMQ UI',
  19006: 'Expo',
  24678: 'Vite HMR',
  27017: 'MongoDB',
};

/** Label for a well-known development port, or null. */
export function portTag(port: number): string | null {
  return PORT_TAGS[port] ?? null;
}
