import { readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirFromCommand, findGit, findProject, portTag, resolveCwds } from './context.js';
import { CONTAINER_PROXY, containerFor, listContainers } from './docker.js';
import { run } from './exec.js';
import {
  parseLsof,
  parseNetstat,
  parseProcNet,
  parseProcStat,
  parseProcStatus,
  parsePs,
  parseSs,
  processNameFromCommand,
  parseWindowsProcesses,
  type PublishedContainer,
} from './parsers.js';
import type { GitInfo, ListOptions, PortEntry, ProcessInfo, ProjectInfo, Protocol, Socket, Supervisor, SupervisorKind } from './types.js';

const readText = (path: string): string | null => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
};

/** Linux last resort: /proc/net tables, with socket inodes mapped to PIDs through /proc/<pid>/fd. */
function procNetSockets(): Socket[] {
  const tables: Array<[string, Protocol, 4 | 6]> = [
    ['/proc/net/tcp', 'tcp', 4],
    ['/proc/net/tcp6', 'tcp', 6],
    ['/proc/net/udp', 'udp', 4],
    ['/proc/net/udp6', 'udp', 6],
  ];
  const raw = tables.flatMap(([path, protocol, family]) =>
    parseProcNet(readText(path) ?? '', protocol, family).map((s) => ({ ...s, protocol, family })),
  );
  const wanted = new Set(raw.map((s) => s.inode));
  const owner = new Map<number, { pid: number; name: string }>();
  let pids: string[] = [];
  try {
    pids = readdirSync('/proc').filter((d) => /^\d+$/.test(d));
  } catch {
    pids = [];
  }
  for (const pid of pids) {
    let fds: string[];
    try {
      fds = readdirSync(`/proc/${pid}/fd`);
    } catch {
      continue;
    }
    for (const fd of fds) {
      let link: string;
      try {
        link = readlinkSync(`/proc/${pid}/fd/${fd}`);
      } catch {
        continue;
      }
      const m = /^socket:\[(\d+)\]$/.exec(link);
      if (m && wanted.has(Number(m[1])) && !owner.has(Number(m[1]))) {
        owner.set(Number(m[1]), { pid: Number(pid), name: (readText(`/proc/${pid}/comm`) ?? '').trim() });
      }
    }
  }
  return raw.map((s) => {
    const o = owner.get(s.inode);
    return { protocol: s.protocol, address: s.address, family: s.family, port: s.port, pid: o?.pid ?? null, ...(o ? { processName: o.name } : {}) };
  });
}

async function lsofSockets(): Promise<Socket[] | null> {
  // Two calls: a TCP state filter (-sTCP:LISTEN) also drops UDP sockets from the same call.
  const fields = ['-F', 'pcfuLtPnT'];
  const [tcp, udp] = await Promise.all([run('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', ...fields]), run('lsof', ['-nP', '-iUDP', ...fields])]);
  if (tcp.missing) return null;
  // lsof exits 1 when nothing matches.
  if (!tcp.ok && tcp.stdout.trim() === '' && tcp.code !== 1) return null;
  return [...parseLsof(tcp.stdout), ...parseLsof(udp.stdout)];
}

export type SocketSource = 'ss' | 'lsof' | 'proc' | 'netstat';

/**
 * Every listening TCP socket and bound UDP socket. Linux: `ss`, then `lsof`, then /proc/net.
 * macOS and BSD: `lsof`. Windows: `netstat -ano`. `source` forces one method.
 */
export async function listSockets(platform: NodeJS.Platform = process.platform, source?: SocketSource): Promise<Socket[]> {
  if (source === 'proc') return procNetSockets();
  if (source === 'lsof') return (await lsofSockets()) ?? [];
  if (platform === 'win32' || source === 'netstat') {
    const r = await run('netstat', ['-ano']);
    return parseNetstat(r.stdout);
  }
  if (platform === 'linux' || platform === 'android') {
    const r = await run('ss', ['-tulpnH']);
    if (r.ok) return parseSs(r.stdout);
    return (await lsofSockets()) ?? procNetSockets();
  }
  return (await lsofSockets()) ?? [];
}

/** Process lookups for one scan. Linux reads /proc lazily; macOS and Windows load every process once. */
export interface ProcessTable {
  get(pid: number): ProcessInfo | undefined;
}

let passwd: Map<number, string> | undefined;
function userName(uid: number | null): string | null {
  if (uid === null) return null;
  if (!passwd) {
    passwd = new Map();
    for (const line of (readText('/etc/passwd') ?? '').split('\n')) {
      const [name, , id] = line.split(':');
      if (name && id && /^\d+$/.test(id)) passwd.set(Number(id), name);
    }
  }
  return passwd.get(uid) ?? String(uid);
}

function linuxTable(): ProcessTable {
  const btime = Number(/^btime\s+(\d+)/m.exec(readText('/proc/stat') ?? '')?.[1] ?? 0);
  // USER_HZ is 100 on every mainstream Linux kernel build.
  const HZ = 100;
  const cache = new Map<number, ProcessInfo | null>();
  return {
    get(pid) {
      if (cache.has(pid)) return cache.get(pid) ?? undefined;
      const stat = parseProcStat(readText(`/proc/${pid}/stat`) ?? '');
      if (!stat) {
        cache.set(pid, null);
        return undefined;
      }
      const status = parseProcStatus(readText(`/proc/${pid}/status`) ?? '');
      const argv = (readText(`/proc/${pid}/cmdline`) ?? '').replace(/\0+$/, '').split('\0').filter(Boolean);
      const info: ProcessInfo = {
        pid,
        ppid: stat.ppid,
        pgid: stat.pgrp,
        uid: status.uid,
        user: userName(status.uid),
        // argv[0] over comm: Node renames its main thread "MainThread", and a process.title such
        // as "next-server (v15)" only shows in argv.
        name: processNameFromCommand(argv[0] ?? '') || status.name || String(pid),
        command: argv.join(' ') || `[${status.name}]`,
        startedAt: btime ? new Date((btime + stat.starttime / HZ) * 1000) : null,
        rssBytes: status.rssKb === null ? null : status.rssKb * 1024,
      };
      cache.set(pid, info);
      return info;
    },
  };
}

async function darwinTable(): Promise<ProcessTable> {
  const [stats, commands] = await Promise.all([
    run('ps', ['-A', '-o', 'pid=,ppid=,pgid=,uid=,rss=,etime=,user=']),
    run('ps', ['-A', '-ww', '-o', 'pid=,command=']),
  ]);
  const map = parsePs(stats.stdout, commands.stdout);
  return { get: (pid) => map.get(pid) };
}

async function windowsTable(): Promise<ProcessTable> {
  const script =
    "$ErrorActionPreference='SilentlyContinue'; Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine,SessionId,WorkingSetSize,@{n='Created';e={if($_.CreationDate){$_.CreationDate.ToString('o')}}} | ConvertTo-Json -Compress";
  const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], 20000);
  const map = parseWindowsProcesses(r.stdout);
  return { get: (pid) => map.get(pid) };
}

export async function processTable(platform: NodeJS.Platform = process.platform): Promise<ProcessTable> {
  if (platform === 'linux' || platform === 'android') return linuxTable();
  if (platform === 'win32') return windowsTable();
  return darwinTable();
}

const SUPERVISORS: Array<[RegExp, SupervisorKind]> = [
  [/\bnodemon\b/, 'nodemon'],
  [/\bPM2\b|[\\/]pm2[\\/]|\bpm2\b/, 'pm2'],
  [/\bnode\b.*\s--watch\b/, 'node --watch'],
  [/\btsx\b.*\bwatch\b/, 'tsx'],
  [/\bconcurrently\b/, 'concurrently'],
  [/\bturbo\b/, 'turbo'],
  [/\bcargo[- ]watch\b/, 'cargo-watch'],
  [/(?:^|[\\/])air(?:\s|$)/, 'air'],
  [/\bpnpm\b/, 'pnpm'],
  [/\byarn\b/, 'yarn'],
  [/\bbun\b\s+(?:run|--watch|--hot)/, 'bun'],
  [/\bnpm(?:-cli\.js)?\b|\bnpx\b/, 'npm'],
];
const STOP_AT = /^(?:bash|zsh|fish|sh|dash|ksh|tcsh|login|sshd|tmux.*|screen|systemd|launchd|init|code|Code|cmd|powershell|pwsh|explorer|WindowsTerminal|conhost|gnome-terminal.*|konsole|kitty|alacritty|wezterm.*|iTerm2|Terminal)$/;

/** The nearest watcher or process manager above `pid` (up to 5 levels). */
export function findSupervisor(pid: number, table: ProcessTable): Supervisor | null {
  let current = table.get(pid);
  for (let depth = 0; depth < 5 && current?.ppid; depth++) {
    const parent = table.get(current.ppid);
    if (!parent || parent.pid <= 1 || STOP_AT.test(parent.name)) return null;
    for (const [re, kind] of SUPERVISORS) {
      if (re.test(parent.command) || re.test(parent.name)) return { pid: parent.pid, name: parent.name, kind };
    }
    current = parent;
  }
  return null;
}

const SYSTEM_NAMES = new Set([
  'sshd', 'systemd', 'systemd-resolved', 'systemd-networkd', 'init', 'launchd', 'Xorg', 'Xwayland', 'gnome-shell',
  'kwin_wayland', 'kwin_x11', 'plasmashell', 'gdm', 'gdm3', 'sddm', 'lightdm', 'cupsd', 'avahi-daemon',
  'mDNSResponder', 'rapportd', 'ControlCenter', 'sharingd', 'remoted', 'dockerd', 'containerd', 'docker-proxy',
  'smbd', 'nmbd', 'rpcbind', 'dnsmasq', 'chronyd', 'ntpd', 'NetworkManager', 'cups-browsed',
  'svchost', 'System', 'Idle', 'lsass', 'services', 'wininit', 'spoolsv', 'smss', 'csrss', 'winlogon',
]);

/** Why a process is protected from killing, or null. */
export function systemReason(
  info: { pid: number | null; name: string | null; uid: number | null; user: string | null; sessionId?: number | null },
  self: { uid: number | null; protectedPids: ReadonlySet<number> },
): string | null {
  if (info.pid === null) return 'owned by another user';
  if (self.protectedPids.has(info.pid)) return 'this freeport process or its terminal';
  if (info.pid < 100) return `PID ${info.pid} is a core system process`;
  if (info.name && SYSTEM_NAMES.has(info.name)) return `system service (${info.name})`;
  if (info.uid === 0 && self.uid !== 0) return 'runs as root';
  if (info.uid !== null && self.uid !== null && info.uid !== self.uid) return `owned by ${info.user ?? info.uid}`;
  if (info.sessionId === 0) return 'Windows service';
  return null;
}

/** Our own PID and our ancestors: never kill the terminal running freeport. */
export function selfPids(table: ProcessTable): Set<number> {
  const out = new Set<number>([process.pid]);
  let pid: number | null | undefined = process.ppid;
  for (let depth = 0; pid && depth < 10; depth++) {
    out.add(pid);
    pid = table.get(pid)?.ppid;
  }
  return out;
}

const currentUid = (): number | null => {
  try {
    const uid = userInfo().uid;
    return uid >= 0 ? uid : null;
  } catch {
    return null;
  }
};

export const isDevPort = (e: Pick<PortEntry, 'port' | 'protocol' | 'system' | 'docker'>): boolean =>
  e.protocol === 'tcp' && e.port >= 3000 && e.port <= 9999 && (!e.system || e.docker !== null);

/**
 * List listening ports with their processes and project context: working directory, project
 * name, Git branch, port label, Docker container, and any watcher that may restart the process.
 */
export async function listPorts(options: ListOptions = {}): Promise<PortEntry[]> {
  const platform = process.platform;
  // Ask Docker right away, in parallel with the socket scan; the answer is only used when a port
  // turns out to be held by a container proxy or by another user's process.
  const dockerLookup = options.docker !== false ? listContainers() : null;
  const [sockets, table] = await Promise.all([listSockets(platform), processTable(platform)]);
  const wanted = options.ports ? new Set(options.ports) : null;

  const groups = new Map<string, { socket: Socket; addresses: Set<string> }>();
  for (const s of sockets) {
    if (wanted && !wanted.has(s.port)) continue;
    if (options.protocol && s.protocol !== options.protocol) continue;
    const key = `${s.protocol}:${s.port}:${s.pid ?? '-'}`;
    const g = groups.get(key);
    if (g) g.addresses.add(s.address);
    else groups.set(key, { socket: s, addresses: new Set([s.address]) });
  }

  const pids = [...new Set([...groups.values()].map((g) => g.socket.pid).filter((p): p is number => p !== null))];
  const withContext = options.context !== false;
  const needsDocker =
    dockerLookup !== null &&
    [...groups.values()].some(({ socket: s }) => s.pid === null || CONTAINER_PROXY.test(table.get(s.pid)?.name ?? s.processName ?? ''));
  const [cwds, containers] = await Promise.all([
    withContext ? resolveCwds(pids, platform) : Promise.resolve(new Map<number, string>()),
    needsDocker ? dockerLookup : Promise.resolve([] as PublishedContainer[]),
  ]);

  const self = { uid: currentUid(), protectedPids: selfPids(table) };
  const projects = new Map<string, ProjectInfo | null>();
  const gits = new Map<string, GitInfo | null>();
  const home = homedir();
  const now = Date.now();

  const entries: PortEntry[] = [];
  for (const { socket: s, addresses } of groups.values()) {
    const info = s.pid === null ? undefined : table.get(s.pid);
    const name = info?.name ?? s.processName ?? null;
    const cwd = s.pid === null ? null : (cwds.get(s.pid) ?? null);
    let contextDir = cwd;
    if (withContext && !contextDir && info?.command) contextDir = dirFromCommand(info.command);
    if (cwd === '/' || contextDir === '/') contextDir = null;
    const project = withContext && contextDir && contextDir !== home ? findProject(contextDir, projects) : null;
    const git = withContext && contextDir ? findGit(contextDir, gits) : null;
    const isProxy = s.pid === null || CONTAINER_PROXY.test(name ?? '');
    const docker = isProxy ? containerFor(containers, s.port, s.protocol) : null;
    const reason = systemReason(
      { pid: s.pid, name, uid: info?.uid ?? null, user: info?.user ?? null, sessionId: info?.sessionId ?? null },
      self,
    );
    entries.push({
      port: s.port,
      protocol: s.protocol,
      addresses: [...addresses].sort(),
      pid: s.pid,
      ppid: info?.ppid ?? null,
      pgid: info?.pgid ?? null,
      name,
      command: info?.command ?? name,
      user: info?.user ?? null,
      uid: info?.uid ?? null,
      startedAt: info?.startedAt ? info.startedAt.toISOString() : null,
      uptimeSeconds: info?.startedAt ? Math.max(0, Math.round((now - info.startedAt.getTime()) / 1000)) : null,
      memoryMB: info?.rssBytes == null ? null : Math.round((info.rssBytes / 1024 / 1024) * 10) / 10,
      cwd,
      project,
      git,
      gitBranch: git?.branch ?? null,
      tag: portTag(s.port),
      system: reason !== null,
      systemReason: reason,
      docker,
      supervisor: s.pid === null ? null : findSupervisor(s.pid, table),
    });
  }

  const result = options.devOnly ? entries.filter(isDevPort) : entries;
  return result.sort((a, b) => a.port - b.port || a.protocol.localeCompare(b.protocol) || (a.pid ?? 0) - (b.pid ?? 0));
}
