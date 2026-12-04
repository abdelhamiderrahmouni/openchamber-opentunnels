import { connectHost } from '@openchamber/sdk';
import {
  applyHostReady,
  mountBadge,
  mountBanner,
  mountButton,
  mountEmpty,
  mountSpinner,
  mountSwitch,
  mountTabs,
  mountTextField,
} from '@openchamber/sdk/ui';

type Provider = 'opentunnel';
type SetupOs = 'linux' | 'darwin' | 'win32';
type Tunnel = {
  id: string;
  name: string;
  provider: Provider;
  port: number;
  keepRunning: boolean;
  providerId?: string;
  pid?: number;
  url?: string;
  error?: string;
  starting?: boolean;
};
type ProviderStatus = {
  opentunnel: { cli: boolean };
};
type PendingOp =
  | { kind: 'start' | 'stop' | 'remove' | 'logs'; id: string }
  | { kind: 'recheck' | 'save' | 'refresh' };

const OS_LABEL: Record<SetupOs, string> = {
  linux: 'Linux',
  darwin: 'macOS',
  win32: 'Windows',
};

const CLI_GUIDES: Record<'opentunnel', {
  bin: string;
  docsUrl: string;
  releasesUrl: string;
  steps: Record<SetupOs, { command?: string; note: string }>;
}> = {
  opentunnel: {
    bin: 'opentunnel',
    docsUrl: 'https://github.com/anomalyco/opentunnel',
    releasesUrl: 'https://github.com/anomalyco/opentunnel/releases',
    steps: {
      linux: {
        command: 'curl -fsSL https://opentunnel.xyz/install | sh',
        note: 'Run on the OpenChamber server. The installer puts opentunnel in ~/.local/bin; restart OpenChamber if PATH needs to be refreshed.',
      },
      darwin: {
        command: 'brew install anomalyco/tap/opentunnel',
        note: 'Install with Homebrew on the OpenChamber server macOS machine.',
      },
      win32: {
        note: 'OpenTunnel supports Linux and macOS servers only; Windows is not supported.',
      },
    },
  },
};

const host = connectHost();
const root = document.querySelector<HTMLElement>('#root')!;

const form = {
  name: '',
  port: '3000',
  publicConfirmed: false,
  keepRunning: false,
};

let tunnels: Tunnel[] = [];
let providers: ProviderStatus = { opentunnel: { cli: false } };
let serverPlatform: SetupOs = 'linux';
const setupOsByProvider: Record<'opentunnel', SetupOs | null> = { opentunnel: null };
let tab: 'tunnels' | 'accounts' = 'tunnels';
let view: 'list' | 'form' = 'list';
let editing: string | null = null;
let confirmAction: { id: string; kind: 'remove' } | null = null;
let logsById: Record<string, string> = {};
let error = '';
let notice = '';
let busy = false;
let pending: PendingOp | null = null;
let ready = false;
let urlTimer: ReturnType<typeof setTimeout> | undefined;
let startTimer: ReturnType<typeof setTimeout> | undefined;
let noticeTimer: ReturnType<typeof setTimeout> | undefined;
let logsTimer: ReturnType<typeof setTimeout> | undefined;
let logsPolling = false;
const logsRequestSeq = new Map<string, number>();
let saveTimer: ReturnType<typeof setTimeout> | undefined;
let urlPolls = 0;
let startPolls = 0;
let formError = '';
let formSuccess = '';
let formInvalid: '' | 'name' | 'port' | 'confirm' = '';
let justSaved = false;
const START_POLL_INTERVAL = 2000;
const START_POLL_LIMIT = 150; // ~5 minutes while a tunnel is starting
const LOGS_POLL_INTERVAL = 2000;
const SVG_NS = 'http://www.w3.org/2000/svg';

function el(parent: HTMLElement, className = '', tag: keyof HTMLElementTagNameMap = 'div') {
  const node = document.createElement(tag);
  if (className) node.className = className;
  parent.append(node);
  return node;
}

function text(parent: HTMLElement, content: string, className = '', tag: keyof HTMLElementTagNameMap = 'div') {
  const node = el(parent, className, tag);
  node.textContent = content;
  return node;
}

function svgNode<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string>): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, tag) as SVGElementTagNameMap[K];
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
  return node;
}

function strokeIcon(paths: string[], size = 14): SVGSVGElement {
  const svg = svgNode('svg', {
    width: String(size),
    height: String(size),
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '1.8',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
  });
  for (const d of paths) svg.append(svgNode('path', { d }));
  return svg;
}

function brandMark(): SVGSVGElement {
  const svg = svgNode('svg', {
    width: '20',
    height: '20',
    viewBox: '0 0 24 24',
    fill: 'none',
    'aria-hidden': 'true',
  });
  svg.append(svgNode('path', {
    d: 'M4 18V11a8 8 0 0 1 16 0v7h-4v-7a4 4 0 0 0-8 0v7H4Z',
    fill: 'currentColor',
  }));
  svg.append(svgNode('path', {
    d: 'm11 16-1 5m3-5 1 5',
    stroke: 'currentColor',
    'stroke-width': '1.8',
    'stroke-linecap': 'round',
  }));
  return svg;
}

function isPending(kind: PendingOp['kind'], id?: string): boolean {
  if (!pending || pending.kind !== kind) return false;
  if (id === undefined) return true;
  return 'id' in pending && pending.id === id;
}

function logLineCount(value: string | undefined): number {
  if (!value) return 0;
  return value.split(/\r?\n/).filter((line) => line.trim().length > 0).length;
}

function clearNotice() {
  clearTimeout(noticeTimer);
  notice = '';
}

function showToast(message: string, kind: 'success' | 'info' = 'success') {
  clearNotice();
  void host.toast({ kind, message }).catch(() => {
    notice = message;
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => {
      notice = '';
      render();
    }, 3500);
    render();
  });
}

function btn(
  parent: HTMLElement,
  label: string,
  onClick: () => void,
  variant: 'default' | 'secondary' | 'outline' | 'ghost' | 'destructive' = 'outline',
  size: 'default' | 'sm' | 'xs' = 'sm',
  disabled = false,
  loading = false,
  ignoreBusy = false,
) {
  return mountButton(el(parent), {
    label,
    onClick,
    variant,
    size,
    disabled: (!ignoreBusy && busy && !loading) || disabled,
    loading,
  });
}

function refreshButton(parent: HTMLElement) {
  const refreshing = isPending('refresh');
  const node = document.createElement('button');
  node.type = 'button';
  node.className = 'icon-btn refresh-btn';
  node.title = 'Refresh tunnels';
  node.setAttribute('aria-label', 'Refresh tunnels');
  node.disabled = busy || refreshing;
  if (refreshing) {
    const spinner = el(node, 'icon-spinner', 'span');
    spinner.setAttribute('aria-hidden', 'true');
  } else {
    node.append(strokeIcon(['M20 11a8 8 0 1 0-.6 4', 'M20 4v7h-7']));
  }
  node.addEventListener('click', () => { void refresh({ manual: true }); });
  parent.append(node);
  return node;
}

function trashButton(
  parent: HTMLElement,
  label: string,
  onClick: () => void,
  disabled = false,
  loading = false,
) {
  const node = document.createElement('button');
  node.type = 'button';
  node.className = 'icon-btn danger';
  node.title = label;
  node.setAttribute('aria-label', label);
  node.disabled = (busy && !loading) || disabled || loading;

  if (loading) {
    mountSpinner(node, { size: 'sm' });
  } else {
    node.append(strokeIcon(['M3 6h18', 'M8 6V4h8v2', 'M19 6l-1 14H6L5 6', 'M10 11v6', 'M14 11v6']));
  }
  node.addEventListener('click', onClick);
  parent.append(node);
  return node;
}

function clearFormFlash() {
  if (saveTimer !== undefined) {
    clearTimeout(saveTimer);
    saveTimer = undefined;
  }
  justSaved = false;
  formSuccess = '';
}

function resetForm(preset?: Tunnel) {
  form.name = preset?.name ?? '';
  form.port = preset ? String(preset.port) : '3000';
  form.publicConfirmed = Boolean(preset); // An existing entry was confirmed at creation.
  form.keepRunning = preset?.keepRunning ?? false;
  editing = preset?.id ?? null;
  formError = '';
  formSuccess = '';
  formInvalid = '';
}

function openCreate() {
  error = '';
  clearNotice();
  clearFormFlash();
  resetForm();
  tab = 'tunnels';
  view = 'form';
  render();
}

function openEdit(t: Tunnel) {
  error = '';
  clearNotice();
  clearFormFlash();
  resetForm(t);
  tab = 'tunnels';
  view = 'form';
  render();
}

function closeForm() {
  editing = null;
  view = 'list';
  error = '';
  formError = '';
  formInvalid = '';
  clearFormFlash();
  render();
}

function switchView(next: 'tunnels' | 'accounts') {
  tab = next;
  view = 'list';
  error = '';
  formError = '';
  formInvalid = '';
  clearNotice();
  clearFormFlash();
  render();
}

async function request(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body?: object) {
  const result = await host.serviceRequest({ method, path, ...(body ? { body: JSON.stringify(body) } : {}) });
  let data: any;
  try {
    data = result.body ? JSON.parse(result.body) : {};
  } catch {
    throw new Error(`The tunnel service returned invalid JSON for ${path}.`);
  }
  if (result.status >= 400 || data?.error) throw new Error(data?.error || `Request failed (${result.status}).`);
  return data;
}

function normalizeProviders(data: any): ProviderStatus {
  return { opentunnel: data?.providers?.opentunnel ?? { cli: false } };
}

function scheduleUrlWatch() {
  clearTimeout(urlTimer);
  const waitingForUrl = tunnels.some((t) => Boolean(t.pid) && !t.url);
  if (!waitingForUrl || urlPolls >= 8) return;
  urlTimer = setTimeout(() => {
    urlPolls += 1;
    void refresh({ quiet: true });
  }, 1500);
}

function scheduleStartWatch() {
  clearTimeout(startTimer);
  const waitingForStart = tunnels.some((t) => t.starting === true || (Boolean(t.pid) && !t.url));
  if (!waitingForStart) {
    startPolls = 0;
    return;
  }
  if (startPolls >= START_POLL_LIMIT) return;
  startTimer = setTimeout(() => {
    startPolls += 1;
    void refresh({ quiet: true });
  }, START_POLL_INTERVAL);
}

function normalizePlatform(value: unknown): SetupOs {
  if (value === 'darwin' || value === 'win32' || value === 'linux') return value;
  return serverPlatform;
}

async function refresh(options?: { quiet?: boolean; manual?: boolean }) {
  if (options?.manual) {
    busy = true;
    pending = { kind: 'refresh' };
    render();
  }
  try {
    const data = await request('GET', '/tunnels');
    if (!Array.isArray(data.tunnels)) throw new Error('Tunnel service returned an incomplete list.');
    const nextProviders = normalizeProviders(data);
    const nextPlatform = normalizePlatform(data.platform);
    const prevSnapshot = JSON.stringify({ tunnels, providers, serverPlatform });
    tunnels = data.tunnels;
    const liveIds = new Set(tunnels.map((t) => t.id));
    for (const id of Object.keys(logsById)) {
      if (!liveIds.has(id)) {
        delete logsById[id];
        logsRequestSeq.delete(id);
      }
    }
    providers = nextProviders;
    serverPlatform = nextPlatform;
    if (!options?.quiet) error = '';
    if (!options?.quiet || prevSnapshot !== JSON.stringify({ tunnels, providers, serverPlatform })) {
      render();
    }
    scheduleUrlWatch();
    scheduleStartWatch();
  } catch (e) {
    if (!options?.quiet) {
      error = (e as Error).message;
      render();
    }
  } finally {
    if (options?.manual) {
      busy = false;
      pending = null;
      render();
    }
  }
}

async function recheckCli() {
  busy = true;
  pending = { kind: 'recheck' };
  error = '';
  clearNotice();
  render();
  try {
    await refresh();
    const bin = CLI_GUIDES.opentunnel.bin;
    if (providers.opentunnel.cli) {
      showToast(`${bin} detected on PATH.`);
    } else {
      showToast(`${bin} still not found on PATH. Restart OpenChamber if you updated PATH.`, 'info');
    }
  } catch (e) {
    error = (e as Error).message;
  } finally {
    busy = false;
    pending = null;
    render();
  }
}

async function act(
  op: PendingOp,
  method: 'POST' | 'PUT' | 'DELETE',
  path: string,
  body: object,
  success: string | ((data: any) => string),
  onDone?: () => void,
  options?: { skipRefresh?: boolean },
): Promise<any> {
  busy = true;
  pending = op;
  error = '';
  clearNotice();
  confirmAction = null;
  if (op.kind === 'save') {
    formError = '';
    formInvalid = '';
  }
  render();
  try {
    const data = await request(method, path, body);
    if (path === '/start') {
      urlPolls = 0;
      startPolls = 0;
    }
    onDone?.();
    if (!options?.skipRefresh) {
      await refresh();
    }
    if (success) {
      const message = typeof success === 'function' ? success(data) : success;
      if (message) showToast(message);
    }
    return data;
  } catch (e) {
    if (op.kind === 'save') {
      formError = (e as Error).message;
      formInvalid = '';
      formSuccess = '';
      justSaved = false;
      if (saveTimer !== undefined) {
        clearTimeout(saveTimer);
        saveTimer = undefined;
      }
    } else {
      error = (e as Error).message;
    }
    if (!options?.skipRefresh) {
      await refresh({ quiet: true });
    }
  } finally {
    busy = false;
    pending = null;
    render();
  }
}

async function copyText(value: string, label: string) {
  try {
    await host.writeClipboard(value);
    showToast(`${label} copied`);
  } catch {
    showToast(`${label}: ${value}`, 'info');
  }
}

async function loadLogs(id: string) {
  busy = true;
  pending = { kind: 'logs', id };
  error = '';
  clearNotice();
  const seq = (logsRequestSeq.get(id) ?? 0) + 1;
  logsRequestSeq.set(id, seq);
  render();
  try {
    const data = await request('GET', `/logs?id=${encodeURIComponent(id)}`);
    if ((logsRequestSeq.get(id) ?? 0) === seq) {
      logsById[id] = data.output || data.lastError || '';
    }
  } catch (e) {
    error = (e as Error).message;
  } finally {
    busy = false;
    pending = null;
    render();
  }
}

function scheduleLogsWatch() {
  const watching = tab === 'tunnels' && view === 'list' && Object.keys(logsById).length > 0;
  if (!watching) {
    if (logsTimer !== undefined) {
      clearTimeout(logsTimer);
      logsTimer = undefined;
    }
    return;
  }
  if (logsTimer !== undefined) return; // Already scheduled: never stack polls.
  if (logsPolling) return; // A poll already in flight; it schedules the next one.
  logsTimer = setTimeout(() => {
    logsTimer = undefined;
    void pollLogs();
  }, LOGS_POLL_INTERVAL);
}

async function pollLogs() {
  if (logsPolling) return;
  logsPolling = true;
  try {
    const ids = Object.keys(logsById);
    if (!ids.length) return;
    const updates = await Promise.all(ids.map(async (id) => {
      const seq = (logsRequestSeq.get(id) ?? 0) + 1;
      logsRequestSeq.set(id, seq);
      try {
        const data = await request('GET', `/logs?id=${encodeURIComponent(id)}`);
        return { id, seq, output: data.output || data.lastError || '' };
      } catch {
        return null; // Keep the last known text if a poll fails.
      }
    }));
    let changed = false;
    for (const update of updates) {
      if (!update) continue;
      if (logsById[update.id] === undefined) {
        // View closed (or tunnel removed) while fetching; drop the stale
        // sequence only when no newer request has taken it over.
        if ((logsRequestSeq.get(update.id) ?? 0) === update.seq) logsRequestSeq.delete(update.id);
        continue;
      }
      if ((logsRequestSeq.get(update.id) ?? 0) !== update.seq) continue; // A newer request won.
      if (logsById[update.id] !== update.output) {
        logsById[update.id] = update.output;
        changed = true;
      }
    }
    if (changed) render();
  } finally {
    logsPolling = false;
    scheduleLogsWatch();
  }
}

function statusCopy(): { label: string; tone: 'success' | 'error' } {
  if (serverPlatform === 'win32') return { label: 'Unsupported', tone: 'error' };
  if (!providers.opentunnel.cli) return { label: 'CLI missing', tone: 'error' };
  return { label: 'CLI Ready', tone: 'success' };
}

function renderHeader(target: HTMLElement) {
  const header = el(target, 'panel-head');
  const brand = el(header, 'brand');
  const mark = el(brand, 'brand-mark');
  mark.setAttribute('aria-hidden', 'true');
  mark.append(brandMark());
  const brandText = el(brand, 'brand-text');
  text(brandText, 'OpenTunnel', 'brand-name', 'span');
  text(brandText, 'Public URLs from this machine', 'brand-sub', 'span');

  const status = statusCopy();
  const pill = el(header, 'status-pill', 'button') as HTMLButtonElement;
  pill.type = 'button';
  pill.dataset.tone = status.tone;
  pill.title = status.tone === 'success'
    ? 'OpenTunnel CLI is ready. Open Accounts.'
    : 'OpenTunnel CLI needs attention. Open Accounts.';
  const dot = el(pill, 'status-dot', 'span');
  dot.setAttribute('aria-hidden', 'true');
  text(pill, status.label, 'status-pill-label', 'span');
  pill.addEventListener('click', () => switchView('accounts'));
}

function activeTabId(): 'tunnels' | 'new' | 'accounts' {
  if (view === 'form') return 'new';
  return tab === 'accounts' ? 'accounts' : 'tunnels';
}

function renderTabs(target: HTMLElement) {
  const wrap = el(target, 'panel-tabs');
  mountTabs(wrap, {
    trackBackground: true,
    activeId: activeTabId(),
    items: [
      { id: 'tunnels', label: 'Tunnels', count: tunnels.length },
      { id: 'new', label: 'New tunnel' },
      { id: 'accounts', label: 'Accounts' },
    ],
    onChange: (next) => {
      if (next === 'new') {
        openCreate();
        return;
      }
      switchView(next === 'accounts' ? 'accounts' : 'tunnels');
    },
  });
}

function renderToolbar(target: HTMLElement) {
  const bar = el(target, 'list-toolbar');
  text(bar, 'Your tunnels', 'toolbar-title', 'span');
  const actions = el(bar, 'toolbar-actions');
  refreshButton(actions);
  const blocked = !providers.opentunnel.cli || serverPlatform === 'win32';
  if (!tunnels.length && blocked) {
    btn(actions, 'Setup & accounts', () => switchView('accounts'), 'default', 'sm');
  } else {
    btn(actions, 'New tunnel', openCreate, 'default', 'sm');
  }
}

function markFieldInvalid(wrapper: HTMLElement, invalid: boolean) {
  const field = wrapper.querySelector<HTMLElement>('.oc-sdk-field');
  const input = wrapper.querySelector<HTMLElement>('.oc-sdk-input');
  if (field) field.dataset.invalid = invalid ? 'true' : 'false';
  if (input) input.setAttribute('aria-invalid', invalid ? 'true' : 'false');
}

function focusFormProblem() {
  if (formInvalid === 'confirm') {
    root.querySelector<HTMLElement>('.switch-card.is-invalid .oc-sdk-check')?.focus();
    return;
  }
  root.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
}

function tunnelState(t: Tunnel, removing: boolean, starting: boolean, stopping: boolean) {
  if (removing) return { label: 'Removing', tone: 'info' as const, inProgress: true };
  if (starting) return { label: 'Starting', tone: 'info' as const, inProgress: true };
  if (stopping) return { label: 'Stopping', tone: 'info' as const, inProgress: true };
  if (t.pid) return { label: 'Running', tone: 'success' as const, inProgress: false };
  if (t.error) return { label: 'Error', tone: 'error' as const, inProgress: false };
  return { label: 'Stopped', tone: 'neutral' as const, inProgress: false };
}

function renderTunnelCard(target: HTMLElement, t: Tunnel) {
  const logsVisible = logsById[t.id] !== undefined;
  const starting = Boolean(t.starting) || isPending('start', t.id);
  const stopping = isPending('stop', t.id);
  const removing = isPending('remove', t.id);
  const loadingLogs = isPending('logs', t.id);
  const resolvingUrl = Boolean(t.pid) && !t.url && urlPolls < 8;
  const missingCli = !providers.opentunnel.cli || serverPlatform === 'win32';
  const startMessage = (data: any, fallback: string) => (data?.tunnel?.starting
    ? 'OpenTunnel is starting. Certificate verification can take a few minutes.'
    : fallback);
  const state = tunnelState(t, removing, starting, stopping);

  const card = el(target, logsVisible ? 'card is-selected' : 'card');
  card.dataset.state = removing || starting || stopping ? 'starting' : t.pid ? 'running' : 'stopped';

  const head = el(card, 'card-head');
  const info = el(head, 'card-main');
  const titleRow = el(info, 'card-title');
  text(titleRow, t.name, 'card-name', 'span');
  text(titleRow, `:${t.port}`, 'port-chip', 'span');
  const pill = el(titleRow, 'state');
  pill.dataset.tone = state.tone;
  if (state.inProgress) {
    const spinner = el(pill, 'state-spinner', 'span');
    spinner.setAttribute('aria-hidden', 'true');
  }
  text(pill, state.label, 'state-label', 'span');

  const meta = el(info, 'meta');
  text(meta, 'Public', '', 'span');
  text(meta, 'HTTP', '', 'span');
  if (t.keepRunning) {
    const keep = text(meta, 'Keep running', '', 'span');
    keep.title = 'Stays up after OpenChamber exits.';
  }

  const headActions = el(head, 'actions');
  btn(
    headActions,
    t.starting ? 'Cancel start' : starting ? 'Starting…' : stopping ? 'Stopping…' : t.pid ? 'Stop' : 'Start',
    () => {
      if (t.starting) {
        void act({ kind: 'stop', id: t.id }, 'POST', '/stop', { id: t.id }, 'OpenTunnel start cancelled.');
        return;
      }
      void act(
        { kind: t.pid ? 'stop' : 'start', id: t.id },
        'POST',
        t.pid ? '/stop' : '/start',
        { id: t.id },
        t.pid ? 'Tunnel stopped.' : (data: any) => startMessage(data, 'Tunnel started.'),
      );
    },
    t.pid ? 'outline' : 'default',
    'sm',
    removing || (!t.pid && missingCli),
    !t.starting && (starting || stopping),
  );

  if (t.url) {
    const urlRow = el(card, 'url-row');
    const link = el(urlRow, 'url-link', 'button') as HTMLButtonElement;
    link.type = 'button';
    link.textContent = t.url;
    link.title = t.url;
    link.addEventListener('click', () => void host.openUrl(t.url!));
    btn(urlRow, 'Copy', () => void copyText(t.url!, 'Tunnel URL'), 'ghost', 'xs', false, false, true);
  } else if (resolvingUrl) {
    const row = el(card, 'resolving');
    mountSpinner(row, { size: 'sm' });
    text(row, 'Waiting for the public URL…', '', 'span');
  }

  if (starting) {
    const note = text(card, 'Certificate verification can take a few minutes. You can cancel this start.', 'note', 'div');
    note.setAttribute('role', 'status');
  }

  if (t.error && !t.pid) {
    text(card, t.error, 'error-note');
  } else if (!t.pid && missingCli) {
    const warn = el(card, 'cli-warning');
    text(warn, 'OpenTunnel needs the opentunnel CLI on a Linux or macOS server.', 'confirm-text');
    const warnActions = el(warn, 'actions');
    btn(warnActions, 'Install docs', () => void host.openUrl(CLI_GUIDES.opentunnel.docsUrl), 'ghost', 'xs', false, false, true);
    btn(warnActions, 'Setup', () => switchView('accounts'), 'outline', 'xs');
  }

  if (confirmAction?.id === t.id && confirmAction.kind === 'remove') {
    const strip = el(card, 'confirm-strip');
    text(strip, `Remove "${t.name}" locally? The provider tunnel is not deleted.`, 'confirm-text');
    const confirmActions = el(strip, 'actions');
    btn(
      confirmActions,
      removing ? 'Removing…' : 'Remove',
      () => void act({ kind: 'remove', id: t.id }, 'DELETE', '/tunnels', { id: t.id }, 'Local entry removed.', () => {
        delete logsById[t.id];
        logsRequestSeq.delete(t.id);
      }),
      'destructive',
      'xs',
      false,
      removing,
    );
    btn(confirmActions, 'Cancel', () => { confirmAction = null; render(); }, 'ghost', 'xs', removing);
  }

  const foot = el(card, 'card-foot');
  const footActions = el(foot, 'actions');
  const logsWrap = el(footActions);
  const logsButton = mountButton(logsWrap, {
    label: loadingLogs ? 'Loading…' : logsVisible ? 'Hide logs' : 'Logs',
    variant: 'ghost',
    size: 'xs',
    disabled: busy && !loadingLogs,
    loading: loadingLogs,
    onClick: () => {
      if (logsVisible) {
        delete logsById[t.id];
        logsRequestSeq.delete(t.id);
        render();
      } else {
        void loadLogs(t.id);
      }
    },
  });
  void logsButton;
  const logsNode = logsWrap.querySelector('button');
  if (logsNode) {
    logsNode.setAttribute('aria-expanded', String(logsVisible));
    if (logsVisible) logsNode.setAttribute('aria-controls', `logs-${t.id}`);
  }
  btn(footActions, 'Edit', () => openEdit(t), 'ghost', 'xs', Boolean(t.pid) || removing || t.starting === true);
  trashButton(
    foot,
    `Remove ${t.name} locally`,
    () => {
      confirmAction = confirmAction?.id === t.id && confirmAction.kind === 'remove'
        ? null
        : { id: t.id, kind: 'remove' };
      render();
    },
    starting || stopping,
    removing,
  );

  if (logsVisible) {
    const logs = el(card, 'logs');
    logs.id = `logs-${t.id}`;
    const logsHead = el(logs, 'logs-head');
    const logsTitle = el(logsHead, 'logs-title');
    const liveDot = el(logsTitle, 'live-dot', 'span');
    liveDot.setAttribute('aria-hidden', 'true');
    text(logsTitle, 'Logs · live', '', 'span');
    const count = logLineCount(logsById[t.id]);
    text(logsHead, `${count} ${count === 1 ? 'line' : 'lines'}`, 'logs-count', 'span');
    const body = el(logs, 'logs-body', 'pre');
    body.textContent = logsById[t.id] || 'No log output yet.';
    body.tabIndex = 0;
    body.setAttribute('aria-label', `Logs for ${t.name}`);
  }
}

function renderTunnelsTab(target: HTMLElement) {
  renderToolbar(target);

  if (!tunnels.length) {
    const blocked = !providers.opentunnel.cli || serverPlatform === 'win32';
    if (blocked) {
      mountEmpty(el(target), {
        title: !providers.opentunnel.cli ? 'Install OpenTunnel CLI to get started' : 'No tunnels yet',
        body: !providers.opentunnel.cli
          ? 'Install opentunnel on the OpenChamber server. Open Accounts for the install command and docs.'
          : 'OpenTunnel needs a Linux or macOS server. Open Accounts for details.',
        action: { label: 'Setup & accounts', onClick: () => switchView('accounts') },
      });
    } else {
      mountEmpty(el(target), {
        title: 'No tunnels yet',
        body: 'Create a public OpenTunnel URL for a local HTTP service.',
        action: { label: 'New tunnel', onClick: openCreate },
      });
    }
    return;
  }

  const list = el(target, 'stack');
  for (const t of tunnels) {
    renderTunnelCard(list, t);
  }
}

function renderAccountsTab(target: HTMLElement) {
  const stack = el(target, 'stack');
  const card = el(stack, 'card account-card');
  const ready = providers.opentunnel.cli && serverPlatform !== 'win32';
  const guide = CLI_GUIDES.opentunnel;
  const os = setupOsByProvider.opentunnel ?? serverPlatform;
  const step = guide.steps[os];

  const head = el(card, 'account-head');
  const titleWrap = el(head, 'account-title-wrap');
  text(titleWrap, 'OpenTunnel CLI', 'account-title', 'h2');
  const meta = el(titleWrap, 'meta');
  text(meta, 'Linux & macOS', '', 'span');
  text(meta, 'No account needed', '', 'span');
  mountBadge(el(head), {
    label: serverPlatform === 'win32' ? 'Unsupported' : ready ? 'Ready' : 'CLI missing',
    tone: ready ? 'success' : 'error',
  });

  text(
    card,
    serverPlatform === 'win32'
      ? 'OpenTunnel runs on Linux and macOS servers only. Windows servers are not supported.'
      : ready
        ? 'The CLI is installed on this server. Public URLs are unauthenticated; local targets must be HTTP.'
        : 'opentunnel was not found on PATH on the OpenChamber server. Install it, then re-check.',
    'account-meta',
  );

  const osRow = el(card, 'account-os');
  text(osRow, 'Install command', 'account-label', 'span');
  const osSwitch = el(osRow, 'os-switch');
  for (const key of ['linux', 'darwin', 'win32'] as const) {
    const osBtn = el(osSwitch, 'os-btn', 'button') as HTMLButtonElement;
    osBtn.type = 'button';
    osBtn.textContent = key === serverPlatform ? `${OS_LABEL[key]} (server)` : OS_LABEL[key];
    osBtn.setAttribute('aria-pressed', String(os === key));
    osBtn.addEventListener('click', () => {
      setupOsByProvider.opentunnel = key;
      render();
    });
  }

  const command = step.command;
  if (command) {
    const cmdRow = el(card, 'cmd-row');
    const code = text(cmdRow, command, 'cmd-text', 'code');
    code.setAttribute('aria-label', `${guide.bin} install command`);
    btn(cmdRow, 'Copy', () => void copyText(command, `${guide.bin} install command`), 'ghost', 'xs', false, false, true);
  }

  text(card, step.note, 'hint');
  text(card, 'The CLI creates a unique hostname on first start. No sign-in or token is required.', 'hint');

  const actions = el(card, 'actions account-actions');
  const rechecking = isPending('recheck');
  btn(
    actions,
    rechecking ? 'Checking…' : 'Re-check CLI',
    () => void recheckCli(),
    ready ? 'outline' : 'default',
    'sm',
    false,
    rechecking,
  );
  btn(actions, 'Install docs', () => void host.openUrl(guide.docsUrl), 'ghost', 'sm', false, false, true);
  btn(actions, 'Releases', () => void host.openUrl(guide.releasesUrl), 'ghost', 'xs', false, false, true);
}

function submitForm(blocked: boolean) {
  formError = '';
  formSuccess = '';
  formInvalid = '';
  const port = Number(form.port);
  if (!form.name.trim() || !Number.isInteger(port) || port < 1 || port > 65535) {
    formInvalid = !form.name.trim() ? 'name' : 'port';
    formError = 'Enter a tunnel name and a port between 1 and 65535.';
    render();
    focusFormProblem();
    return;
  }
  if (!form.publicConfirmed) {
    formInvalid = 'confirm';
    formError = 'Turn on "Confirm public exposure" to create a public tunnel.';
    render();
    focusFormProblem();
    return;
  }
  if (!editing && blocked) {
    formError = 'OpenTunnel is not available on this server yet. Open Accounts for setup.';
    render();
    return;
  }
  const payload = {
    ...(editing ? { id: editing } : {}),
    name: form.name.trim(),
    port,
    keepRunning: form.keepRunning,
  };
  void act(
    { kind: 'save' },
    editing ? 'PUT' : 'POST',
    '/tunnels',
    payload,
    editing ? 'Tunnel updated.' : 'Tunnel created.',
    () => {
      formSuccess = editing ? 'Tunnel updated.' : 'Tunnel created.';
      justSaved = true;
      if (saveTimer !== undefined) clearTimeout(saveTimer);
      saveTimer = setTimeout(() => {
        saveTimer = undefined;
        justSaved = false;
        formSuccess = '';
        editing = null;
        view = 'list';
        render();
      }, 900);
    },
  );
}

function renderFormView(target: HTMLElement) {
  const header = el(target, 'form-head');
  btn(header, 'Back', closeForm, 'ghost', 'sm');
  text(header, editing ? 'Edit tunnel' : 'New tunnel', 'form-title', 'h2');

  const card = el(target, 'card form-card');
  const blocked = !providers.opentunnel.cli || serverPlatform === 'win32';

  if (blocked) {
    mountBanner(el(card), {
      tone: 'warning',
      title: serverPlatform === 'win32' ? 'Linux or macOS server required' : 'opentunnel CLI not found',
      body: serverPlatform === 'win32'
        ? 'OpenTunnel cannot host a tunnel on a Windows server. Move the OpenChamber server to Linux or macOS.'
        : 'Install opentunnel on the OpenChamber server before starting this tunnel.',
      action: {
        label: serverPlatform === 'win32' ? 'Docs' : 'Setup & accounts',
        onClick: () => {
          if (serverPlatform === 'win32') {
            void host.openUrl(CLI_GUIDES.opentunnel.docsUrl);
          } else {
            switchView('accounts');
          }
        },
      },
    });
  }

  const nameWrap = el(card);
  mountTextField(nameWrap, {
    label: 'Name',
    value: form.name,
    placeholder: 'e.g. web-app',
    disabled: justSaved,
    onChange: (v) => {
      form.name = v;
      syncFormValidation();
    },
    helper: 'A short label for this tunnel.',
  });
  markFieldInvalid(nameWrap, formInvalid === 'name');

  const portWrap = el(card);
  mountTextField(portWrap, {
    label: 'Local port',
    value: form.port,
    placeholder: '3000',
    mono: true,
    disabled: justSaved,
    onChange: (v) => {
      form.port = v;
      syncFormValidation();
    },
    helper: 'OpenTunnel forwards plaintext HTTP to this port.',
  });
  const portInput = portWrap.querySelector('input');
  if (portInput) portInput.setAttribute('inputmode', 'numeric');
  markFieldInvalid(portWrap, formInvalid === 'port');

  const keepWrap = el(card, 'switch-card');
  const keepSwitch = mountSwitch(keepWrap, {
    label: 'Keep running after OpenChamber exits',
    checked: form.keepRunning,
    disabled: justSaved,
    onChange: (v) => {
      form.keepRunning = v;
      keepSwitch.update({ checked: v });
    },
    description: 'Off by default. Detaches the tunnel process in the background.',
  });

  const warning = el(card, 'warning-card');
  warning.setAttribute('role', 'note');
  warning.textContent = 'OpenTunnel URLs are public. Anyone with the URL can reach your local service. The unguessable hostname is not authentication.';

  const confirmWrap = el(card, 'switch-card');
  if (formInvalid === 'confirm') confirmWrap.classList.add('is-invalid');
  const confirmSwitch = mountSwitch(confirmWrap, {
    label: 'Confirm public exposure',
    checked: form.publicConfirmed,
    disabled: justSaved,
    onChange: (v) => {
      form.publicConfirmed = v;
      confirmSwitch.update({ checked: v });
    },
    description: 'Required to create a tunnel.',
  });

  const err = text(card, formError, 'form-error', 'p');
  err.setAttribute('role', 'alert');
  err.setAttribute('aria-live', 'assertive');

  function syncFormValidation() {
    if (formInvalid !== 'name' && formInvalid !== 'port') {
      markFieldInvalid(nameWrap, false);
      markFieldInvalid(portWrap, false);
      return;
    }
    const port = Number(form.port);
    const nameValid = form.name.trim().length > 0;
    const portValid = Number.isInteger(port) && port >= 1 && port <= 65535;
    if (nameValid && portValid) {
      formError = '';
      formInvalid = '';
      err.textContent = '';
      markFieldInvalid(nameWrap, false);
      markFieldInvalid(portWrap, false);
      return;
    }
    formInvalid = !nameValid ? 'name' : 'port';
    markFieldInvalid(nameWrap, formInvalid === 'name');
    markFieldInvalid(portWrap, formInvalid === 'port');
  }

  const saving = isPending('save');
  const actions = el(card, 'form-actions');
  btn(
    actions,
    justSaved
      ? (editing ? 'Saved' : 'Created')
      : saving
        ? (editing ? 'Saving…' : 'Creating…')
        : editing ? 'Save changes' : 'Create tunnel',
    () => submitForm(blocked),
    'default',
    'sm',
    (!editing && blocked) || saving || justSaved,
    saving,
  );
  btn(actions, 'Cancel', closeForm, 'ghost', 'sm', saving || justSaved);

  if (formSuccess) {
    const ok = text(card, formSuccess, 'form-success', 'p');
    ok.setAttribute('role', 'status');
    ok.setAttribute('aria-live', 'polite');
  }
}

function render() {
  if (!ready) return;
  root.replaceChildren();
  try {
    renderHeader(root);
    renderTabs(root);
    if (error) mountBanner(el(root), { tone: 'error', title: 'Action failed', body: error });
    if (notice) mountBanner(el(root), { tone: 'success', title: notice });

    if (view === 'form') {
      renderFormView(root);
    } else if (tab === 'accounts') {
      renderAccountsTab(root);
    } else {
      renderTunnelsTab(root);
    }
  } catch (cause) {
    console.error('OpenTunnel panel could not render', cause);
    root.replaceChildren();
    mountBanner(el(root), {
      tone: 'error',
      title: 'OpenTunnel panel could not render',
      body: cause instanceof Error ? cause.message : String(cause),
    });
    btn(root, 'Retry', render, 'outline', 'sm');
  }
  scheduleLogsWatch();
}

host.onReady((context) => {
  applyHostReady(context, document.documentElement);
  if (ready) return;
  ready = true;
  void refresh();
});
