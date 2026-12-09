import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { dirFromCommand, findGit, findProject, portTag, readGitHead, shortenPath } from 'freeport-cli';
import { fixture } from './helpers.ts';

describe('project detection', () => {
  it('walks up to the nearest package.json and reads its name', () => {
    const dir = fixture({
      'package.json': '{"name":"my-saas","private":true}',
      'apps/web/package.json': '{"name":"@acme/web"}',
      'apps/web/src/pages/index.ts': '',
      'tools/scripts/run.sh': '',
    });
    assert.deepEqual(findProject(join(dir, 'apps/web/src/pages')), { name: '@acme/web', root: join(dir, 'apps/web'), type: 'node' });
    assert.deepEqual(findProject(join(dir, 'tools/scripts')), { name: 'my-saas', root: dir, type: 'node' });
  });

  it('falls back to the folder name when the manifest has no name', () => {
    const dir = fixture({ 'workspace-root/package.json': '{"private":true}' });
    assert.equal(findProject(join(dir, 'workspace-root'))?.name, 'workspace-root');
  });

  it('reads pyproject.toml, Cargo.toml and go.mod', () => {
    const dir = fixture({
      'py/pyproject.toml': '[build-system]\nrequires = ["hatchling"]\n\n[project]\nname = "api-service"\n',
      'poetry/pyproject.toml': '[tool.poetry]\nname = "legacy-app"\n',
      'rs/Cargo.toml': '[package]\nname = "fast-server"\nversion = "0.1.0"\n',
      'go/go.mod': 'module github.com/acme/gateway\n\ngo 1.23\n',
    });
    assert.deepEqual(findProject(join(dir, 'py')), { name: 'api-service', root: join(dir, 'py'), type: 'python' });
    assert.equal(findProject(join(dir, 'poetry'))?.name, 'legacy-app');
    assert.deepEqual(findProject(join(dir, 'rs')), { name: 'fast-server', root: join(dir, 'rs'), type: 'rust' });
    assert.deepEqual(findProject(join(dir, 'go')), { name: 'gateway', root: join(dir, 'go'), type: 'go' });
  });

  it('caches lookups per folder', () => {
    const dir = fixture({ 'package.json': '{"name":"cached"}', 'a/b/c/.keep': '' });
    const cache = new Map();
    findProject(join(dir, 'a/b/c'), cache);
    assert.equal(cache.get(join(dir, 'a/b'))?.name, 'cached');
  });
});

describe('Git branch from .git/HEAD', () => {
  it('reads the branch of a normal checkout, from any subfolder', () => {
    const dir = fixture({ '.git/HEAD': 'ref: refs/heads/feat/auth-flow\n', 'src/deep/file.ts': '' });
    assert.deepEqual(findGit(join(dir, 'src/deep')), { branch: 'feat/auth-flow', detached: false, worktree: false, root: dir });
  });

  it('shows a detached HEAD as a short hash', () => {
    const dir = fixture({ '.git/HEAD': '3f2a9c81d4e5b6a7c8d9e0f1a2b3c4d5e6f7a8b9\n' });
    assert.deepEqual(readGitHead(join(dir, '.git')), { branch: 'detached@3f2a9c8', detached: true, worktree: false });
  });

  it('follows the .git file of a worktree (relative and absolute gitdir)', () => {
    const dir = fixture({
      'main/.git/HEAD': 'ref: refs/heads/main\n',
      'main/.git/worktrees/hotfix/HEAD': 'ref: refs/heads/hotfix/login\n',
      'hotfix/.git': 'gitdir: ../main/.git/worktrees/hotfix\n',
    });
    assert.deepEqual(findGit(join(dir, 'hotfix')), { branch: 'hotfix/login', detached: false, worktree: true, root: join(dir, 'hotfix') });
    assert.deepEqual(findGit(join(dir, 'main')), { branch: 'main', detached: false, worktree: false, root: join(dir, 'main') });
    const abs = fixture({ 'wt/.git': '' });
    const target = join(dir, 'main/.git/worktrees/hotfix');
    writeFileSync(join(abs, 'wt/.git'), `gitdir: ${target}\n`);
    assert.equal(findGit(join(abs, 'wt'))?.branch, 'hotfix/login');
  });

  it('follows a submodule .git file', () => {
    const dir = fixture({ '.git/HEAD': 'ref: refs/heads/main\n', '.git/modules/lib/HEAD': 'ref: refs/heads/develop\n', 'lib/.git': 'gitdir: ../.git/modules/lib\n' });
    assert.deepEqual(findGit(join(dir, 'lib')), { branch: 'develop', detached: false, worktree: false, root: join(dir, 'lib') });
  });

  it('returns null outside a repository or for a broken .git file', () => {
    assert.equal(readGitHead(join(fixture({ '.git': 'not a pointer' }), '.git')), null);
    assert.equal(readGitHead('/definitely/not/here/.git'), null);
  });
});

describe('labels', () => {
  it('tags common dev ports', () => {
    assert.equal(portTag(3000), 'Next.js / React');
    assert.equal(portTag(5173), 'Vite');
    assert.equal(portTag(5432), 'PostgreSQL');
    assert.equal(portTag(6379), 'Redis');
    assert.equal(portTag(8080), 'HTTP / Proxy');
    assert.equal(portTag(31337), null);
  });

  it('shortens paths under the home folder', () => {
    assert.equal(shortenPath('/home/me/projects/app', '/home/me'), '~/projects/app');
    assert.equal(shortenPath('/home/me', '/home/me'), '~');
    assert.equal(shortenPath('/home/meow/app', '/home/me'), '/home/meow/app');
  });

  it('finds a project folder from a script path in the command line', () => {
    const dir = fixture({ 'app/server.js': '' });
    assert.equal(dirFromCommand(`node --inspect ${join(dir, 'app/server.js')} --port 3000`), join(dir, 'app'));
    assert.equal(dirFromCommand('node -e "x"'), null);
  });
});
