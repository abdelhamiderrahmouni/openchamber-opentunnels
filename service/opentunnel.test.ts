import { describe, expect, test } from 'bun:test';
import {
  cmdlineMatchesProvider, isProfile, parseStatus, parseVersion, profileFor, publicUrl, routeAddArgs,
  routeTargetMatches, shouldAbortStart, urlFromStatus,
} from './opentunnel';

const stopped = `Profile: default
Tunnel ID: ykzzwcqwnvz2
Hostname: ykzzwcqwnvz2.opentunnel.xyz
Certificate expiry: 2027-01-25T23:59:59.000Z

odyssus.ykzzwcqwnvz2.opentunnel.xyz  →  127.0.0.1:7000

Service: stopped (connect with: opentunnel up)
`;

const running = `Profile: oc-web-abcd
Tunnel ID: abcdef123456
Hostname: abcdef123456.opentunnel.xyz

@  →  127.0.0.1:3000

Service: running (pid 4242, profile oc-web-abcd)
`;

const noTunnel = `Profile: oc-probe-readonly
No tunnel exists for this profile. Create one with: opentunnel up

No routes configured.

Service: stopped (connect with: opentunnel up)
`;

const waiting = `Profile: default
Tunnel ID: ykzzwcqwnvz2
Hostname: ykzzwcqwnvz2.opentunnel.xyz
Status: waiting for certificate verification
Service: stopped

Last error: certificate verification pending
`;

describe('OpenTunnel helpers', () => {
  test('validates profile names', () => {
    expect(isProfile('oc-web-abcd')).toBe(true);
    expect(isProfile('a')).toBe(true);
    expect(isProfile('default')).toBe(true);
    expect(isProfile('')).toBe(false);
    expect(isProfile('UPPER')).toBe(false);
    expect(isProfile('bad_profile')).toBe(false);
    expect(isProfile('a'.repeat(64))).toBe(false);
    expect(isProfile(undefined)).toBe(false);
  });

  test('derives a deterministic valid profile from a name and UUID', () => {
    const id = '550e8400-e29b-41d4-a716-446655440000';
    const profile = profileFor('My Web App!', id);
    expect(profile).toBe('oc-my-web-app-550e8400');
    expect(profile).toBe(profileFor('My Web App!', id));
    expect(isProfile(profile)).toBe(true);
    expect(profileFor('', 'x').length).toBeLessThanOrEqual(63);
    expect(isProfile(profileFor('', 'x'))).toBe(true);
    expect(profileFor('a'.repeat(80), id).length).toBeLessThanOrEqual(32);
    expect(profileFor('', '')).toBe('oc-tunnel-00000000');
  });

  test('detects a cancelled, superseded, or deleted background start', () => {
    const current = { stopping: false, currentGeneration: 2, generation: 2, present: true };
    expect(shouldAbortStart(current)).toBe(false);
    expect(shouldAbortStart({ ...current, stopping: true })).toBe(true);
    expect(shouldAbortStart({ ...current, currentGeneration: 3 })).toBe(true);
    expect(shouldAbortStart({ ...current, currentGeneration: undefined })).toBe(true);
    expect(shouldAbortStart({ ...current, present: false })).toBe(true);
  });

  test('matches /proc cmdlines to the OpenTunnel binary', () => {
    expect(cmdlineMatchesProvider('/usr/bin/opentunnel\0--profile\0p\0serve\0')).toBe(true);
    expect(cmdlineMatchesProvider('/usr/bin/opentunnel\0serve\0')).toBe(true);
    expect(cmdlineMatchesProvider('/usr/bin/other-binary\0serve\0')).toBe(false);
  });

  test('parses CLI versions', () => {
    expect(parseVersion('opentunnel 0.1.4')).toEqual({ major: 0, minor: 1, patch: 4 });
    expect(parseVersion('v0.5.0')).toEqual({ major: 0, minor: 5, patch: 0 });
    expect(parseVersion('opentunnel 1.2')).toEqual({ major: 1, minor: 2, patch: 0 });
    expect(parseVersion('not a version')).toBeNull();
  });

  test('builds route add args for 0.1.4 and 0.5+', () => {
    expect(routeAddArgs({ major: 0, minor: 1, patch: 4 }, 'p', '@', '127.0.0.1:3000'))
      .toEqual(['--profile', 'p', 'route', 'add', '@', '127.0.0.1:3000']);
    expect(routeAddArgs({ major: 0, minor: 5, patch: 0 }, 'p', '@', '127.0.0.1:3000'))
      .toEqual(['--profile', 'p', 'route', 'add', '127.0.0.1:3000', '--name', '@']);
    expect(routeAddArgs(null, 'p', '@', '127.0.0.1:3000'))
      .toEqual(['--profile', 'p', 'route', 'add', '@', '127.0.0.1:3000']);
  });

  test('parses a stopped 0.1.4 status', () => {
    const status = parseStatus(stopped);
    expect(status.hostname).toBe('ykzzwcqwnvz2.opentunnel.xyz');
    expect(status.tunnelId).toBe('ykzzwcqwnvz2');
    expect(status.noTunnel).toBe(false);
    expect(status.waitingCertificate).toBe(false);
    expect(status.service.running).toBe(false);
    expect(status.routes).toEqual([{ publicHost: 'odyssus.ykzzwcqwnvz2.opentunnel.xyz', target: '127.0.0.1:7000' }]);
    expect(routeTargetMatches(status, 'odyssus', 7000)).toBe(true);
    expect(routeTargetMatches(status, '@', 7000)).toBe(false);
  });

  test('parses a running 0.1.4 status and ascii arrows', () => {
    const status = parseStatus(running);
    expect(status.service).toMatchObject({ running: true, pid: 4242 });
    expect(routeTargetMatches(status, '@', 3000)).toBe(true);
    expect(parseStatus(running.replace('→', '->')).routes)
      .toEqual([{ publicHost: '@', target: '127.0.0.1:3000' }]);
  });

  test('treats a connected service line as running', () => {
    const connected = running.replace('Service: running (pid 4242, profile oc-web-abcd)', 'Service: connected, 1 active connection(s) (pid 4242, profile oc-web-abcd)');
    expect(parseStatus(connected).service.running).toBe(true);
    expect(parseStatus(connected).service.pid).toBe(4242);
  });

  test('parses no-tunnel and waiting-certificate statuses', () => {
    const empty = parseStatus(noTunnel);
    expect(empty.noTunnel).toBe(true);
    expect(empty.hostname).toBeUndefined();
    expect(empty.routes).toEqual([]);
    const pending = parseStatus(waiting);
    expect(pending.waitingCertificate).toBe(true);
    expect(pending.service.lastError).toBe('certificate verification pending');
    expect(pending.service.running).toBe(false);
  });

  test('builds public URLs and matches local targets', () => {
    expect(publicUrl('@', 'abc.opentunnel.xyz')).toBe('https://abc.opentunnel.xyz');
    expect(publicUrl('web', 'abc.opentunnel.xyz')).toBe('https://web.abc.opentunnel.xyz');
    expect(publicUrl('@', '')).toBeUndefined();
    expect(urlFromStatus(parseStatus(running))).toBe('https://abcdef123456.opentunnel.xyz');
    expect(urlFromStatus(parseStatus(noTunnel))).toBeUndefined();
    const status = parseStatus(stopped);
    expect(routeTargetMatches(status, 'odyssus', 7001)).toBe(false);
    expect(routeTargetMatches(status, 'other', 7000)).toBe(false);
  });
});
