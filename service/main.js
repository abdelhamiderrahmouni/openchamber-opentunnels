// service/main.ts
import http from "node:http";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { readFileSync } from "node:fs";
import { spawn, execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";

// service/model.ts
var isPort = (value) => Number.isInteger(value) && Number(value) > 0 && Number(value) <= 65535;
function parseTunnel(value) {
  if (!value || typeof value !== "object")
    throw new Error("Invalid tunnel.");
  const t = value;
  if (typeof t.name !== "string" || !t.name.trim() || t.name.length > 80 || /[\r\n]/.test(t.name))
    throw new Error("Enter a name (up to 80 characters).");
  if (t.provider !== undefined && t.provider !== "opentunnel")
    throw new Error("Choose a provider.");
  if (!isPort(t.port))
    throw new Error("Enter a port between 1 and 65535.");
  if (t.hostname)
    throw new Error("OpenTunnel does not support custom hostnames.");
  if (typeof t.keepRunning !== "boolean")
    throw new Error("Invalid lifecycle setting.");
  return {
    id: typeof t.id === "string" ? t.id : "",
    name: t.name.trim(),
    provider: "opentunnel",
    port: t.port,
    keepRunning: t.keepRunning
  };
}
function commandFor(t) {
  return ["opentunnel", "--profile", t.providerId, "serve"];
}
function redact(text) {
  return text.replace(/\x1b\[[\d;]*m/g, "").replace(/(?:https?:\/\/)?(?:localhost|127\.0\.0\.1):\d+/gi, "[local service]").replace(/(token|secret|authorization|password)\s*[:=]\s*[^\s,]+/gi, "$1: [hidden]").slice(-6000);
}

// service/opentunnel.ts
function shouldAbortStart(guard) {
  return guard.stopping || guard.currentGeneration !== guard.generation || !guard.present;
}
function cmdlineMatchesProvider(cmdline) {
  return cmdline.includes("opentunnel");
}
function isProfile(value) {
  return typeof value === "string" && /^[a-z0-9-]{1,63}$/.test(value);
}
function profileFor(name, id) {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 20).replace(/-+$/g, "");
  const hex = id.toLowerCase().replace(/[^0-9a-f]/g, "").slice(0, 8).padEnd(8, "0");
  return `oc-${slug || "tunnel"}-${hex}`;
}
function parseVersion(output) {
  const match = output.match(/\bv?(\d+)\.(\d+)(?:\.(\d+))?\b/);
  if (!match)
    return null;
  const [, major, minor, patch] = match;
  if (major === undefined || minor === undefined)
    return null;
  return { major: Number(major), minor: Number(minor), patch: Number(patch ?? 0) };
}
function routeAddArgs(version, profile, routeName, target) {
  const modern = version !== null && (version.major > 0 || version.minor >= 5);
  return [
    "--profile",
    profile,
    "route",
    "add",
    ...modern ? [target, "--name", routeName] : [routeName, target]
  ];
}
function parseStatus(output) {
  const clean = output.replace(/\x1b\[[\d;]*m/g, "");
  const lines = clean.split(/\r?\n/).map((line) => line.trim());
  const field = (label) => {
    const line = lines.find((item) => item.toLowerCase().startsWith(label.toLowerCase()));
    return line?.slice(label.length).trim() || undefined;
  };
  const hostname = field("Hostname:");
  const tunnelId = field("Tunnel ID:");
  const waitingCertificate = lines.some((line) => /^status:\s*waiting for certificate verification\b/i.test(line));
  const noTunnel = lines.some((line) => /^no tunnel exists\b/i.test(line));
  const routes = [];
  for (const line of lines) {
    const match = line.match(/^(.+?)\s+(?:→|->)\s+(.+)$/);
    if (!match)
      continue;
    const [, publicHost, target] = match;
    if (publicHost?.trim() && target?.trim())
      routes.push({ publicHost: publicHost.trim(), target: target.trim() });
  }
  const serviceText = lines.find((line) => /^service:/i.test(line))?.replace(/^service:\s*/i, "") || "";
  const pidMatch = serviceText.match(/\bpid\s*:?\s*(\d+)/i);
  const phaseMatch = serviceText.match(/\bphase\s*:?\s*([\w-]+)/i);
  const serviceRunning = Boolean(pidMatch) || /^(running|connected|waiting|provisioning|resuming)\b/i.test(serviceText) && !/^stopped\b/i.test(serviceText);
  return {
    ...hostname ? { hostname } : {},
    ...tunnelId ? { tunnelId } : {},
    waitingCertificate,
    noTunnel,
    service: {
      running: serviceRunning,
      ...pidMatch?.[1] ? { pid: Number(pidMatch[1]) } : {},
      ...phaseMatch?.[1] ? { phase: phaseMatch[1] } : {},
      ...field("Last error:") ? { lastError: field("Last error:") } : {}
    },
    routes
  };
}
function publicUrl(routeName, hostname) {
  if (!hostname || !routeName.trim())
    return;
  return routeName === "@" ? `https://${hostname}` : `https://${routeName}.${hostname}`;
}
function urlFromStatus(status) {
  return publicUrl("@", status.hostname || "");
}
function routeTargetMatches(status, routeName, port) {
  if (!status.hostname)
    return false;
  const expectedHost = (routeName === "@" ? status.hostname : `${routeName}.${status.hostname}`).toLowerCase();
  const expectedTarget = `127.0.0.1:${port}`;
  return status.routes.some((route) => {
    const host = route.publicHost.toLowerCase();
    const hostMatches = routeName === "@" ? host === expectedHost || host === "@" : host === expectedHost || host === routeName.toLowerCase();
    const target = route.target.replace(/^https?:\/\//i, "").replace(/\/$/, "");
    return hostMatches && target === expectedTarget;
  });
}

// service/main.ts
var exec = promisify(execFile);
var dataDir = process.env.OPENCHAMBER_SERVICE_DATA_DIR || path.join(os.homedir(), ".local", "share", "openchamber-opentunnels");
var statePath = path.join(dataDir, "tunnels.json");
var token = process.env.OPENCHAMBER_SERVICE_TOKEN;
var processes = new Map;
var bootstraps = new Map;
var starting = new Set;
var stopping = new Set;
var generations = new Map;
var logBuffers = new Map;
var tunnels = [];
var queue = Promise.resolve();
function childEnv() {
  const env = { ...process.env };
  delete env.OPENCHAMBER_SERVICE_TOKEN;
  return env;
}
function locked(fn) {
  const next = queue.then(fn);
  queue = next.then(() => {
    return;
  }, () => {
    return;
  });
  return next;
}
var sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function save() {
  await fs.mkdir(dataDir, { recursive: true, mode: 448 });
  await fs.writeFile(statePath + ".tmp", JSON.stringify(tunnels, null, 2), { mode: 384 });
  await fs.rename(statePath + ".tmp", statePath);
}
async function load() {
  starting.clear();
  stopping.clear();
  generations.clear();
  bootstraps.clear();
  try {
    tunnels = JSON.parse(await fs.readFile(statePath, "utf8"));
    if (!Array.isArray(tunnels))
      tunnels = [];
    for (const t of tunnels) {
      if (t.pid && !running(t)) {
        delete t.pid;
        delete t.startedAt;
      }
    }
    await save();
  } catch (error) {
    if (error.code !== "ENOENT")
      throw error;
  }
}
function alive(pid) {
  if (!pid || !Number.isInteger(pid))
    return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
function signalsOwnProcess(t, pid) {
  if (!alive(pid))
    return false;
  if (process.platform !== "linux")
    return true;
  try {
    return cmdlineMatchesProvider(readFileSync(`/proc/${pid}/cmdline`, "utf8"));
  } catch {
    return false;
  }
}
function running(t) {
  return signalsOwnProcess(t, t.pid);
}
async function run(bin, args, timeout = 15000) {
  try {
    const { stdout, stderr } = await exec(bin, args, { timeout, maxBuffer: 512000, env: childEnv() });
    return String(stdout || stderr);
  } catch (error) {
    const e = error;
    if (e.code === "ENOENT")
      throw new Error(`${bin} is not installed or not on PATH.`);
    throw new Error(redact(e.stderr || e.message));
  }
}
async function cliStatus() {
  try {
    await run("opentunnel", ["--version"], 4000);
    return true;
  } catch {
    return false;
  }
}
async function providerStatus() {
  const cli = await cliStatus();
  return {
    platform: process.platform,
    providers: { opentunnel: { cli } }
  };
}
function record(t, chunk) {
  logBuffers.set(t.id, ((logBuffers.get(t.id) || "") + chunk).slice(-12000));
}
function attachChild(t, child, gen) {
  let done = false;
  let resolveStartup;
  let rejectStartup;
  const startup = new Promise((resolve, reject) => {
    resolveStartup = resolve;
    rejectStartup = reject;
  });
  const timer = setTimeout(() => {
    if (!done) {
      done = true;
      resolveStartup();
    }
  }, 1e4);
  const finishStartup = (err) => {
    if (done)
      return;
    done = true;
    clearTimeout(timer);
    if (err)
      rejectStartup(err);
    else
      resolveStartup();
  };
  const onChunk = (chunk) => record(t, chunk.toString());
  child.stdout?.on("data", onChunk);
  child.stderr?.on("data", onChunk);
  child.on("error", (error) => {
    if (!aborted(t, gen)) {
      t.error = error.message;
      delete t.pid;
    }
    if (processes.get(t.id) === child)
      processes.delete(t.id);
    locked(save);
    finishStartup(error);
  });
  child.on("exit", (code) => {
    if (t.pid === child.pid) {
      delete t.pid;
      delete t.startedAt;
      if (code && !aborted(t, gen))
        t.error = `Tunnel exited with code ${code}. ${redact(logBuffers.get(t.id) || "").slice(-500)}`;
      locked(save);
    }
    if (processes.get(t.id) === child)
      processes.delete(t.id);
    finishStartup(new Error(t.error || "Tunnel exited right after starting."));
  });
  return startup;
}
async function openTunnelStatus(profile) {
  return parseStatus(await run("opentunnel", ["--profile", profile, "status"], 1e4));
}
function aborted(t, gen) {
  return shouldAbortStart({
    stopping: stopping.has(t.id),
    currentGeneration: generations.get(t.id),
    generation: gen,
    present: tunnels.includes(t)
  });
}
function bootstrapRoute(t, profile, version, target, state) {
  const child = spawn("opentunnel", routeAddArgs(version, profile, "@", target), {
    stdio: ["ignore", "pipe", "pipe"],
    env: childEnv()
  });
  state.bootstrap = child;
  bootstraps.set(t.id, child);
  const forget = () => {
    if (bootstraps.get(t.id) === child)
      bootstraps.delete(t.id);
  };
  const onChunk = (chunk) => record(t, chunk.toString());
  child.stdout?.on("data", onChunk);
  child.stderr?.on("data", onChunk);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      forget();
      try {
        child.kill("SIGKILL");
      } catch {}
      reject(new Error("OpenTunnel route setup timed out. Check the logs for details."));
    }, 300000);
    child.on("error", (error) => {
      clearTimeout(timer);
      forget();
      reject(error);
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      forget();
      if (code === 0)
        resolve();
      else
        reject(new Error(`OpenTunnel route setup exited with code ${code}. ${redact(logBuffers.get(t.id) || "").slice(-500)}`));
    });
  });
}
async function awaitCertificate(t, gen, profile, initial) {
  const deadline = Date.now() + 300000;
  let status = initial;
  while (status.waitingCertificate && Date.now() < deadline) {
    if (aborted(t, gen))
      return;
    await sleep(2000);
    if (aborted(t, gen))
      return;
    status = await openTunnelStatus(profile);
  }
  if (aborted(t, gen))
    return;
  if (status.waitingCertificate) {
    const message = "OpenTunnel certificate verification is still pending. Check the logs and try again.";
    t.error = message;
    await locked(save);
    if (aborted(t, gen) && t.error === message) {
      delete t.error;
      locked(save);
    }
    return;
  }
  return status;
}
async function waitForRunning(t, gen, profile, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (aborted(t, gen))
      return;
    try {
      if ((await openTunnelStatus(profile)).service.running && !aborted(t, gen))
        return;
    } catch {}
    if (aborted(t, gen))
      return;
    await sleep(500);
  }
}
function abandonServe(t, child) {
  try {
    child.kill("SIGTERM");
  } catch {}
  if (processes.get(t.id) === child)
    processes.delete(t.id);
  if (t.pid === child.pid) {
    delete t.pid;
    delete t.startedAt;
  }
  locked(save);
}
async function startOpenTunnel(t, gen, state) {
  if (aborted(t, gen))
    return;
  if (process.platform !== "linux" && process.platform !== "darwin") {
    throw new Error("OpenTunnel is only supported on Linux and macOS.");
  }
  if (!t.providerId || !isProfile(t.providerId)) {
    t.providerId = profileFor(t.name, t.id);
    await locked(save);
    if (aborted(t, gen))
      return;
  }
  const profile = t.providerId;
  logBuffers.set(t.id, "");
  record(t, `Starting OpenTunnel...
`);
  delete t.error;
  const version = parseVersion(await run("opentunnel", ["--version"], 4000));
  if (aborted(t, gen))
    return;
  let status = await openTunnelStatus(profile);
  if (aborted(t, gen))
    return;
  if (status.noTunnel || !routeTargetMatches(status, "@", t.port)) {
    if (aborted(t, gen))
      return;
    record(t, `Creating tunnel and route for port ${t.port}...
`);
    await bootstrapRoute(t, profile, version, `127.0.0.1:${t.port}`, state);
    if (aborted(t, gen))
      return;
    status = await openTunnelStatus(profile);
    if (aborted(t, gen))
      return;
  }
  if (status.waitingCertificate) {
    const ready = await awaitCertificate(t, gen, profile, status);
    if (aborted(t, gen) || !ready)
      return;
    status = ready;
  }
  const url = urlFromStatus(status);
  if (!url)
    throw new Error("OpenTunnel did not report a public URL. Check the logs for details.");
  if (aborted(t, gen))
    return;
  t.url = url;
  await locked(save);
  if (aborted(t, gen))
    return;
  try {
    await run("opentunnel", ["--profile", profile, "down"], 15000);
  } catch {}
  if (aborted(t, gen))
    return;
  const [bin = "", ...args] = commandFor(t);
  record(t, `Starting foreground service...
`);
  const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"], env: childEnv(), detached: t.keepRunning });
  processes.set(t.id, child);
  const startup = attachChild(t, child, gen);
  startup.catch(() => {
    return;
  });
  if (!child.pid) {
    if (processes.get(t.id) === child)
      processes.delete(t.id);
    if (aborted(t, gen))
      return;
    throw new Error("Could not launch the tunnel CLI.");
  }
  t.pid = child.pid;
  t.startedAt = new Date().toISOString();
  await locked(save);
  if (aborted(t, gen)) {
    abandonServe(t, child);
    return;
  }
  await Promise.race([startup, waitForRunning(t, gen, profile, 1e4)]);
  if (aborted(t, gen)) {
    abandonServe(t, child);
    return;
  }
  if (t.keepRunning && running(t))
    child.unref();
}
function beginStart(t) {
  if (running(t))
    throw new Error("This tunnel is already running.");
  if (starting.has(t.id))
    return { tunnel: { ...t, starting: true } };
  const gen = (generations.get(t.id) || 0) + 1;
  generations.set(t.id, gen);
  starting.add(t.id);
  delete t.error;
  locked(save);
  const state = {};
  (async () => {
    try {
      await startOpenTunnel(t, gen, state);
    } catch (error) {
      if (!aborted(t, gen))
        t.error = redact(error.message || String(error));
    } finally {
      if (state.bootstrap && bootstraps.get(t.id) === state.bootstrap)
        bootstraps.delete(t.id);
      if (generations.get(t.id) === gen)
        starting.delete(t.id);
      try {
        await locked(save);
      } catch {}
    }
  })();
  return { tunnel: { ...t, starting: true } };
}
async function stop(t) {
  generations.set(t.id, (generations.get(t.id) || 0) + 1);
  stopping.add(t.id);
  try {
    const bootstrap = bootstraps.get(t.id);
    if (bootstrap) {
      try {
        bootstrap.kill("SIGTERM");
      } catch {}
      bootstraps.delete(t.id);
    }
    const child = processes.get(t.id);
    const pid = child?.pid || t.pid;
    if (pid && signalsOwnProcess(t, pid)) {
      try {
        process.kill(pid, "SIGTERM");
      } catch (error) {
        if (error.code !== "ESRCH")
          throw error;
      }
      const deadline = Date.now() + 5000;
      while (signalsOwnProcess(t, pid) && Date.now() < deadline)
        await sleep(100);
      if (signalsOwnProcess(t, pid)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
    }
    processes.delete(t.id);
    if (t.providerId) {
      try {
        await run("opentunnel", ["--profile", t.providerId, "down"], 15000);
      } catch {}
    }
    delete t.pid;
    delete t.startedAt;
    starting.delete(t.id);
    await save();
  } finally {
    stopping.delete(t.id);
  }
}
function get(id) {
  const t = tunnels.find((item) => item.id === id);
  if (!t)
    throw new Error("Tunnel not found. Refresh the list.");
  return t;
}
async function route(method, pathname, body) {
  if (method === "GET" && pathname === "/health")
    return { ok: true };
  if (method === "GET" && pathname === "/tunnels") {
    const status = await providerStatus();
    return {
      tunnels: tunnels.map((t) => ({ ...t, pid: running(t) ? t.pid : undefined, starting: starting.has(t.id) })),
      platform: status.platform,
      providers: status.providers
    };
  }
  if (method === "GET" && pathname === "/status") {
    const rows = tunnels.slice(0, 15).map((t) => {
      const isRunning = running(t);
      const isStarting = starting.has(t.id);
      const state = isStarting ? "Starting" : stopping.has(t.id) ? "Stopping" : isRunning ? "Running" : "Stopped";
      return {
        kind: "line",
        id: t.id,
        label: t.name,
        dot: isRunning && !isStarting ? "success" : t.error && !isStarting ? "error" : "muted",
        starting: isStarting,
        value: `${state} · ${t.port}${t.url ? " · " + t.url : ""}`,
        actions: [{
          kind: "button",
          id: t.id,
          label: isRunning ? "Stop" : "Start",
          variant: "outline",
          ...isRunning ? {} : { confirm: "This tunnel is public. Anyone with the URL can reach it." }
        }]
      };
    });
    return { rows: rows.length ? rows : [{ kind: "note", id: "empty", text: "No tunnels yet. Open OpenTunnel to create one." }] };
  }
  if (method === "POST" && pathname === "/status") {
    const t = get(typeof body.id === "string" ? body.id : typeof body.value === "string" && tunnels.some((item) => item.id === body.value) ? body.value : body.id);
    const requested = [body.value, body.action].find((value) => value === "start" || value === "stop");
    const action = requested || (running(t) ? "stop" : "start");
    if (action === "stop")
      await stop(t);
    else if (action === "start")
      return beginStart(t);
    else
      throw new Error("Unknown action.");
    return { ok: true };
  }
  if (method === "POST" && pathname === "/tunnels") {
    const t = parseTunnel(body);
    t.id = randomUUID();
    t.providerId = profileFor(t.name, t.id);
    tunnels.push(t);
    await save();
    return { tunnel: t };
  }
  if (method === "PUT" && pathname === "/tunnels") {
    const old = get(body.id);
    if (running(old))
      throw new Error("Stop the tunnel before editing it.");
    if (starting.has(old.id))
      throw new Error("Cancel the start before editing.");
    const changed = parseTunnel(body);
    if (!old.providerId)
      old.providerId = profileFor(old.name, old.id);
    Object.assign(old, { name: changed.name, port: changed.port, keepRunning: changed.keepRunning });
    await save();
    return { tunnel: old };
  }
  if (method === "DELETE" && pathname === "/tunnels") {
    const t = get(body.id);
    await stop(t);
    tunnels = tunnels.filter((item) => item.id !== t.id);
    await save();
    return { ok: true, note: "Local entry removed. The provider tunnel was not deleted." };
  }
  if (method === "POST" && (pathname === "/start" || pathname === "/stop")) {
    const t = get(body.id);
    if (pathname === "/start")
      return beginStart(t);
    await stop(t);
    return { tunnel: t };
  }
  if (method === "GET" && pathname === "/logs") {
    const t = get(body.id);
    return { output: redact(logBuffers.get(t.id) || ""), lastError: t.error || "" };
  }
  return null;
}
await load();
http.createServer((req, res) => {
  if (!token || req.headers.authorization !== `Bearer ${token}`) {
    res.writeHead(401).end();
    return;
  }
  const url = new URL(req.url || "/", "http://127.0.0.1");
  let input = "";
  req.on("data", (chunk) => {
    input += chunk;
    if (input.length > 16384)
      req.destroy();
  });
  req.on("end", () => {
    let body;
    try {
      body = input ? JSON.parse(input) : {};
    } catch {
      res.writeHead(400).end('{"error":"Invalid JSON."}');
      return;
    }
    if (req.method === "GET" && url.searchParams.has("id"))
      body.id = url.searchParams.get("id");
    locked(() => route(req.method || "GET", url.pathname, body)).then((answer) => {
      res.writeHead(answer ? 200 : 404, { "Content-Type": "application/json" }).end(JSON.stringify(answer || { error: "Not found." }));
    }, (error) => {
      res.writeHead(400, { "Content-Type": "application/json" }).end(JSON.stringify({ error: redact(error.message) }));
    });
  });
}).listen(Number(process.env.OPENCHAMBER_SERVICE_PORT), "127.0.0.1");
process.on("SIGTERM", () => {
  for (const t of tunnels) {
    if (t.keepRunning)
      continue;
    const child = processes.get(t.id);
    const pid = child?.pid || t.pid;
    if (pid && signalsOwnProcess(t, pid)) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {}
    }
    if (t.providerId) {
      try {
        spawnSync("opentunnel", ["--profile", t.providerId, "down"], { timeout: 5000, env: childEnv(), stdio: "ignore" });
      } catch {}
    }
  }
  process.exit(0);
});
