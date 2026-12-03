export type Provider = 'opentunnel';

export interface Tunnel {
  id: string;
  name: string;
  provider: Provider;
  port: number;
  keepRunning: boolean;
  providerId?: string;
  url?: string;
  pid?: number;
  startedAt?: string;
  error?: string;
}

export const isPort = (value: unknown): value is number => Number.isInteger(value) && Number(value) > 0 && Number(value) <= 65535;

export function parseTunnel(value: unknown): Tunnel {
  if (!value || typeof value !== 'object') throw new Error('Invalid tunnel.');
  const t = value as Record<string, unknown>;
  if (typeof t.name !== 'string' || !t.name.trim() || t.name.length > 80 || /[\r\n]/.test(t.name)) throw new Error('Enter a name (up to 80 characters).');
  if (t.provider !== undefined && t.provider !== 'opentunnel') throw new Error('Choose a provider.');
  if (!isPort(t.port)) throw new Error('Enter a port between 1 and 65535.');
  if (t.hostname) throw new Error('OpenTunnel does not support custom hostnames.');
  if (typeof t.keepRunning !== 'boolean') throw new Error('Invalid lifecycle setting.');
  return {
    id: typeof t.id === 'string' ? t.id : '',
    name: t.name.trim(),
    provider: 'opentunnel',
    port: t.port,
    keepRunning: t.keepRunning,
  };
}

export function commandFor(t: Tunnel): string[] {
  return ['opentunnel', '--profile', t.providerId!, 'serve'];
}

export function redact(text: string): string {
  return text.replace(/\x1b\[[\d;]*m/g, '')
    .replace(/(?:https?:\/\/)?(?:localhost|127\.0\.0\.1):\d+/gi, '[local service]')
    .replace(/(token|secret|authorization|password)\s*[:=]\s*[^\s,]+/gi, '$1: [hidden]')
    .slice(-6000);
}
