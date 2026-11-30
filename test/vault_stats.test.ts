import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import * as keyring from '../src/keyring.js';
import { clearLive, liveTokenFilePath, readLiveRaw, writeLive } from '../src/agy.js';
import { UserError } from '../src/args.js';
import { browserShimDir } from '../src/browser.js';
import { loadCatalog, removeCatalog, saveCatalog } from '../src/catalog.js';
import { secretsInBinary } from '../src/google.js';
import {
  calculatePlanStats,
  clearUsageCache,
  findHealthiestProfile,
  loadUsageCache,
  rankProfileHealth,
  recordUsageSnapshot,
  recordUsageSnapshots,
  removeUsageSnapshot,
} from '../src/stats.js';
import { delSecret, getSecret, pickDefault, setSecret, vaultDir, type VaultIndex } from '../src/vault.js';

describe('usage & plan statistics', () => {
  it('calculates plan statistics across accounts', () => {
    const stats = calculatePlanStats([
      {
        email: 'pro@gmail.com',
        planType: 'Google AI Pro',
        promptCredits: { available: 80, monthly: 100, remainingPercentage: 0.8 },
        models: [{ label: 'Gemini 3.1 Pro', modelIds: ['gemini-3.1-pro'], remainingPercentage: 1, isExhausted: false }],
      },
      {
        email: 'free@gmail.com',
        planType: 'Free Tier',
        models: [{ label: 'Gemini 3.1 Pro', modelIds: ['gemini-3.1-pro'], remainingPercentage: 0, isExhausted: true }],
      },
    ]);

    expect(stats.totalProfiles).toBe(2);
    expect(stats.plans['Google AI Pro']).toBe(1);
    expect(stats.plans['Free Tier']).toBe(1);
    expect(stats.totalAvailableCredits).toBe(80);
    expect(stats.totalMonthlyCredits).toBe(100);
    expect(stats.bestProfileForUse?.email).toBe('pro@gmail.com');
  });

  it('reports pooled models once per pool window, skipping paused buckets', () => {
    const pools = (gemini: number, claudeWeekly: number) => [
      { displayName: 'Gemini Models', buckets: [
        { bucketId: 'g-w', displayName: 'Weekly', window: 'weekly', remainingFraction: gemini },
        { bucketId: 'g-5', displayName: '5h', window: '5h', remainingFraction: 1 },
      ] },
      { displayName: 'Claude and GPT models', buckets: [
        { bucketId: 'c-w', displayName: 'Weekly', window: 'weekly', remainingFraction: claudeWeekly },
        { bucketId: 'c-5', displayName: '5h', window: '5h', remainingFraction: 1, disabled: claudeWeekly === 0 },
      ] },
    ];
    const models = [
      { label: 'Gemini 4 Hydrogen', modelIds: ['g4'], groupName: 'Gemini Models', remainingPercentage: 0.8 },
      { label: 'Claude Sonnet 4.6', modelIds: ['cs'], groupName: 'Claude and GPT models', remainingPercentage: 0 },
    ];
    const stats = calculatePlanStats([
      { email: 'a@gmail.com', models, quotaGroups: pools(0.8, 0) },
      { email: 'b@gmail.com', models, quotaGroups: pools(0.2, 1) },
    ]);

    expect(Object.keys(stats.modelStats).sort()).toEqual([
      'Claude and GPT models · 5h',
      'Claude and GPT models · weekly',
      'Gemini Models · 5h',
      'Gemini Models · weekly',
    ]);
    expect(stats.modelStats['Gemini Models · weekly']).toMatchObject({ totalRemainingFrac: 1, count: 2, exhaustedCount: 0 });
    expect(stats.modelStats['Claude and GPT models · weekly']).toMatchObject({ count: 2, exhaustedCount: 1 });
    expect(stats.modelStats['Claude and GPT models · 5h']?.count).toBe(1);
  });

  it('caches and clears usage snapshots', () => {
    clearUsageCache();
    recordUsageSnapshot({
      email: 'user@gmail.com',
      planType: 'Google AI Pro',
      models: [],
    });

    const cache = loadUsageCache();
    expect(cache.snapshots['user@gmail.com']?.planType).toBe('Google AI Pro');

    clearUsageCache();
    const cleared = loadUsageCache();
    expect(Object.keys(cleared.snapshots)).toHaveLength(0);
  });

  it('batches snapshot writes and removes individual snapshots', () => {
    clearUsageCache();
    recordUsageSnapshots([
      { email: 'snap1@gmail.com', models: [] },
      { email: 'snap2@gmail.com', models: [] },
    ]);

    let cache = loadUsageCache();
    expect(cache.snapshots['snap1@gmail.com']).toBeDefined();
    expect(cache.snapshots['snap2@gmail.com']).toBeDefined();

    removeUsageSnapshot('snap1@gmail.com');
    cache = loadUsageCache();
    expect(cache.snapshots['snap1@gmail.com']).toBeUndefined();
    expect(cache.snapshots['snap2@gmail.com']).toBeDefined();

    clearUsageCache();
  });
});

describe('token file and vault fallback', () => {
  it('liveTokenFilePath resolves to antigravity-oauth-token', () => {
    const defaultPath = liveTokenFilePath();
    expect(defaultPath.endsWith('antigravity-oauth-token')).toBe(true);

    const oldEnv = process.env.GEMINI_CLI_DATA_DIR;
    try {
      process.env.GEMINI_CLI_DATA_DIR = '/custom/data/dir';
      expect(liveTokenFilePath()).toBe(join('/custom/data/dir', 'antigravity-oauth-token'));
    } finally {
      if (oldEnv === undefined) delete process.env.GEMINI_CLI_DATA_DIR;
      else process.env.GEMINI_CLI_DATA_DIR = oldEnv;
    }
  });

  it('file fallback handles live token write, read and clear', () => {
    const testDir = join(tmpdir(), `agyp-test-token-${Date.now()}`);
    mkdirSync(testDir, { recursive: true });
    const oldEnv = process.env.GEMINI_CLI_DATA_DIR;
    process.env.GEMINI_CLI_DATA_DIR = testDir;

    const sample = JSON.stringify({
      token: { access_token: 'test_access', token_type: 'Bearer', refresh_token: 'test_refresh', expiry: '2026-08-10T11:15:02Z' },
      auth_method: 'consumer',
    });

    const spySet = vi.spyOn(keyring, 'set').mockImplementation(() => { throw new Error('Keyring unavailable'); });
    const spyGet = vi.spyOn(keyring, 'get').mockImplementation(() => { throw new Error('Keyring unavailable'); });
    const spyDel = vi.spyOn(keyring, 'del').mockImplementation(() => { throw new Error('Keyring unavailable'); });

    try {
      writeLive(sample);
      const readBack = readLiveRaw();
      expect(readBack).toBe(sample);
      expect(existsSync(join(testDir, 'antigravity-oauth-token'))).toBe(true);

      clearLive();
      expect(existsSync(join(testDir, 'antigravity-oauth-token'))).toBe(false);
    } finally {
      spySet.mockRestore();
      spyGet.mockRestore();
      spyDel.mockRestore();
      if (oldEnv === undefined) delete process.env.GEMINI_CLI_DATA_DIR;
      else process.env.GEMINI_CLI_DATA_DIR = oldEnv;
      rmSync(testDir, { recursive: true, force: true });
    }
  }, 30000);

  it('vault secret storage fallback persists and removes secrets', () => {
    const testVault = join(tmpdir(), `agyp-test-vault-${Date.now()}`);
    mkdirSync(testVault, { recursive: true });
    const oldHome = process.env.AGYP_HOME;
    process.env.AGYP_HOME = testVault;

    const spySet = vi.spyOn(keyring, 'set').mockImplementation(() => { throw new Error('Keyring unavailable'); });
    const spyGet = vi.spyOn(keyring, 'get').mockImplementation(() => { throw new Error('Keyring unavailable'); });
    const spyDel = vi.spyOn(keyring, 'del').mockImplementation(() => { throw new Error('Keyring unavailable'); });

    try {
      const email = 'fallback-test@example.com';
      const secretData = 'test-secret-payload';

      setSecret(email, secretData);
      const fetched = getSecret(email);
      expect(fetched).toBe(secretData);

      delSecret(email);
      const deleted = getSecret(email);
      expect(deleted).toBeNull();
    } finally {
      spySet.mockRestore();
      spyGet.mockRestore();
      spyDel.mockRestore();
      if (oldHome === undefined) delete process.env.AGYP_HOME;
      else process.env.AGYP_HOME = oldHome;
      rmSync(testVault, { recursive: true, force: true });
    }
  }, 30000);
});

describe('healthiest profile auto-selection', () => {
  const H = 3_600_000;
  const DAY = 24 * H;
  const GROUP = 'Claude and GPT models';
  // One account as parseSnapshot builds it: agent pool folded to its lowest live bucket.
  const account = (
    email: string,
    o: { weekly: number; fiveH: number; gemini: number; resetMs?: number; fiveHPaused?: boolean },
  ) => {
    const pool = o.fiveHPaused ? o.weekly : Math.min(o.weekly, o.fiveH);
    return {
      email,
      defaultModelId: 'claude-sonnet-4-6',
      quotaGroups: [
        {
          displayName: GROUP,
          buckets: [
            { bucketId: '3p-weekly', displayName: 'Weekly', window: 'weekly', remainingFraction: o.weekly },
            { bucketId: '3p-5h', displayName: '5h', window: '5h', remainingFraction: o.fiveH, disabled: o.fiveHPaused },
          ],
        },
      ],
      models: [
        {
          label: 'Claude Sonnet 4.6',
          modelIds: ['claude-sonnet-4-6'],
          remainingPercentage: pool,
          isExhausted: pool === 0,
          groupName: GROUP,
          timeUntilResetMs: o.resetMs,
        },
        { label: 'Gemini 3 Flash', modelIds: ['gemini-3-flash'], remainingPercentage: o.gemini, isExhausted: o.gemini === 0 },
      ],
    };
  };

  it('does not pick an account whose weekly limit is nearly gone just because 5h and Gemini are full', () => {
    const best = findHealthiestProfile([
      account('weekly-low@gmail.com', { weekly: 0.05, fiveH: 1, gemini: 1, resetMs: 5 * DAY }),
      account('fresh@gmail.com', { weekly: 1, fiveH: 1, gemini: 0.4 }),
    ]);
    expect(best?.email).toBe('fresh@gmail.com');
    expect(best?.agentPool?.fraction).toBe(1);
  });

  it('reports the binding window of the agent pool', () => {
    const r = rankProfileHealth(account('a@gmail.com', { weekly: 0.05, fiveH: 1, gemini: 1, resetMs: 5 * DAY }));
    expect(r.agentPool).toMatchObject({ name: GROUP, fraction: 0.05, window: 'weekly', timeUntilResetMs: 5 * DAY });
    expect(r.otherFraction).toBe(1);
  });

  it('ignores a paused 5h bucket once weekly is spent and ranks the account last', () => {
    const best = findHealthiestProfile([
      account('spent@gmail.com', { weekly: 0, fiveH: 1, fiveHPaused: true, gemini: 1, resetMs: 3 * DAY }),
      account('half@gmail.com', { weekly: 0.5, fiveH: 0.5, gemini: 0 }),
    ]);
    expect(best?.email).toBe('half@gmail.com');
  });

  it('when every agent pool is empty, picks the one that refills first', () => {
    const best = findHealthiestProfile([
      account('days@gmail.com', { weekly: 0, fiveH: 1, fiveHPaused: true, gemini: 1, resetMs: 3 * DAY }),
      account('soon@gmail.com', { weekly: 0.8, fiveH: 0, gemini: 0.2, resetMs: 1 * H }),
    ]);
    expect(best?.email).toBe('soon@gmail.com');
  });

  it('breaks agent-pool ties on other models, then keeps the active account', () => {
    const lowGemini = account('low@gmail.com', { weekly: 1, fiveH: 1, gemini: 0.3 });
    const highGemini = account('high@gmail.com', { weekly: 1, fiveH: 1, gemini: 0.9 });
    expect(findHealthiestProfile([lowGemini, highGemini])?.email).toBe('high@gmail.com');

    const twin = account('twin@gmail.com', { weekly: 1, fiveH: 1, gemini: 0.9 });
    expect(findHealthiestProfile([highGemini, twin], 'twin@gmail.com')?.email).toBe('twin@gmail.com');
  });

  it('falls back to the bucketed pool for snapshots cached without defaultModelId', () => {
    const { defaultModelId: _drop, ...old } = account('old@gmail.com', { weekly: 0.1, fiveH: 1, gemini: 1 });
    expect(rankProfileHealth(old).agentPool?.fraction).toBe(0.1);
  });

  it('ranks by overall average when no agent pool exists', () => {
    const best = findHealthiestProfile([
      { email: 'dry@gmail.com', models: [{ label: 'Gemini', modelIds: ['g'], remainingPercentage: 0, isExhausted: true }] },
      { email: 'wet@gmail.com', models: [{ label: 'Gemini', modelIds: ['g'], remainingPercentage: 0.6, isExhausted: false }] },
    ]);
    expect(best?.email).toBe('wet@gmail.com');
    expect(rankProfileHealth({ email: 'empty@gmail.com', models: [] })).toMatchObject({
      avgQuotaPercentage: 0,
      exhaustedCount: 0,
      otherFraction: 0,
    });
  });
});

describe('secretsInBinary', () => {
  it('pulls every distinct desktop client secret out of a binary, in order', () => {
    const a = 'GOCSPX-' + 'a'.repeat(28);
    const b = 'GOCSPX-' + 'B_-9'.repeat(7);
    const bin = Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(`${a}\0GOCSPX-short\0${b}${a}`), Buffer.from([255])]);
    expect(secretsInBinary(bin)).toEqual([a, b]);
  });
});

describe('removeCatalog and browserShimDir', () => {
  it('removes catalog entries safely', () => {
    const testHome = join(tmpdir(), `agyp-test-cat-${Date.now()}`);
    mkdirSync(testHome, { recursive: true });
    const oldHome = process.env.AGYP_HOME;
    process.env.AGYP_HOME = testHome;

    try {
      const email = 'cat-test@example.com';
      saveCatalog(email, { 'gemini-test': 'Gemini Test' });
      expect(loadCatalog(email)).not.toBeNull();

      removeCatalog(email);
      expect(loadCatalog(email)).toBeNull();

      // Idempotent when profile doesn't exist
      expect(() => removeCatalog(email)).not.toThrow();
    } finally {
      if (oldHome === undefined) delete process.env.AGYP_HOME;
      else process.env.AGYP_HOME = oldHome;
      rmSync(testHome, { recursive: true, force: true });
    }
  });

  it('creates and returns persistent browser shim dir', () => {
    const testHome = join(tmpdir(), `agyp-shim-${Date.now()}`);
    const oldHome = process.env.AGYP_HOME;
    process.env.AGYP_HOME = testHome;
    try {
      const dir = browserShimDir();
      expect(existsSync(dir)).toBe(true);
      expect(dir).toContain('browser-shim');
    } finally {
      if (oldHome === undefined) delete process.env.AGYP_HOME;
      else process.env.AGYP_HOME = oldHome;
      rmSync(testHome, { recursive: true, force: true });
    }
  });
});

describe('pickDefault', () => {
  it('falls back to the first profile when no profile is active', () => {
    const testDir = join(tmpdir(), `agyp-pickdefault-${Date.now()}`);
    mkdirSync(testDir, { recursive: true });
    const oldEnv = process.env.GEMINI_CLI_DATA_DIR;
    process.env.GEMINI_CLI_DATA_DIR = testDir;
    const spyGet = vi.spyOn(keyring, 'get').mockImplementation(() => null);

    try {
      const index: VaultIndex = {
        version: 1,
        profiles: [
          { email: 'a@example.com', fingerprint: '1', addedAt: '' },
          { email: 'b@example.com', fingerprint: '2', addedAt: '' },
        ],
      };
      expect(pickDefault(index).email).toBe('a@example.com');
    } finally {
      spyGet.mockRestore();
      if (oldEnv === undefined) delete process.env.GEMINI_CLI_DATA_DIR;
      else process.env.GEMINI_CLI_DATA_DIR = oldEnv;
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  it('throws UserError when there are no profiles', () => {
    const index: VaultIndex = { version: 1, profiles: [] };
    expect(() => pickDefault(index)).toThrow(/no profiles found/);
  });
});
