import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  parseDockerPorts,
  parseDockerPs,
  parseEtime,
  parseLsof,
  parseLsofCwd,
  parseNetstat,
  parseProcNet,
  parseProcStat,
  parseProcStatus,
  parsePs,
  parseSs,
  parseWindowsProcesses,
  processNameFromCommand,
  splitHostPort,
} from 'freeport-cli';

describe('splitHostPort', () => {
  it('handles IPv4, IPv6, wildcards, interface suffixes and mapped addresses', () => {
    assert.deepEqual(splitHostPort('0.0.0.0:445'), { address: '0.0.0.0', port: 445 });
    assert.deepEqual(splitHostPort('[::]:22'), { address: '::', port: 22 });
    assert.deepEqual(splitHostPort('[::1]:5432'), { address: '::1', port: 5432 });
    assert.deepEqual(splitHostPort('*:3000'), { address: '*', port: 3000 });
    assert.deepEqual(splitHostPort('127.0.0.53%lo:53'), { address: '127.0.0.53', port: 53 });
    assert.deepEqual(splitHostPort('[fe80::1%eth0]:546'), { address: 'fe80::1', port: 546 });
    assert.deepEqual(splitHostPort('[::ffff:127.0.0.1]:3000'), { address: '127.0.0.1', port: 3000 });
    assert.equal(splitHostPort('*:*'), null);
    assert.equal(splitHostPort('0.0.0.0:0'), null);
  });
});

describe('ss (Linux)', () => {
  const sample = [
    'udp UNCONN 0      0                                       172.17.0.1:3702  0.0.0.0:* users:(("python3",pid=36616,fd=43))',
    'udp ESTAB  0      0                                    192.168.1.5:41234 1.1.1.1:53 users:(("app",pid=9,fd=3))',
    'tcp LISTEN 0      511                                     127.0.0.1:3000  0.0.0.0:* users:(("next-server (v1",pid=1234,fd=23),("next-server (v1",pid=1235,fd=23))',
    'tcp LISTEN 0      4096                                         [::]:22       [::]:*',
    'tcp LISTEN 0      4096                                   127.0.0.53%lo:53  0.0.0.0:*',
    'tcp ESTAB  0      0                                     127.0.0.1:3000  127.0.0.1:50000 users:(("node",pid=1234,fd=30))',
    'tcp LISTEN 0      511                                            *:5173        *:*    users:(("node",pid=4321,fd=19))',
  ].join('\n');

  it('keeps listening TCP and unconnected UDP sockets with every owner', () => {
    assert.deepEqual(parseSs(sample), [
      { protocol: 'udp', address: '172.17.0.1', port: 3702, family: 4, pid: 36616, processName: 'python3' },
      { protocol: 'tcp', address: '127.0.0.1', port: 3000, family: 4, pid: 1234, processName: 'next-server (v1' },
      { protocol: 'tcp', address: '127.0.0.1', port: 3000, family: 4, pid: 1235, processName: 'next-server (v1' },
      { protocol: 'tcp', address: '::', port: 22, family: 6, pid: null },
      { protocol: 'tcp', address: '127.0.0.53', port: 53, family: 4, pid: null },
      { protocol: 'tcp', address: '*', port: 5173, family: 6, pid: 4321, processName: 'node' },
    ]);
  });

  it('accepts output without the Netid column', () => {
    assert.deepEqual(parseSs('LISTEN 0 50 0.0.0.0:445 0.0.0.0:*'), [{ protocol: 'tcp', address: '0.0.0.0', port: 445, family: 4, pid: null }]);
  });
});

describe('lsof -F (macOS, Linux fallback)', () => {
  it('reads listening TCP and bound UDP sockets, skipping connected ones', () => {
    const sample = ['p1984', 'cpython3', 'u501', 'Lmahesh', 'f3', 'tIPv4', 'PTCP', 'n127.0.0.1:24842', 'TST=LISTEN', 'TQR=0', 'f7', 'tIPv6', 'PTCP', 'n[::1]:3000', 'TST=LISTEN', 'f9', 'tIPv4', 'PTCP', 'n127.0.0.1:3000->127.0.0.1:51000', 'TST=ESTABLISHED', 'p88', 'cmDNSResponder', 'f5', 'tIPv6', 'PUDP', 'n*:5353', ''].join('\n');
    assert.deepEqual(parseLsof(sample), [
      { protocol: 'tcp', address: '127.0.0.1', port: 24842, family: 4, pid: 1984, processName: 'python3' },
      { protocol: 'tcp', address: '::1', port: 3000, family: 6, pid: 1984, processName: 'python3' },
      { protocol: 'udp', address: '::', port: 5353, family: 6, pid: 88, processName: 'mDNSResponder' },
    ]);
  });

  it('splits records on the type line when the f field is missing', () => {
    const sample = ['p1984', 'cpython3', 'tIPv4', 'PTCP', 'n127.0.0.1:24842', 'TST=LISTEN', 'tIPv6', 'PUDP', 'n*:5353', 'p2000', 'cnode', 'tIPv6', 'PTCP', 'n*:3000', 'TST=LISTEN'].join('\n');
    assert.deepEqual(parseLsof(sample).map((s) => [s.pid, s.protocol, s.address, s.port]), [
      [1984, 'tcp', '127.0.0.1', 24842],
      [1984, 'udp', '::', 5353],
      [2000, 'tcp', '::', 3000],
    ]);
  });

  it('reads the cwd listing', () => {
    assert.deepEqual([...parseLsofCwd('p100\nfcwd\nn/Users/me/app\np200\nfcwd\nn/tmp\n')], [
      [100, '/Users/me/app'],
      [200, '/tmp'],
    ]);
  });
});

describe('/proc/net (Linux last resort)', () => {
  it('decodes IPv4 tables: LISTEN only for TCP', () => {
    const tcp = [
      '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
      '   0: 0100007F:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 31931 1 0000000000000000 100 0 0 10 0',
      '   1: 0100007F:0BB8 0100007F:C350 01 00000000:00000000 00:00000000 00000000  1000        0 41931 1 0000000000000000 100 0 0 10 0',
      '   2: 00000000:0016 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 17334 1 0000000000000000 100 0 0 10 0',
    ].join('\n');
    assert.deepEqual(parseProcNet(tcp, 'tcp', 4), [
      { address: '127.0.0.1', port: 3000, uid: 1000, inode: 31931 },
      { address: '0.0.0.0', port: 22, uid: 0, inode: 17334 },
    ]);
  });

  it('decodes IPv6 tables and unconnected UDP', () => {
    const tcp6 = [
      '  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
      '   0: 00000000000000000000000000000000:1435 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 555 1 0',
      '   1: 00000000000000000000000001000000:1538 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 556 1 0',
      '   2: 0000000000000000FFFF00000100007F:0BB9 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 557 1 0',
    ].join('\n');
    assert.deepEqual(
      parseProcNet(tcp6, 'tcp', 6).map((s) => [s.address, s.port]),
      [
        ['::', 5173],
        ['::1', 5432],
        ['127.0.0.1', 3001],
      ],
    );
    const udp = '  sl  local_address rem_address   st\n  0: 00000000:14E9 00000000:0000 07 00000000:00000000 00:00000000 00000000   501        0 777 2 0';
    assert.deepEqual(parseProcNet(udp, 'udp', 4), [{ address: '0.0.0.0', port: 5353, uid: 501, inode: 777 }]);
  });
});

describe('netstat -ano (Windows)', () => {
  it('finds listeners by their foreign address, so localized state names work', () => {
    const sample = [
      '',
      'Active Connections',
      '',
      '  Proto  Local Address          Foreign Address        State           PID',
      '  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1044',
      '  TCP    127.0.0.1:3000         0.0.0.0:0              ABHÖREN         12345',
      '  TCP    127.0.0.1:3000         127.0.0.1:50123        ESTABLISHED     12345',
      '  TCP    [::]:5173              [::]:0                 LISTENING       4321',
      '  UDP    0.0.0.0:5353           *:*                                    3712',
      '  TCP    0.0.0.0:445            0.0.0.0:0              LISTENING       4',
    ].join('\r\n');
    assert.deepEqual(parseNetstat(sample), [
      { protocol: 'tcp', address: '0.0.0.0', port: 135, family: 4, pid: 1044 },
      { protocol: 'tcp', address: '127.0.0.1', port: 3000, family: 4, pid: 12345 },
      { protocol: 'tcp', address: '::', port: 5173, family: 6, pid: 4321 },
      { protocol: 'udp', address: '0.0.0.0', port: 5353, family: 4, pid: 3712 },
      { protocol: 'tcp', address: '0.0.0.0', port: 445, family: 4, pid: 4 },
    ]);
  });

  it('reads Win32_Process JSON, one object or many', () => {
    const one = parseWindowsProcesses('{"ProcessId":12345,"ParentProcessId":800,"Name":"node.exe","CommandLine":"\\"C:\\\\Program Files\\\\nodejs\\\\node.exe\\" server.js","SessionId":1,"WorkingSetSize":52428800,"Created":"2026-12-09T10:00:00.0000000+05:30"}');
    const p = one.get(12345)!;
    assert.equal(p.name, 'node');
    assert.equal(p.ppid, 800);
    assert.equal(p.rssBytes, 52428800);
    assert.equal(p.sessionId, 1);
    assert.equal(p.startedAt?.toISOString(), '2026-12-09T04:30:00.000Z');
    const many = parseWindowsProcesses('[{"ProcessId":4,"Name":"System","SessionId":0},{"ProcessId":9,"Name":"svchost.exe","CommandLine":null}]');
    assert.deepEqual([...many.keys()], [4, 9]);
    assert.equal(many.get(9)!.command, 'svchost');
    assert.equal(parseWindowsProcesses('not json').size, 0);
  });
});

describe('process metadata', () => {
  it('parses ps elapsed times', () => {
    assert.equal(parseEtime('05:09'), 309);
    assert.equal(parseEtime('02:05:09'), 7509);
    assert.equal(parseEtime('3-02:05:09'), 266709);
    assert.equal(parseEtime('garbage'), null);
  });

  it('combines macOS ps stats and commands', () => {
    const now = Date.parse('2026-12-09T12:00:00Z');
    const map = parsePs('  4321   100  4321   501  204800    01:00:00 mahesh\n', '  4321 /usr/local/bin/node /Users/mahesh/app/node_modules/.bin/vite\n', now);
    const p = map.get(4321)!;
    assert.deepEqual(
      { pid: p.pid, ppid: p.ppid, pgid: p.pgid, uid: p.uid, user: p.user, name: p.name, rss: p.rssBytes, started: p.startedAt?.toISOString() },
      { pid: 4321, ppid: 100, pgid: 4321, uid: 501, user: 'mahesh', name: 'node', rss: 209715200, started: '2026-12-09T11:00:00.000Z' },
    );
  });

  it('parses /proc/<pid>/stat even when the name has spaces and parentheses', () => {
    const stat = '1234 (next-server (v1) S 1200 1199 1199 34817 1199 4194560 1 0 0 0 5 1 0 0 20 0 11 0 987654 1000000 50000';
    assert.deepEqual(parseProcStat(stat), { ppid: 1200, pgrp: 1199, starttime: 987654 });
    assert.deepEqual(parseProcStatus('Name:\tnode\nPPid:\t1200\nUid:\t1000\t1000\t1000\t1000\nVmRSS:\t  204800 kB\n'), {
      name: 'node',
      ppid: 1200,
      uid: 1000,
      rssKb: 204800,
    });
  });

  it('takes the program name from a command line', () => {
    assert.equal(processNameFromCommand('/home/me/.nvm/versions/node/v24/bin/node server.js'), 'node');
    assert.equal(processNameFromCommand('"C:\\Program Files\\nodejs\\node.exe" app.js'), 'node');
    assert.equal(processNameFromCommand('next-server (v15.0.0)'), 'next-server');
  });
});

describe('docker ps', () => {
  it('maps host ports to containers, ranges and IPv6 included', () => {
    assert.deepEqual(parseDockerPorts('0.0.0.0:8080-8081->80-81/tcp, :::8080-8081->80-81/tcp, 127.0.0.1:5353->5353/udp, 9000/tcp'), [
      { port: 8080, protocol: 'tcp' },
      { port: 8081, protocol: 'tcp' },
      { port: 5353, protocol: 'udp' },
    ]);
    const list = parseDockerPs('9d52a8d7ca6a\tweb-1\tweb:latest\t127.0.0.1:3010->3010/tcp\n7c3cf74db351\tdb\tpostgres:16\t\n', 'docker');
    assert.deepEqual(list, [
      { container: { id: '9d52a8d7ca6a', name: 'web-1', image: 'web:latest', runtime: 'docker' }, ports: [{ port: 3010, protocol: 'tcp' }] },
      { container: { id: '7c3cf74db351', name: 'db', image: 'postgres:16', runtime: 'docker' }, ports: [] },
    ]);
  });
});
