import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { freeEntry, killPort, listPorts, type PortEntry } from 'freeport-cli';
import { STOPPED, alive, fixture, hasCommand, posix, startServer, startWatcher, stop, waitFor } from './helpers.ts';

const project = (): string =>
  fixture({ 'package.json': '{"name":"demo-web"}', '.git/HEAD': 'ref: refs/heads/feat/ports\n', 'src/index.js': '' });

const entryFor = async (port: number): Promise<PortEntry> => {
  const [entry] = await listPorts({ ports: [port], docker: false });
  assert.ok(entry, `port ${port} should be listed`);
  return entry;
};

describe('listPorts', () => {
  it('finds a server with its PID, command, project and branch', async () => {
    const dir = project();
    const server = await startServer(dir);
    const entry = await entryFor(server.port);
    assert.equal(entry.pid, server.pid);
    assert.equal(entry.protocol, 'tcp');
    assert.deepEqual(entry.addresses, ['127.0.0.1']);
    assert.equal(entry.name, 'node');
    assert.match(entry.command ?? '', /node/);
    assert.equal(entry.system, false);
    assert.ok(entry.uptimeSeconds !== null && entry.uptimeSeconds >= 0 && entry.uptimeSeconds < 120);
    assert.ok(entry.memoryMB !== null && entry.memoryMB > 1);
    if (process.platform !== 'win32') {
      assert.equal(entry.cwd, dir);
      assert.equal(entry.project?.name, 'demo-web');
      assert.equal(entry.gitBranch, 'feat/ports');
    }
    const dev = await listPorts({ devOnly: true, docker: false });
    assert.equal(dev.some((e) => e.port === server.port), server.port >= 3000 && server.port <= 9999);
    server.child.kill('SIGKILL');
  });

  it('ss, lsof and /proc/net agree on the same server', { skip: process.platform !== 'linux' }, async () => {
    const server = await startServer(project());
    const { listSockets } = await import('freeport-cli');
    for (const source of (['ss', 'lsof', 'proc'] as const).filter((s) => s === 'proc' || hasCommand(s))) {
      const found = (await listSockets('linux', source)).filter((s) => s.port === server.port);
      assert.deepEqual(found.map((s) => [s.protocol, s.address, s.pid]), [['tcp', '127.0.0.1', server.pid]], source);
    }
    stop(server.pid);
  });

  it('marks the watcher that started a server', { skip: !posix }, async () => {
    const w = await startWatcher(project());
    const entry = await entryFor(w.port);
    assert.equal(entry.pid, w.childPid);
    assert.equal(entry.ppid, w.pid);
    stop(w.childPid);
    stop(w.pid);
  });
});

describe('safe termination', () => {
  it('SIGTERM frees the port when the process exits cleanly', async () => {
    const server = await startServer(project());
    const result = await freeEntry(await entryFor(server.port));
    assert.equal(result.ok, true, result.message);
    assert.ok(STOPPED.includes(result.action), result.action);
    if (posix) assert.equal(result.signal, 'SIGTERM');
    assert.ok(await waitFor(() => !alive(server.pid)));
  });

  it('escalates to SIGKILL when SIGTERM is ignored', { skip: !posix }, async () => {
    const server = await startServer(project(), { ignoreTerm: true });
    const result = await freeEntry(await entryFor(server.port), { timeoutMs: 600 });
    assert.equal(result.ok, true, result.message);
    assert.equal(result.action, 'killed');
    assert.equal(result.signal, 'SIGKILL');
    assert.ok(result.durationMs >= 600, `waited ${result.durationMs} ms before SIGKILL`);
    assert.ok(!alive(server.pid));
  });

  it('--force sends SIGKILL at once', { skip: !posix }, async () => {
    const server = await startServer(project(), { ignoreTerm: true });
    const result = await freeEntry(await entryFor(server.port), { force: true, timeoutMs: 5000 });
    assert.equal(result.action, 'killed');
    assert.ok(result.durationMs < 2000, `took ${result.durationMs} ms`);
  });

  it('--tree stops the whole process group, watcher included', { skip: !posix }, async () => {
    const w = await startWatcher(project(), { detached: true, ignoreTerm: false });
    const result = await freeEntry(await entryFor(w.port), { tree: true });
    assert.equal(result.ok, true, result.message);
    assert.ok(await waitFor(() => !alive(w.pid) && !alive(w.childPid)), 'watcher and server should both stop');
  });

  it('without --tree only the server stops; the watcher keeps running', { skip: !posix }, async () => {
    const w = await startWatcher(project(), { detached: true });
    const result = await freeEntry(await entryFor(w.port));
    assert.equal(result.ok, true, result.message);
    assert.ok(!alive(w.childPid));
    assert.ok(alive(w.pid));
    process.kill(-w.pid, 'SIGKILL');
  });

  it('--tree never signals our own process group', { skip: !posix }, async () => {
    const w = await startWatcher(project());
    const result = await freeEntry(await entryFor(w.port), { tree: true });
    assert.equal(result.ok, true, result.message);
    assert.ok(!alive(w.childPid));
    assert.ok(alive(process.pid));
    stop(w.pid);
  });

  it('refuses system processes without --force, and other users without a PID', async () => {
    const server = await startServer(project());
    const entry = { ...(await entryFor(server.port)), system: true, systemReason: 'system service (sshd)' };
    const refused = await freeEntry(entry);
    assert.equal(refused.action, 'refused');
    assert.match(refused.message ?? '', /system service \(sshd\); use --force/);
    assert.ok(alive(server.pid));
    const forced = await freeEntry(entry, { force: true });
    assert.equal(forced.ok, true);

    const hidden = await freeEntry({ ...entry, pid: null, system: true, systemReason: 'owned by another user' });
    assert.equal(hidden.action, 'refused');
    assert.match(hidden.message ?? '', /sudo/);
  });

  it('never kills its own process', async () => {
    const fake: PortEntry = { ...(await startServer(project()).then((s) => entryFor(s.port))), pid: process.pid, system: true, systemReason: 'this freeport process or its terminal' };
    const result = await freeEntry(fake, { force: true });
    assert.equal(result.action, 'refused');
    assert.ok(alive(process.pid));
  });
});

describe('killPort', () => {
  it('frees several ports and reports free ones', async () => {
    const a = await startServer(project());
    const b = await startServer(project());
    const results = await killPort([a.port, b.port, 1]);
    assert.deepEqual(
      results.map((r) => [r.port, r.ok, r.action === 'killed' && !posix ? 'terminated' : r.action]),
      [
        [a.port, true, 'terminated'],
        [b.port, true, 'terminated'],
        [1, true, 'already-free'],
      ],
    );
  });

  it('rejects invalid ports', async () => {
    await assert.rejects(killPort(70000), RangeError);
  });
});
