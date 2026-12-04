import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { spawn, execFile, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { commandFor, parseTunnel, redact, type Tunnel } from './model';
import {
  cmdlineMatchesProvider,
  isProfile,
  parseStatus,
  parseVersion,
  profileFor,
  routeAddArgs,
  routeTargetMatches,
  shouldAbortStart,
  urlFromStatus,
} from './opentunnel';

const exec = promisify(execFile);
const dataDir = process.env.OPENCHAMBER_SERVICE_DATA_DIR || path.join(os.homedir(), '.local', 'share', 'openchamber-opentunnels');
const statePath = path.join(dataDir, 'tunnels.json');
const token = process.env.OPENCHAMBER_SERVICE_TOKEN;
const processes = new Map<string, ReturnType<typeof spawn>>();
const bootstraps = new Map<string, ChildProcess>();
const starting = new Set<string>();
const stopping = new Set<string>();
const generations = new Map<string, number>();
const logBuffers = new Map<string, string>();
let tunnels: Tunnel[] = [];
let queue = Promise.resolve();

function childEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.OPENCHAMBER_SERVICE_TOKEN;
  return env;
}

function locked<T>(fn: () => Promise<T>): Promise<T> {
  const next = queue.then(fn);
  queue = next.then(() => undefined, () => undefined);
  return next;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function save() {
  await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
  await fs.writeFile(statePath + '.tmp', JSON.stringify(tunnels, null, 2), { mode: 0o600 });
  await fs.rename(statePath + '.tmp', statePath);
}

async function load() {
  starting.clear();
  stopping.clear();
  generations.clear();
  bootstraps.clear();
  try {
    tunnels = JSON.parse(await fs.readFile(statePath, 'utf8')) as Tunnel[];
    if (!Array.isArray(tunnels)) tunnels = [];
    for (const t of tunnels) {
      if (t.pid && !running(t)) {
        delete t.pid;
        delete t.startedAt;
        // A stopped OpenTunnel profile keeps its public URL.
      }
    }
    await save();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function alive(pid?: number): boolean {
  if (!pid || !Number.isInteger(pid)) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function signalsOwnProcess(t: Tunnel, pid?: number): boolean {
  if (!alive(pid)) return false;
  if (process.platform !== 'linux') return true;
  try {
    return cmdlineMatchesProvider(readFileSync(`/proc/${pid}/cmdline`, 'utf8'));
  } catch { return false; }
}

function running(t: Tunnel): boolean {
  return signalsOwnProcess(t, t.pid);
}

async function run(bin: string, args: string[], timeout = 15000): Promise<string> {
  try {
    const { stdout, stderr } = await exec(bin, args, { timeout, maxBuffer: 512_000, env: childEnv() });
    return String(stdout || stderr);
  } catch (error) {
    const e = error as Error & { stderr?: string; code?: string };
    if (e.code === 'ENOENT') throw new Error(`${bin} is not installed or not on PATH.`);
    throw new Error(redact(e.stderr || e.message));
  }
}

async function cliStatus(): Promise<boolean> {
  try { await run('opentunnel', ['--version'], 4000); return true; } catch { return false; }
}

async function providerStatus() {
  const cli = await cliStatus();
  return {
    platform: process.platform,
    providers: { opentunnel: { cli } },
  };
}

function record(t: Tunnel, chunk: string) {
  logBuffers.set(t.id, ((logBuffers.get(t.id) || '') + chunk).slice(-12000));
}

function attachChild(t: Tunnel, child: ReturnType<typeof spawn>, gen: number): Promise<void> {
  let done = false;
  let resolveStartup!: () => void;
  let rejectStartup!: (err: Error) => void;
  const startup = new Promise<void>((resolve, reject) => {
    resolveStartup = resolve;
    rejectStartup = reject;
  });
  const timer = setTimeout(() => {
    if (!done) { done = true; resolveStartup(); }
  }, 10000);
  const finishStartup = (err?: Error) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    if (err) rejectStartup(err);
    else resolveStartup();
  };

  const onChunk = (chunk: Buffer) => record(t, chunk.toString());
  child.stdout?.on('data', onChunk);
  child.stderr?.on('data', onChunk);
  child.on('error', (error) => {
    if (!aborted(t, gen)) {
      t.error = error.message;
      delete t.pid;
    }
    if (processes.get(t.id) === child) processes.delete(t.id);
    void locked(save);
    finishStartup(error);
  });
  child.on('exit', (code) => {
    if (t.pid === child.pid) {
      delete t.pid;
      delete t.startedAt;
      if (code && !aborted(t, gen)) t.error = `Tunnel exited with code ${code}. ${redact(logBuffers.get(t.id) || '').slice(-500)}`;
      void locked(save);
    }
    if (processes.get(t.id) === child) processes.delete(t.id);
    finishStartup(new Error(t.error || 'Tunnel exited right after starting.'));
  });
  return startup;
}

async function openTunnelStatus(profile: string) {
  return parseStatus(await run('opentunnel', ['--profile', profile, 'status'], 10000));
}

interface StartState {
  bootstrap?: ChildProcess;
}

/** A start is only valid while it is current, not stopping, and its entry still exists. */
function aborted(t: Tunnel, gen: number): boolean {
  return shouldAbortStart({
    stopping: stopping.has(t.id),
    currentGeneration: generations.get(t.id),
    generation: gen,
    present: tunnels.includes(t),
  });
}

function bootstrapRoute(t: Tunnel, profile: string, version: ReturnType<typeof parseVersion>, target: string, state: StartState): Promise<void> {
  const child = spawn('opentunnel', routeAddArgs(version, profile, '@', target), {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: childEnv(),
  });
  state.bootstrap = child;
  bootstraps.set(t.id, child);
  const forget = () => { if (bootstraps.get(t.id) === child) bootstraps.delete(t.id); };
  const onChunk = (chunk: Buffer) => record(t, chunk.toString());
  child.stdout?.on('data', onChunk);
  child.stderr?.on('data', onChunk);
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      forget();
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      reject(new Error('OpenTunnel route setup timed out. Check the logs for details.'));
    }, 300000);
    child.on('error', (error) => {
      clearTimeout(timer);
      forget();
      reject(error);
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      forget();
      if (code === 0) resolve();
      else reject(new Error(`OpenTunnel route setup exited with code ${code}. ${redact(logBuffers.get(t.id) || '').slice(-500)}`));
    });
  });
}

async function awaitCertificate(t: Tunnel, gen: number, profile: string, initial: ReturnType<typeof parseStatus>) {
  const deadline = Date.now() + 300000;
  let status = initial;
  while (status.waitingCertificate && Date.now() < deadline) {
    if (aborted(t, gen)) return undefined;
    await sleep(2000);
    if (aborted(t, gen)) return undefined;
    status = await openTunnelStatus(profile);
  }
  if (aborted(t, gen)) return undefined;
  if (status.waitingCertificate) {
    const message = 'OpenTunnel certificate verification is still pending. Check the logs and try again.';
    t.error = message;
    await locked(save);
    if (aborted(t, gen) && t.error === message) { delete t.error; void locked(save); }
    return undefined;
  }
  return status;
}

async function waitForRunning(t: Tunnel, gen: number, profile: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (aborted(t, gen)) return;
    try {
      if ((await openTunnelStatus(profile)).service.running && !aborted(t, gen)) return;
    } catch { /* keep polling while the service comes up */ }
    if (aborted(t, gen)) return;
    await sleep(500);
  }
}

function abandonServe(t: Tunnel, child: ReturnType<typeof spawn>) {
  try { child.kill('SIGTERM'); } catch { /* already gone */ }
  if (processes.get(t.id) === child) processes.delete(t.id);
  if (t.pid === child.pid) { delete t.pid; delete t.startedAt; }
  void locked(save);
}

async function startOpenTunnel(t: Tunnel, gen: number, state: StartState) {
  if (aborted(t, gen)) return;
  if (process.platform !== 'linux' && process.platform !== 'darwin') {
    throw new Error('OpenTunnel is only supported on Linux and macOS.');
  }
  if (!t.providerId || !isProfile(t.providerId)) {
    t.providerId = profileFor(t.name, t.id);
    await locked(save);
    if (aborted(t, gen)) return;
  }
  const profile = t.providerId;
  logBuffers.set(t.id, '');
  record(t, 'Starting OpenTunnel...\n');
  delete t.error;

  const version = parseVersion(await run('opentunnel', ['--version'], 4000));
  if (aborted(t, gen)) return;
  let status = await openTunnelStatus(profile);
  if (aborted(t, gen)) return;
  if (status.noTunnel || !routeTargetMatches(status, '@', t.port)) {
    if (aborted(t, gen)) return;
    record(t, `Creating tunnel and route for port ${t.port}...\n`);
    await bootstrapRoute(t, profile, version, `127.0.0.1:${t.port}`, state);
    if (aborted(t, gen)) return;
    status = await openTunnelStatus(profile);
    if (aborted(t, gen)) return;
  }
  if (status.waitingCertificate) {
    const ready = await awaitCertificate(t, gen, profile, status);
    if (aborted(t, gen) || !ready) return;
    status = ready;
  }
  const url = urlFromStatus(status);
  if (!url) throw new Error('OpenTunnel did not report a public URL. Check the logs for details.');
  if (aborted(t, gen)) return;
  t.url = url;
  await locked(save);
  if (aborted(t, gen)) return;

  // route add may have registered a background service; stop it before the foreground serve.
  try { await run('opentunnel', ['--profile', profile, 'down'], 15000); } catch { /* not connected is fine */ }
  if (aborted(t, gen)) return;

  const [bin = '', ...args] = commandFor(t);
  record(t, 'Starting foreground service...\n');
  const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], env: childEnv(), detached: t.keepRunning });
  processes.set(t.id, child);
  const startup = attachChild(t, child, gen);
  void startup.catch(() => undefined); // Exit errors are recorded on the tunnel, not surfaced twice.
  if (!child.pid) {
    if (processes.get(t.id) === child) processes.delete(t.id);
    if (aborted(t, gen)) return;
    throw new Error('Could not launch the tunnel CLI.');
  }
  t.pid = child.pid;
  t.startedAt = new Date().toISOString();
  await locked(save);
  if (aborted(t, gen)) { abandonServe(t, child); return; }

  await Promise.race([startup, waitForRunning(t, gen, profile, 10000)]);
  if (aborted(t, gen)) { abandonServe(t, child); return; }
  if (t.keepRunning && running(t)) child.unref();
}

function beginStart(t: Tunnel) {
  if (running(t)) throw new Error('This tunnel is already running.');
  if (starting.has(t.id)) return { tunnel: { ...t, starting: true } };
  const gen = (generations.get(t.id) || 0) + 1;
  generations.set(t.id, gen);
  starting.add(t.id);
  delete t.error;
  void locked(save);
  const state: StartState = {};
  void (async () => {
    try {
      await startOpenTunnel(t, gen, state);
    } catch (error) {
      if (!aborted(t, gen)) t.error = redact((error as Error).message || String(error));
    } finally {
      if (state.bootstrap && bootstraps.get(t.id) === state.bootstrap) bootstraps.delete(t.id);
      if (generations.get(t.id) === gen) starting.delete(t.id);
      try { await locked(save); } catch { /* shut down in progress */ }
    }
  })();
  return { tunnel: { ...t, starting: true } };
}

async function stop(t: Tunnel) {
  // Invalidate any in-flight background start, even after stopping is cleared below.
  generations.set(t.id, (generations.get(t.id) || 0) + 1);
  stopping.add(t.id);
  try {
    const bootstrap = bootstraps.get(t.id);
    if (bootstrap) {
      try { bootstrap.kill('SIGTERM'); } catch { /* already gone */ }
      bootstraps.delete(t.id);
    }
    const child = processes.get(t.id);
    const pid = child?.pid || t.pid;
    if (pid && signalsOwnProcess(t, pid)) {
      try { process.kill(pid, 'SIGTERM'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
      const deadline = Date.now() + 5000;
      while (signalsOwnProcess(t, pid) && Date.now() < deadline) await sleep(100);
      if (signalsOwnProcess(t, pid)) { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }
    }
    processes.delete(t.id);
    // Best effort: also stop the CLI's background service, which may hold the profile lock.
    if (t.providerId) { try { await run('opentunnel', ['--profile', t.providerId, 'down'], 15000); } catch { /* not connected is fine */ } }
    delete t.pid;
    delete t.startedAt;
    // Keep t.url: a stopped OpenTunnel profile keeps its public URL.
    starting.delete(t.id);
    await save();
  } finally {
    stopping.delete(t.id);
  }
}

function get(id: unknown): Tunnel {
  const t = tunnels.find((item) => item.id === id);
  if (!t) throw new Error('Tunnel not found. Refresh the list.');
  return t;
}

async function route(method: string, pathname: string, body: Record<string, unknown>) {
  if (method === 'GET' && pathname === '/health') return { ok: true };
  if (method === 'GET' && pathname === '/tunnels') {
    const status = await providerStatus();
    return {
      tunnels: tunnels.map((t) => ({ ...t, pid: running(t) ? t.pid : undefined, starting: starting.has(t.id) })),
      platform: status.platform,
      providers: status.providers,
    };
  }
  if (method === 'GET' && pathname === '/status') {
    const rows = tunnels.slice(0, 15).map((t) => {
      const isRunning = running(t);
      const isStarting = starting.has(t.id);
      const state = isStarting ? 'Starting' : stopping.has(t.id) ? 'Stopping' : isRunning ? 'Running' : 'Stopped';
      return {
        kind: 'line',
        id: t.id,
        label: t.name,
        dot: isRunning && !isStarting ? 'success' : t.error && !isStarting ? 'error' : 'muted',
        starting: isStarting,
        value: `${state} · ${t.port}${t.url ? ' · ' + t.url : ''}`,
        actions: [{
          kind: 'button',
          id: t.id,
          label: isRunning ? 'Stop' : 'Start',
          variant: 'outline',
          ...(isRunning ? {} : { confirm: 'This tunnel is public. Anyone with the URL can reach it.' }),
        }],
      };
    });
    return { rows: rows.length ? rows : [{ kind: 'note', id: 'empty', text: 'No tunnels yet. Open OpenTunnel to create one.' }] };
  }
  if (method === 'POST' && pathname === '/status') {
    const t = get(typeof body.id === 'string' ? body.id : typeof body.value === 'string' && tunnels.some((item) => item.id === body.value) ? body.value : body.id);
    const requested = [body.value, body.action].find((value) => value === 'start' || value === 'stop');
    const action = requested || (running(t) ? 'stop' : 'start');
    if (action === 'stop') await stop(t);
    else if (action === 'start') return beginStart(t);
    else throw new Error('Unknown action.');
    return { ok: true };
  }
  if (method === 'POST' && pathname === '/tunnels') {
    const t = parseTunnel(body);
    t.id = randomUUID();
    t.providerId = profileFor(t.name, t.id);
    tunnels.push(t);
    await save();
    return { tunnel: t };
  }
  if (method === 'PUT' && pathname === '/tunnels') {
    const old = get(body.id);
    if (running(old)) throw new Error('Stop the tunnel before editing it.');
    if (starting.has(old.id)) throw new Error('Cancel the start before editing.');
    const changed = parseTunnel(body);
    if (!old.providerId) old.providerId = profileFor(old.name, old.id);
    Object.assign(old, { name: changed.name, port: changed.port, keepRunning: changed.keepRunning });
    await save();
    return { tunnel: old };
  }
  if (method === 'DELETE' && pathname === '/tunnels') {
    const t = get(body.id);
    await stop(t);
    tunnels = tunnels.filter((item) => item.id !== t.id);
    await save();
    return { ok: true, note: 'Local entry removed. The provider tunnel was not deleted.' };
  }
  if (method === 'POST' && (pathname === '/start' || pathname === '/stop')) {
    const t = get(body.id);
    if (pathname === '/start') return beginStart(t);
    await stop(t);
    return { tunnel: t };
  }
  if (method === 'GET' && pathname === '/logs') {
    const t = get(body.id);
    return { output: redact(logBuffers.get(t.id) || ''), lastError: t.error || '' };
  }
  return null;
}

await load();
http.createServer((req, res) => {
  if (!token || req.headers.authorization !== `Bearer ${token}`) { res.writeHead(401).end(); return; }
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  let input = '';
  req.on('data', (chunk) => { input += chunk; if (input.length > 16_384) req.destroy(); });
  req.on('end', () => {
    let body: Record<string, unknown>;
    try { body = input ? JSON.parse(input) : {}; } catch { res.writeHead(400).end('{"error":"Invalid JSON."}'); return; }
    if (req.method === 'GET' && url.searchParams.has('id')) body.id = url.searchParams.get('id');
    locked(() => route(req.method || 'GET', url.pathname, body)).then((answer) => {
      res.writeHead(answer ? 200 : 404, { 'Content-Type': 'application/json' }).end(JSON.stringify(answer || { error: 'Not found.' }));
    }, (error) => {
      res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: redact((error as Error).message) }));
    });
  });
}).listen(Number(process.env.OPENCHAMBER_SERVICE_PORT), '127.0.0.1');

process.on('SIGTERM', () => {
  for (const t of tunnels) {
    if (t.keepRunning) continue; // Deliberately detached: leave the foreground service running.
    const child = processes.get(t.id);
    const pid = child?.pid || t.pid;
    if (pid && signalsOwnProcess(t, pid)) { try { process.kill(pid, 'SIGTERM'); } catch { /* already stopped */ } }
    if (t.providerId) {
      try {
        spawnSync('opentunnel', ['--profile', t.providerId, 'down'], { timeout: 5000, env: childEnv(), stdio: 'ignore' });
      } catch { /* already disconnected */ }
    }
  }
  process.exit(0);
});
