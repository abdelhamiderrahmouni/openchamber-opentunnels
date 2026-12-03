export interface Version {
  major: number;
  minor: number;
  patch: number;
}

export interface Route {
  publicHost: string;
  target: string;
}

export interface Status {
  hostname?: string;
  tunnelId?: string;
  waitingCertificate: boolean;
  noTunnel: boolean;
  service: {
    running: boolean;
    pid?: number;
    phase?: string;
    lastError?: string;
  };
  routes: Route[];
}

export interface StartGuard {
  stopping: boolean;
  currentGeneration: number | undefined;
  generation: number;
  present: boolean;
}

/** True when a background start must give up: cancelled, superseded, or deleted. */
export function shouldAbortStart(guard: StartGuard): boolean {
  return guard.stopping || guard.currentGeneration !== guard.generation || !guard.present;
}

/** Matches a /proc/<pid>/cmdline against the OpenTunnel binary. */
export function cmdlineMatchesProvider(cmdline: string): boolean {
  return cmdline.includes('opentunnel');
}

export function isProfile(value: unknown): boolean {
  return typeof value === 'string' && /^[a-z0-9-]{1,63}$/.test(value);
}

/** Deterministic, CLI-safe profile name derived from the entry name and its UUID. */
export function profileFor(name: string, id: string): string {
  const slug = name.toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 20)
    .replace(/-+$/g, '');
  const hex = id.toLowerCase().replace(/[^0-9a-f]/g, '').slice(0, 8).padEnd(8, '0');
  return `oc-${slug || 'tunnel'}-${hex}`;
}

export function parseVersion(output: string): Version | null {
  const match = output.match(/\bv?(\d+)\.(\d+)(?:\.(\d+))?\b/);
  if (!match) return null;
  const [, major, minor, patch] = match;
  if (major === undefined || minor === undefined) return null;
  return { major: Number(major), minor: Number(minor), patch: Number(patch ?? 0) };
}

export function routeAddArgs(version: Version | null, profile: string, routeName: string, target: string): string[] {
  // >=0.5 accepts the legacy form too, but uses the explicit --name form.
  const modern = version !== null && (version.major > 0 || version.minor >= 5);
  return [
    '--profile', profile, 'route', 'add',
    ...(modern ? [target, '--name', routeName] : [routeName, target]),
  ];
}

export function parseStatus(output: string): Status {
  const clean = output.replace(/\x1b\[[\d;]*m/g, '');
  const lines = clean.split(/\r?\n/).map((line) => line.trim());
  const field = (label: string) => {
    const line = lines.find((item) => item.toLowerCase().startsWith(label.toLowerCase()));
    return line?.slice(label.length).trim() || undefined;
  };

  const hostname = field('Hostname:');
  const tunnelId = field('Tunnel ID:');
  const waitingCertificate = lines.some((line) => /^status:\s*waiting for certificate verification\b/i.test(line));
  const noTunnel = lines.some((line) => /^no tunnel exists\b/i.test(line));

  const routes: Route[] = [];
  for (const line of lines) {
    const match = line.match(/^(.+?)\s+(?:→|->)\s+(.+)$/);
    if (!match) continue;
    const [, publicHost, target] = match;
    if (publicHost?.trim() && target?.trim()) routes.push({ publicHost: publicHost.trim(), target: target.trim() });
  }

  const serviceText = lines.find((line) => /^service:/i.test(line))?.replace(/^service:\s*/i, '') || '';
  const pidMatch = serviceText.match(/\bpid\s*:?\s*(\d+)/i);
  const phaseMatch = serviceText.match(/\bphase\s*:?\s*([\w-]+)/i);
  // A live OpenTunnel service prints `connected, N active connection(s) (pid ...)`
  // once a tunnel is up, not the word "running". A PID is the reliable signal.
  const serviceRunning = Boolean(pidMatch) || (/^(running|connected|waiting|provisioning|resuming)\b/i.test(serviceText) && !/^stopped\b/i.test(serviceText));

  return {
    ...(hostname ? { hostname } : {}),
    ...(tunnelId ? { tunnelId } : {}),
    waitingCertificate,
    noTunnel,
    service: {
      running: serviceRunning,
      ...(pidMatch?.[1] ? { pid: Number(pidMatch[1]) } : {}),
      ...(phaseMatch?.[1] ? { phase: phaseMatch[1] } : {}),
      ...(field('Last error:') ? { lastError: field('Last error:') } : {}),
    },
    routes,
  };
}

export function publicUrl(routeName: string, hostname: string): string | undefined {
  if (!hostname || !routeName.trim()) return undefined;
  return routeName === '@' ? `https://${hostname}` : `https://${routeName}.${hostname}`;
}

export function urlFromStatus(status: Status): string | undefined {
  return publicUrl('@', status.hostname || '');
}

export function routeTargetMatches(status: Status, routeName: string, port: number): boolean {
  if (!status.hostname) return false;
  const expectedHost = (routeName === '@' ? status.hostname : `${routeName}.${status.hostname}`).toLowerCase();
  const expectedTarget = `127.0.0.1:${port}`;
  return status.routes.some((route) => {
    const host = route.publicHost.toLowerCase();
    const hostMatches = routeName === '@'
      ? host === expectedHost || host === '@'
      : host === expectedHost || host === routeName.toLowerCase();
    const target = route.target.replace(/^https?:\/\//i, '').replace(/\/$/, '');
    return hostMatches && target === expectedTarget;
  });
}
