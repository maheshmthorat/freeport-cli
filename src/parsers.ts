/**
 * Pure parsers for the output of OS tools. Each takes text and returns data, so every format is
 * unit-tested with real samples.
 */
import type { DockerContainer, ProcessInfo, Protocol, Socket } from './types.js';

/** Split `host:port` as printed by ss, lsof and netstat. Null when the port is `*` or missing. */
export function splitHostPort(value: string): { address: string; port: number } | null {
  const v = value.trim();
  let host: string;
  let portText: string;
  if (v.startsWith('[')) {
    const end = v.indexOf(']');
    if (end === -1 || v[end + 1] !== ':') return null;
    host = v.slice(1, end);
    portText = v.slice(end + 2);
  } else {
    const colon = v.lastIndexOf(':');
    if (colon === -1) return null;
    host = v.slice(0, colon);
    portText = v.slice(colon + 1);
  }
  if (!/^\d+$/.test(portText)) return null;
  const port = Number(portText);
  if (port < 1 || port > 65535) return null;
  host = host.replace(/%.*$/, ''); // interface suffix: 127.0.0.53%lo, fe80::1%eth0
  if (host.startsWith('::ffff:') && host.includes('.')) host = host.slice(7); // IPv4-mapped
  return { address: host === '' ? '*' : host, port };
}

const familyOf = (address: string): 4 | 6 => (address.includes(':') || address === '*' ? 6 : 4);

/**
 * `ss -tulpnH` (Linux). Columns: Netid State Recv-Q Send-Q Local Peer [Process]. The Netid
 * column is missing when only one protocol was requested.
 */
export function parseSs(text: string): Socket[] {
  const sockets: Socket[] = [];
  for (const line of text.split('\n')) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 4) continue;
    let protocol: Protocol;
    let rest: string[];
    if (cols[0] === 'tcp' || cols[0] === 'udp') {
      protocol = cols[0];
      rest = cols.slice(1);
    } else if (cols[0] === 'LISTEN') {
      protocol = 'tcp';
      rest = cols;
    } else if (cols[0] === 'UNCONN') {
      protocol = 'udp';
      rest = cols;
    } else continue;
    const state = rest[0];
    if (protocol === 'tcp' ? state !== 'LISTEN' : state !== 'UNCONN') continue;
    const local = splitHostPort(rest[3] ?? '');
    if (!local) continue;
    const users = line.match(/users:\(\((.*)\)\)/);
    const owners = users ? [...users[1]!.matchAll(/"((?:[^"\\]|\\.)*)",pid=(\d+)/g)] : [];
    if (owners.length === 0) {
      sockets.push({ protocol, ...local, family: familyOf(local.address), pid: null });
      continue;
    }
    const seen = new Set<number>();
    for (const [, name, pid] of owners) {
      if (seen.has(Number(pid))) continue;
      seen.add(Number(pid));
      sockets.push({ protocol, ...local, family: familyOf(local.address), pid: Number(pid), processName: name! });
    }
  }
  return sockets;
}

/**
 * `lsof -nP -iTCP -sTCP:LISTEN -F pcfuLtPnT` and `lsof -nP -iUDP -F pcfuLtPnT` (macOS, Linux fallback). Field output: one
 * `p` (pid) record per process, then `f` records per open file with `t` type, `P` protocol,
 * `n` name and `T` TCP info.
 */
export function parseLsof(text: string): Socket[] {
  const sockets: Socket[] = [];
  let pid: number | null = null;
  let command = '';
  let type = '';
  let proto = '';
  let name = '';
  let state = '';
  let inFile = false;
  const flush = (): void => {
    if (!inFile || pid === null || !name) return;
    const protocol = proto.toLowerCase();
    if (protocol !== 'tcp' && protocol !== 'udp') return;
    if (protocol === 'tcp' && state && state !== 'LISTEN') return;
    if (name.includes('->')) return; // connected socket
    const local = splitHostPort(name);
    if (!local) return;
    const family = type === 'IPv6' ? 6 : type === 'IPv4' ? 4 : familyOf(local.address);
    // lsof prints wildcards as "*"; name them like ss and netstat do.
    const address = local.address === '*' && (type === 'IPv4' || type === 'IPv6') ? (family === 4 ? '0.0.0.0' : '::') : local.address;
    sockets.push({ protocol, address, port: local.port, family, pid, processName: command });
  };
  for (const line of text.split('\n')) {
    if (!line) continue;
    const tag = line[0];
    const value = line.slice(1);
    switch (tag) {
      case 'p':
        flush();
        inFile = false;
        pid = Number(value);
        command = '';
        break;
      case 'c':
        command = value;
        break;
      case 'f':
        flush();
        inFile = true;
        type = proto = name = state = '';
        break;
      case 't':
        // Without the f field, a type line starts the next file record.
        if (inFile && name) {
          flush();
          proto = name = state = '';
        }
        inFile = true;
        type = value;
        break;
      case 'P':
        proto = value;
        break;
      case 'n':
        name = value;
        break;
      case 'T':
        if (value.startsWith('ST=')) state = value.slice(3);
        break;
      default:
        break;
    }
  }
  flush();
  return sockets;
}

export interface ProcNetSocket {
  address: string;
  port: number;
  inode: number;
  uid: number;
}

function hexToIPv4(hex: string): string {
  const n = Number.parseInt(hex, 16);
  return [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255].join('.');
}

function hexToIPv6(hex: string): string {
  // Four little-endian 32-bit words.
  const bytes: number[] = [];
  for (let w = 0; w < 4; w++) {
    const word = hex.slice(w * 8, w * 8 + 8);
    for (let b = 3; b >= 0; b--) bytes.push(Number.parseInt(word.slice(b * 2, b * 2 + 2), 16));
  }
  const groups: number[] = [];
  for (let i = 0; i < 16; i += 2) groups.push((bytes[i]! << 8) | bytes[i + 1]!);
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) return bytes.slice(12).join('.'); // IPv4-mapped
  // RFC 5952: compress the longest run of two or more zero groups to "::".
  let best = -1;
  let bestLen = 0;
  for (let i = 0; i < 8; ) {
    if (groups[i] !== 0) {
      i++;
      continue;
    }
    let j = i;
    while (j < 8 && groups[j] === 0) j++;
    if (j - i > bestLen && j - i >= 2) {
      best = i;
      bestLen = j - i;
    }
    i = j;
  }
  const parts = groups.map((g) => g.toString(16));
  if (best === -1) return parts.join(':');
  return `${parts.slice(0, best).join(':')}::${parts.slice(best + bestLen).join(':')}`;
}

/**
 * `/proc/net/{tcp,tcp6,udp,udp6}` (Linux, last fallback). Keeps listening TCP sockets (state
 * 0A) and unconnected UDP sockets (state 07).
 */
export function parseProcNet(text: string, protocol: Protocol, family: 4 | 6): ProcNetSocket[] {
  const out: ProcNetSocket[] = [];
  for (const line of text.split('\n').slice(1)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 10) continue;
    const [addrHex, portHex] = (cols[1] ?? '').split(':');
    const remote = cols[2] ?? '';
    const state = cols[3];
    if (protocol === 'tcp' && state !== '0A') continue;
    if (protocol === 'udp' && (state !== '07' || !/:0000$/.test(remote))) continue;
    if (!addrHex || !portHex) continue;
    const port = Number.parseInt(portHex, 16);
    if (!port) continue;
    out.push({
      address: family === 4 ? hexToIPv4(addrHex) : hexToIPv6(addrHex),
      port,
      uid: Number(cols[7]),
      inode: Number(cols[9]),
    });
  }
  return out;
}

/**
 * `netstat -ano` (Windows). Listening TCP sockets have a foreign address of `0.0.0.0:0` or
 * `[::]:0`, which also works on localized Windows where the state column is translated.
 */
export function parseNetstat(text: string): Socket[] {
  const sockets: Socket[] = [];
  for (const line of text.split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/);
    const proto = cols[0]?.toUpperCase();
    if (proto === 'TCP' && cols.length >= 5) {
      const foreign = cols[2];
      if (foreign !== '0.0.0.0:0' && foreign !== '[::]:0') continue;
      const local = splitHostPort(cols[1]!);
      const pid = Number(cols[cols.length - 1]);
      if (!local || !Number.isInteger(pid)) continue;
      sockets.push({ protocol: 'tcp', ...local, family: familyOf(local.address), pid: pid > 0 ? pid : null });
    } else if (proto === 'UDP' && cols.length >= 4) {
      const local = splitHostPort(cols[1]!);
      const pid = Number(cols[cols.length - 1]);
      if (!local || !Number.isInteger(pid)) continue;
      sockets.push({ protocol: 'udp', ...local, family: familyOf(local.address), pid: pid > 0 ? pid : null });
    }
  }
  return sockets;
}

/** `ps` elapsed time: `[[dd-]hh:]mm:ss` → seconds. */
export function parseEtime(value: string): number | null {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(value.trim());
  if (!m) return null;
  return Number(m[1] ?? 0) * 86400 + Number(m[2] ?? 0) * 3600 + Number(m[3]) * 60 + Number(m[4]);
}

/**
 * macOS `ps -o pid=,ppid=,pgid=,uid=,rss=,etime=,user=` (RSS in KB), combined with
 * `ps -o pid=,command=` for full command lines.
 */
export function parsePs(stats: string, commands: string, now: number = Date.now()): Map<number, ProcessInfo> {
  const cmd = new Map<number, string>();
  for (const line of commands.split('\n')) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (m) cmd.set(Number(m[1]), m[2]!.trim());
  }
  const out = new Map<number, ProcessInfo>();
  for (const line of stats.split('\n')) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 7) continue;
    const [pid, ppid, pgid, uid, rss, etime, ...user] = cols;
    const elapsed = parseEtime(etime!);
    const command = cmd.get(Number(pid)) ?? '';
    out.set(Number(pid), {
      pid: Number(pid),
      ppid: Number(ppid),
      pgid: Number(pgid),
      uid: Number(uid),
      user: user.join(' ') || null,
      name: processNameFromCommand(command) || String(pid),
      command,
      startedAt: elapsed === null ? null : new Date(now - elapsed * 1000),
      rssBytes: Number(rss) * 1024,
    });
  }
  return out;
}

/** `node`, `python3`, `next-server` from a command line or executable path. */
export function processNameFromCommand(command: string): string {
  const first = command.trim().match(/^"([^"]+)"|^(\S+)/);
  const exe = first ? (first[1] ?? first[2] ?? '') : '';
  const base = exe.split(/[\\/]/).pop() ?? '';
  return base.replace(/\.exe$/i, '');
}

/** `/proc/<pid>/stat`: the command name sits in parentheses and may contain spaces. */
export function parseProcStat(text: string): { ppid: number; pgrp: number; starttime: number } | null {
  const close = text.lastIndexOf(')');
  if (close === -1) return null;
  const f = text.slice(close + 2).split(' ');
  // After ")": state(0) ppid(1) pgrp(2) session(3) ... starttime is field 22 overall → index 19.
  const ppid = Number(f[1]);
  const pgrp = Number(f[2]);
  const starttime = Number(f[19]);
  if (!Number.isFinite(ppid) || !Number.isFinite(starttime)) return null;
  return { ppid, pgrp, starttime };
}

/** `/proc/<pid>/status`: Name, PPid, Uid (real), VmRSS in kB. */
export function parseProcStatus(text: string): { name: string; ppid: number | null; uid: number | null; rssKb: number | null } {
  const field = (key: string): string | undefined => new RegExp(`^${key}:\\s*(.*)$`, 'm').exec(text)?.[1];
  const uid = field('Uid')?.split(/\s+/)[0];
  const rss = field('VmRSS')?.match(/(\d+)/)?.[1];
  const ppid = field('PPid');
  return {
    name: field('Name') ?? '',
    ppid: ppid === undefined ? null : Number(ppid),
    uid: uid === undefined ? null : Number(uid),
    rssKb: rss === undefined ? null : Number(rss),
  };
}

/** `lsof -a -d cwd -p <pids> -Fpn` → pid → working directory. */
export function parseLsofCwd(text: string): Map<number, string> {
  const out = new Map<number, string>();
  let pid: number | null = null;
  for (const line of text.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    else if (line.startsWith('n') && pid !== null && !out.has(pid)) out.set(pid, line.slice(1));
  }
  return out;
}

export interface PublishedContainer {
  container: DockerContainer;
  ports: Array<{ port: number; protocol: Protocol }>;
}

/** Host ports in a `docker ps` Ports column: `0.0.0.0:8080-8081->80-81/tcp, :::5432->5432/tcp`. */
export function parseDockerPorts(value: string): Array<{ port: number; protocol: Protocol }> {
  const out: Array<{ port: number; protocol: Protocol }> = [];
  const seen = new Set<string>();
  for (const part of value.split(',')) {
    const m = /:(\d+)(?:-(\d+))?->\d+(?:-\d+)?\/(tcp|udp)/.exec(part.trim());
    if (!m) continue;
    const from = Number(m[1]);
    const to = Number(m[2] ?? m[1]);
    for (let p = from; p <= to && p - from < 1000; p++) {
      const key = `${m[3]}:${p}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ port: p, protocol: m[3] as Protocol });
    }
  }
  return out;
}

/** `docker ps --format '{{.ID}}\t{{.Names}}\t{{.Image}}\t{{.Ports}}'`. */
export function parseDockerPs(text: string, runtime: DockerContainer['runtime']): PublishedContainer[] {
  const out: PublishedContainer[] = [];
  for (const line of text.split('\n')) {
    const [id, name, image, ports = ''] = line.split('\t');
    if (!id || !name) continue;
    out.push({ container: { id, name, image: image ?? '', runtime }, ports: parseDockerPorts(ports) });
  }
  return out;
}

interface RawWin32Process {
  ProcessId?: number;
  ParentProcessId?: number;
  Name?: string;
  CommandLine?: string | null;
  Created?: string | null;
  WorkingSetSize?: number | string | null;
  SessionId?: number | null;
}

/** PowerShell `Get-CimInstance Win32_Process … | ConvertTo-Json` (one object or an array). */
export function parseWindowsProcesses(json: string): Map<number, ProcessInfo> {
  const out = new Map<number, ProcessInfo>();
  const text = json.trim();
  if (!text) return out;
  let data: RawWin32Process | RawWin32Process[];
  try {
    data = JSON.parse(text) as RawWin32Process | RawWin32Process[];
  } catch {
    return out;
  }
  for (const p of Array.isArray(data) ? data : [data]) {
    if (typeof p.ProcessId !== 'number') continue;
    const created = p.Created ? new Date(p.Created) : null;
    const name = (p.Name ?? '').replace(/\.exe$/i, '');
    out.set(p.ProcessId, {
      pid: p.ProcessId,
      ppid: typeof p.ParentProcessId === 'number' ? p.ParentProcessId : null,
      pgid: null,
      uid: null,
      user: null,
      name,
      command: p.CommandLine ?? name,
      startedAt: created && !Number.isNaN(created.getTime()) ? created : null,
      rssBytes: p.WorkingSetSize == null ? null : Number(p.WorkingSetSize),
      sessionId: typeof p.SessionId === 'number' ? p.SessionId : null,
    });
  }
  return out;
}
