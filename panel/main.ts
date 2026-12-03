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

const PROVIDER_LABEL: Record<Provider, string> = {
  opentunnel: 'OpenTunnel',
};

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
let urlPolls = 0;
let startPolls = 0;
const START_POLL_INTERVAL = 2000;
const START_POLL_LIMIT = 150; // ~5 minutes while a tunnel is starting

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

function isPending(kind: PendingOp['kind'], id?: string): boolean {
  if (!pending || pending.kind !== kind) return false;
  if (id === undefined) return true;
  return 'id' in pending && pending.id === id;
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

function trashButton(
  parent: HTMLElement,
  label: string,
  onClick: () => void,
  disabled = false,
  loading = false,
) {
  const node = document.createElement('button');
  node.type = 'button';
  node.className = 'icon-btn';
  node.title = label;
  node.setAttribute('aria-label', label);
  node.disabled = (busy && !loading) || disabled || loading;

  if (loading) {
    mountSpinner(node, { size: 'sm' });
  } else {
    const svgNs = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNs, 'svg');
    svg.setAttribute('width', '14');
    svg.setAttribute('height', '14');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.8');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    for (const d of ['M3 6h18', 'M8 6V4h8v2', 'M19 6l-1 14H6L5 6', 'M10 11v6', 'M14 11v6']) {
      const path = document.createElementNS(svgNs, 'path');
      path.setAttribute('d', d);
      svg.append(path);
    }
    node.append(svg);
  }
  node.addEventListener('click', onClick);
  parent.append(node);
  return node;
}

function resetForm(preset?: Tunnel) {
  form.name = preset?.name ?? '';
  form.port = preset ? String(preset.port) : '3000';
  form.publicConfirmed = Boolean(preset); // An existing entry was confirmed at creation.
  form.keepRunning = preset?.keepRunning ?? false;
  editing = preset?.id ?? null;
}

function openCreate() {
  error = '';
  clearNotice();
  resetForm();
  tab = 'tunnels';
  view = 'form';
  render();
}

function openEdit(t: Tunnel) {
  error = '';
  clearNotice();
  resetForm(t);
  tab = 'tunnels';
  view = 'form';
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
    error = (e as Error).message;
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
  render();
  try {
    const data = await request('GET', `/logs?id=${encodeURIComponent(id)}`);
    logsById[id] = data.output || data.lastError || 'No logs recorded yet.';
  } catch (e) {
    error = (e as Error).message;
  } finally {
    busy = false;
    pending = null;
    render();
  }
}

function renderTopbar(target: HTMLElement) {
  const bar = el(target, 'topbar');
  const tabsWrap = el(bar);
  mountTabs(tabsWrap, {
    trackBackground: true,
    activeId: tab,
    items: [
      { id: 'tunnels', label: 'Tunnels', count: tunnels.length },
      { id: 'accounts', label: 'Accounts' },
    ],
    onChange: (next) => {
      tab = next as 'tunnels' | 'accounts';
      view = 'list';
      error = '';
      clearNotice();
      render();
    },
  });
  const right = el(bar, 'topbar-actions');
  const refreshing = isPending('refresh');
  btn(
    right,
    refreshing ? 'Refreshing…' : 'Refresh',
    () => { void refresh({ manual: true }); },
    'ghost',
    'sm',
    false,
    refreshing,
  );
  if (view !== 'form' && (tunnels.length > 0 || tab === 'accounts')) {
    btn(right, 'New tunnel', openCreate, 'default', 'sm');
  }
}

function renderStatusStrip(target: HTMLElement) {
  const strip = el(target, 'status-strip');
  const pill = el(strip, 'account-pill', 'button') as HTMLButtonElement;
  pill.type = 'button';
  pill.title = !providers.opentunnel.cli
    ? 'opentunnel CLI missing — click for install guide'
    : 'Open provider details';
  const dot = el(pill, 'dot', 'span');
  dot.dataset.tone = !providers.opentunnel.cli ? 'error' : 'success';
  text(pill, 'OpenTunnel', 'account-pill-label', 'span');
  text(pill, !providers.opentunnel.cli ? 'CLI missing' : 'Ready', 'account-pill-value', 'span');
  pill.addEventListener('click', () => {
    tab = 'accounts';
    render();
  });
}

function renderTunnelCard(target: HTMLElement, t: Tunnel) {
  const logsVisible = logsById[t.id] !== undefined;
  const starting = Boolean(t.starting) || isPending('start', t.id);
  const stopping = isPending('stop', t.id);
  const removing = isPending('remove', t.id);
  const loadingLogs = isPending('logs', t.id);
  const resolvingUrl = Boolean(t.pid) && !t.url && urlPolls < 8;
  const missingCli = !providers.opentunnel.cli || serverPlatform === 'win32';
  const startingNotice = 'OpenTunnel is starting; certificate verification can take a few minutes.';
  const startMessage = (data: any, fallback: string) => (data?.tunnel?.starting ? startingNotice : fallback);

  const card = el(target, logsVisible ? 'card is-selected' : 'card');

  const head = el(card, 'tunnel-head');
  const info = el(head, 'tunnel-info');
  const titleRow = el(info, 'tunnel-title-row');
  text(titleRow, t.name, 'tunnel-name', 'span');
  text(titleRow, `:${t.port}`, 'port-chip', 'span');
  mountBadge(el(titleRow), {
    label: removing
      ? 'Removing'
      : starting
        ? 'Starting'
        : stopping
          ? 'Stopping'
          : t.pid
            ? 'Running'
            : t.error
              ? 'Error'
              : 'Stopped',
    tone: removing || starting || stopping ? 'info' : t.pid ? 'success' : t.error ? 'error' : 'neutral',
  });

  const meta = el(info, 'tunnel-meta');
  text(meta, `HTTP · ${PROVIDER_LABEL[t.provider]} · Public`, '', 'span');
  if (t.keepRunning) {
    text(meta, '· Keep running', '', 'span');
  }

  const cta = el(head, 'actions');
  btn(
    cta,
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
    'xs',
    removing || (!t.pid && missingCli),
    !t.starting && (starting || stopping),
  );
  trashButton(
    cta,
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

  if (starting) {
    text(card, 'First start can take a few minutes while the certificate is verified.', 'muted');
  }
  if (t.keepRunning) {
    text(card, 'Keep running is on: this tunnel stays up after OpenChamber exits.', 'muted');
  }

  if (confirmAction?.id === t.id && confirmAction.kind === 'remove') {
    const strip = el(card, 'confirm-strip');
    strip.dataset.tone = 'error';
    text(strip, `Remove "${t.name}" locally? The provider tunnel is not deleted.`, 'confirm-text');
    const cActions = el(strip, 'actions');
    btn(
      cActions,
      removing ? 'Removing…' : 'Remove',
      () => void act({ kind: 'remove', id: t.id }, 'DELETE', '/tunnels', { id: t.id }, 'Local entry removed.', () => {
        delete logsById[t.id];
      }),
      'destructive',
      'xs',
      false,
      removing,
    );
    btn(cActions, 'Cancel', () => { confirmAction = null; render(); }, 'ghost', 'xs', removing);
  }

  if (t.url) {
    const urlRow = el(card, 'url-row');
    const link = el(urlRow, 'url-link', 'button') as HTMLButtonElement;
    link.type = 'button';
    link.textContent = t.url;
    link.addEventListener('click', () => void host.openUrl(t.url!));
    btn(urlRow, 'Copy', () => void copyText(t.url!, 'Tunnel URL'), 'ghost', 'xs', false, false, true);
  } else if (resolvingUrl) {
    mountSpinner(el(card), { size: 'sm', label: 'Waiting for tunnel URL…' });
  }

  if (t.error && !t.pid) {
    text(card, t.error, 'error-note');
  } else if (!t.pid && missingCli) {
    const warn = el(card, 'cli-warning');
    text(warn, 'OpenTunnel needs the opentunnel CLI on a Linux or macOS server.', 'confirm-text');
    const wActions = el(warn, 'actions');
    btn(wActions, 'Install docs ↗', () => void host.openUrl(CLI_GUIDES.opentunnel.docsUrl), 'ghost', 'xs', false, false, true);
    btn(wActions, 'Setup', () => { tab = 'accounts'; render(); }, 'outline', 'xs');
  }

  const foot = el(card, 'tunnel-foot');
  const leftFoot = el(foot, 'actions');
  btn(
    leftFoot,
    loadingLogs ? 'Loading…' : logsVisible ? 'Hide logs' : 'Logs',
    () => {
      if (logsVisible) {
        delete logsById[t.id];
        render();
      } else {
        void loadLogs(t.id);
      }
    },
    'ghost',
    'xs',
    false,
    loadingLogs,
  );
  btn(leftFoot, 'Edit', () => openEdit(t), 'ghost', 'xs', Boolean(t.pid) || removing || t.starting === true);

  if (logsVisible) {
    const details = el(card, 'tunnel-details');
    const pre = el(details, 'log-box', 'pre');
    pre.textContent = logsById[t.id] ?? '';
  }
}

function renderTunnelsTab(target: HTMLElement) {
  renderStatusStrip(target);

  if (!tunnels.length) {
    if (!providers.opentunnel.cli) {
      mountEmpty(el(target), {
        title: 'Install the OpenTunnel CLI to get started',
        body: 'Install opentunnel on the OpenChamber server. Open Accounts for the install command and docs.',
        action: { label: 'Setup & accounts', onClick: () => { tab = 'accounts'; render(); } },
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

function renderSetupBox(card: HTMLElement) {
  const guide = CLI_GUIDES.opentunnel;
  const os = setupOsByProvider.opentunnel ?? serverPlatform;
  const step = guide.steps[os];
  const rechecking = isPending('recheck');

  const box = el(card, 'setup-box');
  const head = el(box, 'setup-head');
  text(head, `Install ${guide.bin}`, 'setup-title', 'span');

  const osSwitch = el(head, 'os-switch');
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

  if (step.command) {
    const cmdRow = el(box, 'cmd-row');
    text(cmdRow, step.command, 'cmd-text', 'code');
    btn(cmdRow, 'Copy', () => void copyText(step.command!, `${guide.bin} install command`), 'outline', 'xs', false, false, true);
  }

  text(box, step.note, 'setup-note');

  const actions = el(box, 'actions');
  btn(actions, 'Install docs ↗', () => void host.openUrl(guide.docsUrl), 'outline', 'xs', false, false, true);
  btn(actions, 'Releases ↗', () => void host.openUrl(guide.releasesUrl), 'ghost', 'xs', false, false, true);
  btn(
    actions,
    rechecking ? 'Checking…' : 'Re-check CLI',
    () => void recheckCli(),
    'default',
    'xs',
    false,
    rechecking,
  );
}

function renderAccountsTab(target: HTMLElement) {
  const stack = el(target, 'stack');
  const card = el(stack, 'card');
  const head = el(card, 'account-head');
  text(head, 'OpenTunnel', 'account-title');
  mountBadge(el(head), {
    label: !providers.opentunnel.cli ? 'CLI missing' : 'Ready',
    tone: !providers.opentunnel.cli ? 'error' : 'success',
  });
  text(
    card,
    !providers.opentunnel.cli
      ? 'opentunnel was not found on PATH on the OpenChamber server.'
      : 'Ready. No account is needed. OpenTunnel URLs are public, local targets must be HTTP, and the server must be Linux or macOS.',
    'account-meta',
  );
  if (!providers.opentunnel.cli) {
    renderSetupBox(card);
  } else {
    const actions = el(card, 'actions');
    btn(actions, 'Docs ↗', () => void host.openUrl(CLI_GUIDES.opentunnel.docsUrl), 'ghost', 'sm', false, false, true);
  }
}

function renderFormView(target: HTMLElement) {
  const header = el(target, 'form-head');
  btn(header, '← Back', () => {
    editing = null;
    view = 'list';
    error = '';
    render();
  }, 'ghost', 'sm');
  text(header, editing ? 'Edit tunnel' : 'New tunnel', 'form-title', 'h2');

  const card = el(target, 'card');
  const blocked = !providers.opentunnel.cli || serverPlatform === 'win32';

  mountTextField(el(card), {
    label: 'Name',
    value: form.name,
    placeholder: 'e.g. web-app',
    onChange: (v) => { form.name = v; },
    helper: 'A short label for this tunnel.',
  });

  mountTextField(el(card, 'field-grid'), {
    label: 'Local port',
    value: form.port,
    placeholder: '3000',
    mono: true,
    onChange: (v) => { form.port = v; },
    helper: 'Port your local HTTP server listens on.',
  });

  text(el(card), 'OpenTunnel forwards plaintext HTTP to the local target.', 'muted');

  if (blocked) {
    mountBanner(el(card), {
      tone: 'warning',
      title: serverPlatform === 'win32' ? 'Linux or macOS server required' : 'opentunnel CLI not found',
      body: serverPlatform === 'win32'
        ? 'OpenTunnel cannot host a tunnel on a Windows server. Move the OpenChamber server to Linux or macOS.'
        : 'Install opentunnel on the OpenChamber server before starting this tunnel.',
      action: {
        label: serverPlatform === 'win32' ? 'Docs ↗' : 'Setup & accounts',
        onClick: () => {
          if (serverPlatform === 'win32') {
            void host.openUrl(CLI_GUIDES.opentunnel.docsUrl);
          } else {
            view = 'list';
            tab = 'accounts';
            render();
          }
        },
      },
    });
  }

  mountBanner(el(card), {
    tone: 'warning',
    title: 'Public tunnel',
    body: `OpenTunnel URLs are public: anyone with the URL can reach port ${form.port}. The hostname is not authentication.`,
  });
  const confirmSwitch = mountSwitch(el(card), {
    label: 'Confirm public exposure',
    checked: form.publicConfirmed,
    onChange: (v) => {
      form.publicConfirmed = v;
      confirmSwitch.update({ checked: v });
    },
    description: 'Required for public OpenTunnel URLs.',
  });

  const keepSwitch = mountSwitch(el(card), {
    label: 'Keep running after OpenChamber exits',
    checked: form.keepRunning,
    onChange: (v) => {
      form.keepRunning = v;
      keepSwitch.update({ checked: v });
    },
    description: 'Off by default. Detaches the tunnel process in the background.',
  });

  const saving = isPending('save');
  const actions = el(card, 'actions');
  btn(
    actions,
    saving ? (editing ? 'Saving…' : 'Creating…') : editing ? 'Save changes' : 'Create tunnel',
    () => {
      const port = Number(form.port);
      if (!form.name.trim() || !Number.isInteger(port) || port < 1 || port > 65535) {
        error = 'Enter a tunnel name and a port between 1 and 65535.';
        render();
        return;
      }
      if (!form.publicConfirmed) {
        error = 'Turn on "Confirm public exposure" to create a public tunnel.';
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
          editing = null;
          view = 'list';
        },
      );
    },
    'default',
    'sm',
    (!editing && blocked) || saving,
    saving,
  );
  btn(
    actions,
    'Cancel',
    () => {
      editing = null;
      view = 'list';
      error = '';
      render();
    },
    'ghost',
    'sm',
  );
}

function render() {
  if (!ready) return;
  root.replaceChildren();
  try {
    renderTopbar(root);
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
}

host.onReady((context) => {
  applyHostReady(context, document.documentElement);
  if (ready) return;
  ready = true;
  void refresh();
});
