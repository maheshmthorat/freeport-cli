import { run } from './exec.js';
import { parseDockerPs, type PublishedContainer } from './parsers.js';
import type { DockerContainer, Protocol } from './types.js';

/** Processes that only forward ports for containers: kill the container, not these. */
export const CONTAINER_PROXY = /^(?:docker-proxy|com\.docker\.backend|com\.docker\.vpnkit|vpnkit|vpnkit-bridge|OrbStack|OrbStack Helper|rootlessport|rootlessport-child|gvproxy|slirp4netns|pasta|wslrelay|Docker Desktop Backend)$/i;

/** Running containers with their published host ports, from Docker or else Podman. */
export async function listContainers(timeoutMs = 3000): Promise<PublishedContainer[]> {
  for (const runtime of ['docker', 'podman'] as const) {
    const r = await run(runtime, ['ps', '--format', '{{.ID}}\t{{.Names}}\t{{.Image}}\t{{.Ports}}'], timeoutMs);
    if (r.missing) continue;
    if (r.ok) return parseDockerPs(r.stdout, runtime);
  }
  return [];
}

/** The container publishing a host port, if any. */
export function containerFor(containers: readonly PublishedContainer[], port: number, protocol: Protocol): DockerContainer | null {
  for (const c of containers) {
    if (c.ports.some((p) => p.port === port && p.protocol === protocol)) return c.container;
  }
  return null;
}

/** `docker stop <name>` (or podman). */
export async function stopContainer(container: DockerContainer, timeoutMs = 60000): Promise<{ ok: boolean; message?: string }> {
  const r = await run(container.runtime, ['stop', container.name], timeoutMs);
  if (r.ok) return { ok: true };
  if (r.missing) return { ok: false, message: `${container.runtime} is not installed` };
  return { ok: false, message: (r.stderr || r.stdout).trim().split('\n')[0] || `${container.runtime} stop failed` };
}
