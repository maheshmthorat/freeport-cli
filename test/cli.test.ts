import assert from 'node:assert/strict';
import { accessSync, constants, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import * as api from 'freeport-cli';
import { CLI, ROOT, alive, cli, fixture, posix, startServer, waitFor } from './helpers.ts';

const project = (): string => fixture({ 'package.json': '{"name":"cli-demo"}', '.git/HEAD': 'ref: refs/heads/main\n' });

describe('cli: listing', () => {
  it('--list prints the table with project and branch', async () => {
    const server = await startServer(project());
    const r = cli(['--list']);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /PORT\s+PROTO\s+PID\s+PROJECT\s+BRANCH\s+COMMAND/);
    const row = r.stdout.split('\n').find((l) => l.includes(String(server.pid)));
    assert.ok(row, 'server row');
    if (process.platform !== 'win32') assert.match(row!, /cli-demo\s+main\s+node/);
    server.child.kill('SIGKILL');
  });

  it('--json prints entries for scripts', async () => {
    const server = await startServer(project());
    const r = cli(['--json']);
    assert.equal(r.code, 0, r.stderr);
    const entries = JSON.parse(r.stdout) as api.PortEntry[];
    const mine = entries.find((e) => e.pid === server.pid);
    assert.ok(mine);
    assert.equal(mine.port, server.port);
    for (const key of ['port', 'pid', 'command', 'cwd', 'project', 'gitBranch']) assert.ok(key in mine, key);
    server.child.kill('SIGKILL');
  });

  it('without a terminal and without ports, falls back to --list', () => {
    const r = cli([]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /PORT|No listening ports/);
  });
});

describe('cli: freeing ports', () => {
  it('stops the process on a port with --yes', async () => {
    const server = await startServer(project());
    const r = cli([String(server.port), '--yes']);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`${server.port}\\s+TCP`));
    assert.match(r.stderr, new RegExp(`✔ ${server.port} freed\\s+node \\(PID ${server.pid}\\)`));
    assert.ok(await waitFor(() => !alive(server.pid)));
  });

  it('refuses to stop anything without --yes when there is no terminal to ask', async () => {
    const server = await startServer(project());
    const r = cli([String(server.port)]);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /add --yes/);
    assert.ok(alive(server.pid));
    server.child.kill('SIGKILL');
  });

  it('frees several ports and ranges, and reports free ones', async () => {
    const a = await startServer(project());
    const b = await startServer(project());
    const r = cli([String(a.port), `${b.port}-${b.port}`, '1', '--yes', '--json']);
    assert.equal(r.code, 0, r.stderr);
    const results = JSON.parse(r.stdout) as api.KillResult[];
    const action = (x: api.KillResult): string => (x.action === 'killed' && !posix ? 'terminated' : x.action);
    assert.deepEqual(results.map((x) => [x.port, x.ok, action(x)]).sort((x, y) => Number(x[0]) - Number(y[0])), [
      [1, true, 'already-free'],
      ...[[a.port, true, 'terminated'], [b.port, true, 'terminated']].sort((x, y) => Number(x[0]) - Number(y[0])),
    ]);
  });

  it('--force kills at once', { skip: !posix }, async () => {
    const server = await startServer(project(), { ignoreTerm: true });
    const r = cli([String(server.port), '-y', '-f']);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stderr, /SIGKILL/);
  });

  it('says when a port is already free', () => {
    const r = cli(['1', '--yes']);
    assert.equal(r.code, 0);
    assert.match(r.stderr, /✔ 1 is already free/);
  });
});

describe('cli: usage', () => {
  it('--help and --version', () => {
    assert.match(cli(['--help']).stdout, /npx freeport-cli 3000-3010/);
    assert.equal(cli(['-v']).stdout, `${api.VERSION}\n`);
  });

  it('exits 2 on bad ports and options', () => {
    for (const args of [['abc'], ['70000'], ['3010-3000'], ['--bogus'], ['3000', '--list']]) {
      const r = cli(args);
      assert.equal(r.code, 2, `${args.join(' ')}: ${r.stderr}`);
    }
    assert.match(cli(['abc']).stderr, /"abc" is not a port/);
  });
});

describe('package', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));

  it('VERSION and PACKAGE_NAME match package.json', () => {
    assert.equal(api.VERSION, pkg.version);
    assert.equal(api.PACKAGE_NAME, pkg.name);
  });

  it('installs both commands from one executable file', () => {
    assert.deepEqual(pkg.bin, { 'freeport-cli': 'dist/cli.js', freeport: 'dist/cli.js' });
    assert.ok(readFileSync(CLI, 'utf8').startsWith('#!/usr/bin/env node\n'));
    if (posix) accessSync(CLI, constants.X_OK);
  });

  it('works from require() too, with no runtime dependencies', () => {
    const cjs = createRequire(import.meta.url)('freeport-cli') as typeof api;
    assert.equal(typeof cjs.listPorts, 'function');
    assert.equal(typeof cjs.killPort, 'function');
    assert.equal(pkg.dependencies, undefined);
  });
});
