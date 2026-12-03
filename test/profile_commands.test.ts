import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as agy from '../src/agy.js';
import { main } from '../src/index.js';
import * as keyring from '../src/keyring.js';
import * as vault from '../src/vault.js';

describe('saved account commands', () => {
  let home: string;
  const emails = ['a@example.com', 'b@example.com', 'c@example.com'];
  const blob = (email: string) => JSON.stringify({ token: { refresh_token: email, access_token: 'old' }, extra: 1 });

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'agyp-commands-'));
    vi.stubEnv('AGYP_HOME', home);
    vi.stubEnv('GEMINI_CLI_DATA_DIR', home);
    vi.stubEnv('AGY_CLI_FORCE_FILE_TOKEN_STORAGE', '1');
    vi.stubEnv('ANTIGRAVITY_OAUTH_CLIENT_SECRET', 'test');
    vi.spyOn(keyring, 'get').mockReturnValue(null);
    vi.spyOn(keyring, 'set').mockImplementation(() => { throw new Error('test file store'); });
    vi.spyOn(agy, 'agyRunning').mockReturnValue(false);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vault.saveIndex({ version: 1, profiles: emails.map((email) => ({
      email, addedAt: '', fingerprint: vault.fingerprint(email),
    })) });
    for (const email of emails) vault.setSecret(email, blob(email));
    agy.writeLive(blob(emails[0]!));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    rmSync(home, { recursive: true, force: true });
  });

  it('switches an active account to a zero-quota alternative and still fetches disabled usage', async () => {
    const quota = vi.spyOn(vault, 'snapshotFor').mockImplementation(async ({ email }) => ({
      snapshot: { email, models: [{ label: 'agent', modelIds: ['agent'], remainingPercentage: 0 }] },
    }));
    await main(['disable', '3']);
    await main(['disable', '1']);
    expect(quota.mock.calls.map(([p]) => p.email)).toEqual([emails[1]]);
    expect(vault.activeEmail(vault.loadIndex())).toBe(emails[1]);
    quota.mockClear();
    await main(['use', 'best']);
    expect(quota.mock.calls.map(([p]) => p.email)).toEqual([emails[1]]);
    await expect(main(['use', '1'])).rejects.toThrow(/disabled/);
    await expect(main(['run', '1'])).rejects.toThrow(/disabled/);
    await main(['usage', '--json']);
    expect(quota.mock.calls.slice(1).map(([p]) => p.email)).toEqual(emails);
    const usage = JSON.parse(vi.mocked(console.log).mock.lastCall![0]);
    expect(usage.map((p: vault.ProfileMeta) => p.disabled)).toEqual([true, false, true]);
    await main(['usage', '1']);
    expect(vi.mocked(console.log).mock.lastCall![0]).toContain('[disabled]');
    await main(['stats', '--json']);
    expect(JSON.parse(vi.mocked(console.log).mock.lastCall![0]).stats.totalProfiles).toBe(1);
    await expect(main(['disable', '2'])).rejects.toThrow(/enabled/);
    expect(vault.resolve(vault.loadIndex(), '2').disabled).toBeFalsy();
    await main(['enable', '3']);
    await main(['use', '3']);
    expect(vault.activeEmail(vault.loadIndex())).toBe(emails[2]);
  });

  it('keeps the current account available when replacement quota cannot be read', async () => {
    vi.spyOn(vault, 'snapshotFor').mockRejectedValue(new Error('offline'));
    await expect(main(['disable', '1'])).rejects.toThrow(/quota/);
    expect(agy.readLiveRaw()).toBe(blob(emails[0]!));
    expect(vault.resolve(vault.loadIndex(), '1').disabled).toBeFalsy();
  });

  it('recovers from one rejection and persists the refreshed active credential', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ error: 'invalid_grant' }, { status: 400 }))
      .mockResolvedValueOnce(Response.json({ access_token: 'fresh', refresh_token: 'rotated', expires_in: 3600 }));
    vi.stubGlobal('fetch', fetch);
    await main(['refresh']);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(vault.getSecret(emails[0]!)).toBe(agy.readLiveRaw());
    expect(JSON.parse(agy.readLiveRaw()!)).toMatchObject({ extra: 1, token: {
      access_token: 'fresh', refresh_token: 'rotated', expiry: expect.any(String),
    } });
    expect(vault.activeEmail(vault.loadIndex())).toBe(emails[0]);
  });

  it('refreshes a disabled account without switching or enabling it', async () => {
    await main(['disable', '2']);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ access_token: 'fresh', expires_in: 60 })));
    await main(['refresh', '2']);
    expect(agy.readLiveRaw()).toBe(blob(emails[0]!));
    expect(agy.parseBlob(vault.getSecret(emails[1]!)!).token).toMatchObject({ access_token: 'fresh', refresh_token: emails[1] });
    expect(vault.resolve(vault.loadIndex(), '2').disabled).toBe(true);
  });

  it('preserves credentials on persistent rejection and stops after one retry', async () => {
    const fetch = vi.fn(async () => Response.json({ error: 'invalid_grant' }, { status: 400 }));
    vi.stubGlobal('fetch', fetch);
    await expect(main(['refresh'])).rejects.toThrow(/agyp login/);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(vault.getSecret(emails[0]!)).toBe(blob(emails[0]!));
    expect(agy.readLiveRaw()).toBe(blob(emails[0]!));
  });
});
