import { describe, expect, test } from 'bun:test';
import { commandFor, isPort, parseTunnel, redact } from './model';

const base = { name: 'Web', port: 3000, keepRunning: false };

describe('OpenTunnel tunnel validation', () => {
  test('accepts the create payload without provider, public, or protocol', () => {
    expect(parseTunnel(base)).toEqual({
      id: '', name: 'Web', provider: 'opentunnel', port: 3000, keepRunning: false,
    });
  });

  test('assigns an id from the client when editing', () => {
    expect(parseTunnel({ ...base, id: 'abc' }).id).toBe('abc');
  });

  test('rejects an unknown provider and any hostname', () => {
    expect(() => parseTunnel({ ...base, provider: 'other' })).toThrow('provider');
    expect(() => parseTunnel({ ...base, hostname: 'app.example.com' })).toThrow('hostname');
  });

  test('ignores public and protocol fields instead of requiring them', () => {
    const t = parseTunnel({ ...base, provider: 'opentunnel', public: false, protocol: 'https' });
    expect(t.provider).toBe('opentunnel');
    expect(t).not.toHaveProperty('public');
    expect(t).not.toHaveProperty('protocol');
  });

  test('validates the name, port, and lifecycle flag', () => {
    expect(() => parseTunnel({ ...base, name: '  ' })).toThrow('name');
    expect(() => parseTunnel({ ...base, name: 'a'.repeat(81) })).toThrow('name');
    expect(() => parseTunnel({ ...base, port: 0 })).toThrow('port');
    expect(() => parseTunnel({ ...base, port: 65536 })).toThrow('port');
    expect(() => parseTunnel({ ...base, keepRunning: undefined })).toThrow('lifecycle');
    expect(isPort(3000)).toBe(true);
    expect(isPort(0)).toBe(false);
  });

  test('serve command uses the assigned profile', () => {
    const t = parseTunnel(base);
    t.providerId = 'oc-web-abcd';
    expect(commandFor(t)).toEqual(['opentunnel', '--profile', 'oc-web-abcd', 'serve']);
  });

  test('redacts credentials in logs', () => {
    expect(redact('token: abc123 password=oops')).not.toContain('abc123');
    expect(redact('token: abc123 password=oops')).not.toContain('oops');
  });
});
