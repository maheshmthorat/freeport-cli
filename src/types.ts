export type Protocol = 'tcp' | 'udp';

/** One listening socket as the OS reports it. */
export interface Socket {
  protocol: Protocol;
  /** Local address: `0.0.0.0`, `127.0.0.1`, `::`, `::1`, or `*`. */
  address: string;
  family: 4 | 6;
  port: number;
  /** Null when the OS hides the owner (a process of another user, without root). */
  pid: number | null;
  /** Process name when the port tool reports it. */
  processName?: string;
}

/** Process metadata from /proc, ps or Win32_Process. */
export interface ProcessInfo {
  pid: number;
  ppid: number | null;
  /** Process group id (POSIX). */
  pgid: number | null;
  uid: number | null;
  user: string | null;
  /** Short process name: `node`, `next-server`, `python3`. */
  name: string;
  /** Full command line. */
  command: string;
  startedAt: Date | null;
  rssBytes: number | null;
  /** Windows session id; 0 means a service. */
  sessionId?: number | null;
}

export type ProjectType = 'node' | 'python' | 'rust' | 'go' | 'php' | 'deno';

export interface ProjectInfo {
  /** `name` from package.json (or pyproject.toml, Cargo.toml, go.mod), else the folder name. */
  name: string;
  /** Folder holding the manifest. */
  root: string;
  type: ProjectType;
}

export interface GitInfo {
  /** Branch name, or `detached@abc1234`. */
  branch: string;
  detached: boolean;
  /** The checkout is a `git worktree`, not the main working tree. */
  worktree: boolean;
  /** Working tree root (the folder holding `.git`). */
  root: string;
}

export interface DockerContainer {
  id: string;
  name: string;
  image: string;
  runtime: 'docker' | 'podman';
}

export type SupervisorKind = 'nodemon' | 'pm2' | 'npm' | 'yarn' | 'pnpm' | 'bun' | 'tsx' | 'turbo' | 'concurrently' | 'node --watch' | 'cargo-watch' | 'air';

/** A watcher or process manager above the process that may restart it. */
export interface Supervisor {
  pid: number;
  name: string;
  kind: SupervisorKind;
}

/** A listening port with its process and project context. */
export interface PortEntry {
  port: number;
  protocol: Protocol;
  /** Every local address the process listens on for this port. */
  addresses: string[];
  pid: number | null;
  ppid: number | null;
  pgid: number | null;
  name: string | null;
  command: string | null;
  user: string | null;
  uid: number | null;
  /** ISO time the process started. */
  startedAt: string | null;
  uptimeSeconds: number | null;
  /** Resident memory in MB. */
  memoryMB: number | null;
  cwd: string | null;
  project: ProjectInfo | null;
  git: GitInfo | null;
  /** Shortcut for `git.branch`. */
  gitBranch: string | null;
  /** Label for well-known ports: `Vite`, `PostgreSQL`. */
  tag: string | null;
  /** Protected: needs `--force` to kill. */
  system: boolean;
  systemReason: string | null;
  docker: DockerContainer | null;
  supervisor: Supervisor | null;
}

export interface ListOptions {
  /** Only TCP ports 3000–9999 held by user processes. */
  devOnly?: boolean;
  /** Only these ports. */
  ports?: number[];
  protocol?: Protocol;
  /** Resolve cwd, project, Git branch. Default true. */
  context?: boolean;
  /** Look up Docker/Podman containers for published ports. Default true. */
  docker?: boolean;
}

export interface KillOptions {
  /** Send SIGKILL at once instead of SIGTERM first; also allows system processes. */
  force?: boolean;
  /** Signal the whole process group, so watchers such as nodemon or npm stop too. */
  tree?: boolean;
  /** Kill system processes without `force`. */
  allowSystem?: boolean;
  /** How long to wait after SIGTERM before SIGKILL. Default 2000 ms. */
  timeoutMs?: number;
  /** Poll interval while waiting. Default 100 ms. */
  intervalMs?: number;
  /** Stop the Docker container instead of killing its port proxy. Default true. */
  dockerStop?: boolean;
}

export type KillAction = 'terminated' | 'killed' | 'container-stopped' | 'already-free' | 'refused' | 'failed';

export interface KillResult {
  port: number;
  pid: number | null;
  name: string | null;
  /** The port is free afterwards. */
  ok: boolean;
  action: KillAction;
  /** Last signal sent. */
  signal?: 'SIGTERM' | 'SIGKILL';
  container?: string;
  durationMs: number;
  /** Why it was refused or failed, or what still holds the port. */
  message?: string;
}
