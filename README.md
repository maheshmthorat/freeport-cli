# freeport-cli

[![npm](https://img.shields.io/npm/v/freeport-cli)](https://www.npmjs.com/package/freeport-cli)

See which project and Git branch hold your ports, then free them safely.

```sh
npx freeport-cli
```

`EADDRINUSE` again? A forgotten Next.js server from another worktree, a Vite instance from
yesterday, a container still publishing `5432`. Most port killers kill a PID blindly.
`freeport-cli` first shows you **what** you are about to stop (project, branch, folder, command,
uptime, memory) and then stops it gracefully.

```text
freeport  5 ports · 1 selected · dev only

       PORT    PID  PROJECT          BRANCH          COMMAND                            UPTIME     MEM
  [✓]  3000  48211  my-saas-web      feat/auth-flow  next-server (v15.1.0)              2h 13m  312 MB
❯ [ ]  3001  48390  my-saas-web      main            next-server (v15.1.0)              3d 4h   298 MB
  [ ]  5173  51002  @acme/dashboard  fix/charts      node ./node_modules/.bin/vite      14m     182 MB
  [ ]  5432      -  acme-postgres-1  -               [DOCKER] docker-proxy              -            -
  [ ]  8000  51310  api-service      main            python3 manage.py runserver        41m      64 MB

TCP 127.0.0.1 · Next.js / React · ~/work/my-saas-web-main · started by npm (PID 48377); may restart it
next-server (v15.1.0)
↑↓ move  space select  a dev ports  / filter  d dev only  enter stop  r refresh  q quit
```

- **Project context for every port:** the process's working folder, the project name from `package.json`, `pyproject.toml`, `Cargo.toml` or `go.mod`, and the Git branch, read straight from `.git/HEAD` (worktrees and submodules included).
- **Stops gracefully:** `SIGTERM` first, then it checks every 100 ms whether the port is free, and only sends `SIGKILL` after 2 seconds.
- **Watchers can't bring it back:** `--tree` stops the whole process group, so `npm`, `nodemon` or `tsx watch` don't restart the server. freeport tells you when a watcher is there.
- **Docker-aware:** a port published by a container is freed with `docker stop <container>` (or Podman), not by killing `docker-proxy`.
- **Guardrails:** system services, root and other users' processes, and the terminal running freeport are marked `[SYSTEM]` and are never stopped without `--force`.
- **Zero dependencies.** One small Node.js file; it starts in about 30 ms.

## Install

Nothing to install:

```sh
npx freeport-cli
```

Or install it globally to get the short `freeport` command too:

```sh
npm install --global freeport-cli
freeport 3000
```

Without a global install, always use `npx freeport-cli`. A bare `npx freeport` would download an
unrelated npm package called `freeport`.

Requires Node.js 22 or newer. Works on Linux, macOS and Windows.

## Usage

```sh
npx freeport-cli                     # interactive picker
npx freeport-cli 3000                # what holds 3000? stop it (asks first)
npx freeport-cli 3000 5173 8000      # several ports
npx freeport-cli 3000-3010           # every listening port in a range
npx freeport-cli 3000 -y             # no question
npx freeport-cli 3000 --tree         # also stop the npm/nodemon that started it
npx freeport-cli --list              # print the table and exit
npx freeport-cli --list --dev-only   # only your dev servers (TCP 3000–9999)
npx freeport-cli --json              # for scripts
```

Stopping a port prints the table, any warnings, a `[y/N]` question, and the result:

```text
$ npx freeport-cli 3000
PORT  PROTO    PID  PROJECT      BRANCH          COMMAND                UPTIME     MEM  SERVICE
3000  TCP    48211  my-saas-web  feat/auth-flow  next-server (v15.1.0)  2h 13m  312 MB  Next.js / React

⚠ 3000 was started by npm (PID 48190), which may restart it; add --tree to stop both.

Stop it? [y/N] y

✔ 3000 freed  next-server (PID 48211)  SIGTERM · 112 ms
```

### Options

| Option | |
| --- | --- |
| `[ports…]` | Port numbers (`3000`), ranges (`3000-3010`) or comma lists (`3000,5173`) to free. |
| `-l, --list` | Print the port table and exit. |
| `-d, --dev-only` | Only TCP ports 3000–9999 held by your own processes or containers; hides OS services. |
| `--json` | JSON output: the port list, or with ports, the result of stopping each one. |
| `-y, --yes` | Stop without asking. Needed when there is no terminal to ask in (scripts, CI). |
| `-f, --force` | Send `SIGKILL` at once instead of `SIGTERM` first. Also allows stopping `[SYSTEM]` processes. |
| `-t, --tree` | Signal the whole process group, so watchers such as `npm run dev`, `nodemon` or `tsx watch` stop too. |
| `--no-color`, `--color` | Force colors off or on. `NO_COLOR` and `FORCE_COLOR` are honored. |
| `-h, --help`, `-v, --version` | |

Without a terminal (piped output, CI) and without ports, `freeport-cli` prints the list instead
of opening the picker.

**Exit codes:** `0` every requested port is free · `1` a port could not be freed, or you answered no · `2` bad usage, or stopping needs `--yes`.

### Interactive keys

| Key | |
| --- | --- |
| `↑` `↓` or `j` `k` | Move. `PgUp` `PgDn`, `g` `G` jump. |
| `Space` | Select or unselect the row (several can be selected). |
| `a` | Select every dev port in view (TCP 3000–9999); press again to clear. |
| `/` | Filter by port, project, branch, command or container. `Enter` keeps the filter, `Esc` clears it. |
| `d` | Show dev ports only, or everything. |
| `r` | Scan again. |
| `Enter` | Stop the selected rows, or the row under the cursor. Asks `y/N` first. |
| `q`, `Esc`, `Ctrl+C` | Quit. |

The bottom lines show the highlighted row's addresses, service, folder, container, any watcher
that may restart it, and its full command. The screen redraws when the terminal is resized, and
the terminal is restored on every way out.

## How it works

### Finding ports

| Platform | Ports | Processes |
| --- | --- | --- |
| Linux | `ss -tulpn`, falling back to `lsof`, then to `/proc/net/{tcp,udp}` with socket inodes matched through `/proc/<pid>/fd` | `/proc/<pid>/stat`, `status`, `cmdline`, `cwd` |
| macOS | `lsof -iTCP -sTCP:LISTEN` and `lsof -iUDP` | `ps`, plus `lsof -d cwd` for working folders |
| Windows | `netstat -ano` | PowerShell `Get-CimInstance Win32_Process` |

Both listening TCP sockets and bound UDP sockets are listed, IPv4 and IPv6. A process listening
on several addresses for one port shows as one row. No native addons are used.

Without root, Linux and macOS do not reveal which process of *another user* holds a port (a
system Postgres, `sshd`, Docker's root-owned proxy). Those rows show `-` as PID and `[SYSTEM]`;
Docker-published ports are still matched to their container through `docker ps`. Run with
`sudo` to see and stop other users' processes.

### Project and branch

For every process, freeport takes its working directory (on Windows, the folder of a script
path in its command line) and walks up to the nearest `package.json` (its `name`),
`pyproject.toml`, `Cargo.toml`, `go.mod`, `deno.json` or `composer.json`. In a monorepo that is
the workspace package, such as `@acme/dashboard`.

The branch comes from reading `.git/HEAD` directly, with no `git` process. A `.git` *file*
(`gitdir: …`), as in a `git worktree` or a submodule, is followed to the real HEAD. A detached
HEAD shows as `detached@3f2a9c8`.

Well-known ports are labeled: 3000 Next.js / React, 5173 Vite, 4200 Angular, 5432 PostgreSQL,
6379 Redis, 3306 MySQL, 27017 MongoDB, 8080 HTTP / Proxy, 9229 Node inspector, and more.

### Stopping safely

1. **Guardrails.** A process is `[SYSTEM]` when it has a PID below 100, is a known system service (`sshd`, `systemd`, `launchd`, display servers, `dockerd`, `svchost`…), runs as root or as another user, is a Windows service, or is freeport itself or the terminal it runs in. Those need `--force`, and freeport never stops itself or its terminal.
2. **SIGTERM.** With `--tree`, the signal goes to the process group (`kill -- -PGID`), unless that group is freeport's own or belongs to a shell. Then only the process itself is signalled.
3. **Wait.** Every 100 ms, freeport checks whether the process has exited and released the port, for up to 2 seconds.
4. **SIGKILL** only if it is still running. With `--force`, `SIGKILL` is sent at once.
5. **Verify.** The port is scanned again. If something else still holds it, you are told who.

On Windows, `taskkill` (with `/T` for `--tree`) is tried first and `taskkill /F` is the
`SIGKILL` step.

**Docker and Podman:** when a port is held by `docker-proxy`, Docker Desktop, OrbStack,
`rootlessport` or `gvproxy`, freeport finds the container that publishes it and runs
`docker stop <container>` instead.

**Watchers:** freeport looks up to five parent processes for `npm`/`yarn`/`pnpm`/`bun run`,
`nodemon`, `tsx watch`, `node --watch`, `turbo`, `concurrently`, `cargo watch`, `air` and PM2, and
warns that they may restart the server. For PM2, use `pm2 stop <app>`.

## API

```ts
import { listPorts, killPort } from 'freeport-cli';

const ports = await listPorts({ devOnly: true });
for (const p of ports) {
  console.log(p.port, p.pid, p.project?.name, p.gitBranch, p.command);
}

const results = await killPort([3000, 5173], { tree: true });
// [{ port: 3000, pid: 48211, name: 'next-server', ok: true, action: 'terminated', signal: 'SIGTERM', durationMs: 112 }, …]
```

### `listPorts(options?)` → `Promise<PortEntry[]>`

| Option | |
| --- | --- |
| `devOnly` | Only TCP ports 3000–9999 that are not system processes (containers included). |
| `ports` | Only these port numbers. |
| `protocol` | `'tcp'` or `'udp'`. |
| `context` | Resolve working folder, project and branch. Default `true`. |
| `docker` | Match ports to Docker/Podman containers. Default `true`. |

Each `PortEntry` has `port`, `protocol`, `addresses`, `pid`, `ppid`, `pgid`, `name`, `command`,
`user`, `uid`, `startedAt`, `uptimeSeconds`, `memoryMB`, `cwd`, `project` (`{ name, root, type }`),
`git` (`{ branch, detached, worktree, root }`), `gitBranch`, `tag`, `system`, `systemReason`,
`docker` (`{ id, name, image, runtime }`) and `supervisor` (`{ pid, name, kind }`). This is also the
`--json` output.

### `killPort(port | ports, options?)` → `Promise<KillResult[]>`

| Option | |
| --- | --- |
| `force` | `SIGKILL` at once; also allows system processes. |
| `tree` | Signal the process group. |
| `allowSystem` | Allow system processes without `force`. |
| `timeoutMs` | Wait after `SIGTERM` before `SIGKILL`. Default `2000`. |
| `intervalMs` | Poll interval. Default `100`. |
| `dockerStop` | Stop the container for Docker-published ports. Default `true`. |

Each `KillResult` has `port`, `pid`, `name`, `ok` (the port is free afterwards), `action`
(`terminated`, `killed`, `container-stopped`, `already-free`, `refused` or `failed`), `signal`,
`container`, `durationMs` and `message`.

Lower-level helpers are exported too: `freeEntry`, `listSockets`, `findProject`, `findGit`,
`readGitHead`, `portTag`, and parsers for `ss`, `lsof`, `netstat`, `/proc/net`, `ps` and
`docker ps` output. Both `import` and `require()` work, with TypeScript types included.

## Development

```sh
npm install
npm test          # build, type-check, then run the node:test suite
```

The tests parse recorded `ss`, `lsof`, `netstat`, `/proc/net`, `ps` and `docker ps` output, resolve
branches in real worktree layouts, and start real servers to check that SIGTERM, escalation to
SIGKILL and `--tree` work.

## License

MIT
