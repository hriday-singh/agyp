/**
 * Plan & Model Quota Usage Statistics.
 *
 * Persists and aggregates quota snapshots across accounts, subscription plan tiers,
 * prompt credit pools, and model exhaustion states.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ModelQuota, Snapshot } from './google.js';
import { bar, bold, cyan, dim, green, humanDuration, red, yellow } from './render.js';
import { loadIndex, vaultDir } from './vault.js';

export interface UsageCacheFile {
  version: 1;
  lastUpdated: string;
  snapshots: Record<string, Snapshot>;
}

export function usageCachePath(): string {
  return join(vaultDir(), 'usage_stats.json');
}

export function loadUsageCache(): UsageCacheFile {
  const path = usageCachePath();
  const defaultCache: UsageCacheFile = {
    version: 1,
    lastUpdated: new Date().toISOString(),
    snapshots: {},
  };

  if (!existsSync(path)) return defaultCache;

  try {
    const raw = readFileSync(path, 'utf8');
    const parsed = JSON.parse(raw) as Partial<UsageCacheFile>;
    return {
      version: 1,
      lastUpdated: parsed.lastUpdated ?? defaultCache.lastUpdated,
      snapshots: parsed.snapshots ?? {},
    };
  } catch {
    return defaultCache;
  }
}

export function recordUsageSnapshot(snapshot: Snapshot): void {
  recordUsageSnapshots([snapshot]);
}

export function recordUsageSnapshots(snapshots: Snapshot[]): void {
  if (snapshots.length === 0) return;
  const cache = loadUsageCache();
  cache.lastUpdated = new Date().toISOString();
  for (const snap of snapshots) {
    cache.snapshots[snap.email] = snap;
  }

  try {
    mkdirSync(vaultDir(), { recursive: true, mode: 0o700 });
    writeFileSync(usageCachePath(), JSON.stringify(cache, null, 2) + '\n', { mode: 0o600 });
  } catch {
    // Non-fatal if cache saving fails
  }
}

export function removeUsageSnapshot(email: string): void {
  const cache = loadUsageCache();
  if (cache.snapshots[email]) {
    delete cache.snapshots[email];
    cache.lastUpdated = new Date().toISOString();
    try {
      mkdirSync(vaultDir(), { recursive: true, mode: 0o700 });
      writeFileSync(usageCachePath(), JSON.stringify(cache, null, 2) + '\n', { mode: 0o600 });
    } catch {
      // Non-fatal
    }
  }
}

export function clearUsageCache(): void {
  const cache: UsageCacheFile = {
    version: 1,
    lastUpdated: new Date().toISOString(),
    snapshots: {},
  };
  try {
    mkdirSync(vaultDir(), { recursive: true, mode: 0o700 });
    writeFileSync(usageCachePath(), JSON.stringify(cache, null, 2) + '\n', { mode: 0o600 });
  } catch {
    /* ignore */
  }
}

export interface PlanStatistics {
  totalProfiles: number;
  plans: Record<string, number>;
  totalAvailableCredits: number;
  totalMonthlyCredits: number;
  modelStats: Record<string, { totalRemainingFrac: number; count: number; exhaustedCount: number }>;
  bestProfileForUse?: { email: string; avgQuotaPercentage: number; agentPool?: AgentPool };
}

export interface AgentPool {
  name: string;
  /** Lowest live bucket (weekly or 5h), already folded in by parseSnapshot. */
  fraction: number;
  /** Window of the bucket that binds, e.g. "weekly" or "5h". */
  window?: string;
  timeUntilResetMs?: number;
}

export interface HealthiestProfileResult {
  email: string;
  avgQuotaPercentage: number;
  exhaustedCount: number;
  totalModels: number;
  /** Pool agy's default agent model draws from; undefined when the snapshot has none. */
  agentPool?: AgentPool;
  /** Average remaining across models outside the agent pool (e.g. Gemini). */
  otherFraction: number;
}

const fracOf = (m: ModelQuota): number => m.remainingPercentage ?? (m.isExhausted ? 0 : 1);

/**
 * The pool a normal agy session drains: the default agent model's pool, or for
 * snapshots cached before that was recorded, the pool that carries buckets.
 */
function agentPoolOf(snapshot: Snapshot): { model: ModelQuota; pool: AgentPool } | undefined {
  const id = snapshot.defaultModelId;
  const model =
    (id ? snapshot.models.find((m) => m.modelIds.includes(id)) : undefined) ?? snapshot.models.find((m) => m.groupName);
  if (!model) return undefined;

  const live = snapshot.quotaGroups?.find((g) => g.displayName === model.groupName)?.buckets.filter((b) => !b.disabled) ?? [];
  const binding = live.reduce<(typeof live)[number] | undefined>(
    (min, b) => (!min || (b.remainingFraction ?? 1) < (min.remainingFraction ?? 1) ? b : min),
    undefined,
  );
  return {
    model,
    pool: {
      name: model.groupName ?? model.label,
      fraction: fracOf(model),
      window: binding?.window,
      timeUntilResetMs: model.timeUntilResetMs,
    },
  };
}

export function rankProfileHealth(snapshot: Snapshot): HealthiestProfileResult {
  const agent = agentPoolOf(snapshot);
  const all = snapshot.models;
  const others = agent ? all.filter((m) => (m.groupName ?? m.label) !== agent.pool.name) : all;
  const avg = (ms: ModelQuota[]) => (ms.length > 0 ? ms.reduce((s, m) => s + fracOf(m), 0) / ms.length : 0);

  return {
    email: snapshot.email,
    avgQuotaPercentage: Math.round(avg(all) * 100),
    exhaustedCount: all.filter((m) => fracOf(m) === 0).length,
    totalModels: all.length,
    agentPool: agent?.pool,
    otherFraction: avg(others),
  };
}

/**
 * Best account = most left in the pool agy will actually use (its weekly and 5h
 * limits both count: the lower one wins). Other models only break ties. When
 * every agent pool is empty, the one that refills first wins.
 */
export function findHealthiestProfile(
  snapshots: Snapshot[],
  activeEmail?: string | null,
): HealthiestProfileResult | null {
  if (snapshots.length === 0) return null;

  const primary = (r: HealthiestProfileResult) => r.agentPool?.fraction ?? r.otherFraction;
  const ranked = snapshots.map(rankProfileHealth);

  ranked.sort((a, b) => {
    if (primary(b) !== primary(a)) return primary(b) - primary(a);
    if (primary(a) === 0) {
      const resetA = a.agentPool?.timeUntilResetMs ?? Infinity;
      const resetB = b.agentPool?.timeUntilResetMs ?? Infinity;
      if (resetA !== resetB) return resetA - resetB;
    }
    if (b.otherFraction !== a.otherFraction) return b.otherFraction - a.otherFraction;
    // On a full tie, stay on the active account rather than switching for nothing.
    if (activeEmail) {
      if (a.email === activeEmail) return -1;
      if (b.email === activeEmail) return 1;
    }
    return a.email.localeCompare(b.email);
  });

  return ranked[0] ?? null;
}

export function calculatePlanStats(snapshots: Snapshot[]): PlanStatistics {
  const plans: Record<string, number> = {};
  let totalAvailableCredits = 0;
  let totalMonthlyCredits = 0;
  const modelStats: Record<string, { totalRemainingFrac: number; count: number; exhaustedCount: number }> = {};

  for (const snap of snapshots) {
    const plan = snap.planType || 'Unknown';
    plans[plan] = (plans[plan] ?? 0) + 1;

    if (snap.promptCredits) {
      totalAvailableCredits += snap.promptCredits.available;
      totalMonthlyCredits += snap.promptCredits.monthly;
    }

    const add = (key: string, frac: number) => {
      const entry = modelStats[key] || { totalRemainingFrac: 0, count: 0, exhaustedCount: 0 };
      entry.totalRemainingFrac += frac;
      entry.count += 1;
      if (frac <= 0) entry.exhaustedCount += 1;
      modelStats[key] = entry;
    };
    // Pooled models share their group's buckets: one row per pool window, not per model.
    // Paused buckets (the 5h window once the weekly one is spent) are skipped.
    for (const g of snap.quotaGroups ?? []) {
      for (const b of g.buckets) if (!b.disabled) add(`${g.displayName} · ${b.window ?? b.displayName}`, b.remainingFraction ?? 0);
    }
    for (const m of snap.models) if (!m.groupName) add(m.label, fracOf(m));
  }

  const best = findHealthiestProfile(snapshots);

  return {
    totalProfiles: snapshots.length,
    plans,
    totalAvailableCredits,
    totalMonthlyCredits,
    modelStats,
    bestProfileForUse: best ? { email: best.email, avgQuotaPercentage: best.avgQuotaPercentage, agentPool: best.agentPool } : undefined,
  };
}

export function cmdStats(json: boolean, reset: boolean): void {
  if (reset) {
    clearUsageCache();
    console.log(`${green('cleared')} cached usage statistics`);
    return;
  }

  const index = loadIndex();
  const cache = loadUsageCache();
  const knownEmails = new Set(index.profiles.filter((p) => !p.disabled).map((p) => p.email));
  const snapshots = Object.values(cache.snapshots).filter((s) => knownEmails.has(s.email));

  if (json) {
    const stats = calculatePlanStats(snapshots);
    console.log(JSON.stringify({ lastUpdated: cache.lastUpdated, stats, cachedSnapshots: snapshots }, null, 2));
    return;
  }

  if (snapshots.length === 0) {
    console.log(dim('no usage statistics cached yet. Run `agyp usage` to fetch model & plan data across accounts.'));
    return;
  }

  const stats = calculatePlanStats(snapshots);

  console.log(bold('agyp usage & plan statistics'));
  console.log(dim(`  based on data for ${snapshots.length} account(s), updated ${cache.lastUpdated.slice(0, 10)}\n`));

  console.log(bold('Subscription Plans'));
  for (const [plan, count] of Object.entries(stats.plans)) {
    console.log(`  ${cyan(plan.padEnd(20))} ${yellow(String(count).padStart(2))} profile(s)`);
  }

  if (stats.totalMonthlyCredits > 0) {
    const frac = stats.totalAvailableCredits / stats.totalMonthlyCredits;
    const pct = `${Math.round(frac * 100)}%`.padStart(4);
    console.log(bold('\nPrompt Credits (Combined)'));
    console.log(
      `  ${'Prompt credits'.padEnd(34)} ${bar(frac, 15)} ${pct} (${stats.totalAvailableCredits} / ${stats.totalMonthlyCredits} available)`,
    );
  }

  console.log(bold('\nQuota Pools (Average Across Accounts)'));
  for (const [model, data] of Object.entries(stats.modelStats).sort((a, b) => a[0].localeCompare(b[0]))) {
    const avgFrac = data.count > 0 ? data.totalRemainingFrac / data.count : 0;
    const exhaustedStr = data.exhaustedCount > 0 ? red(` (${data.exhaustedCount} exhausted)`) : '';
    const name = model.length > 32 ? model.slice(0, 31) + '…' : model;
    const pct = `${Math.round(avgFrac * 100)}%`.padStart(4);
    console.log(`  ${name.padEnd(34)} ${bar(avgFrac, 15)} ${pct} avg${exhaustedStr}`);
  }

  if (stats.bestProfileForUse) {
    console.log(bold('\nRecommended Profile'));
    const { email, agentPool: pool, avgQuotaPercentage } = stats.bestProfileForUse;
    const why = pool
      ? `${pool.name} ${Math.round(pool.fraction * 100)}%${pool.fraction < 1 && pool.window ? ` ${pool.window}` : ''}, the pool agy uses`
      : `${avgQuotaPercentage}% average capacity`;
    console.log(`  ${green('●')} ${bold(email)} ${dim(`(${why})`)}`);
  }
}

export function printActiveProfile(profile: { email: string; label?: string }, healthiest: HealthiestProfileResult): void {
  const labelStr = profile.label ? cyan(` (${profile.label})`) : '';
  const pct = (f: number) => `${Math.round(f * 100)}%`;
  const pool = healthiest.agentPool;
  const poolStr = pool
    ? `${pool.name} ${pct(pool.fraction)}` +
      (pool.fraction < 1 && pool.window ? ` ${pool.window}` : '') +
      (pool.fraction < 1 && pool.timeUntilResetMs ? `, resets in ${humanDuration(pool.timeUntilResetMs)}` : '')
    : `${healthiest.avgQuotaPercentage}% capacity`;
  const metricsStr = dim(`[${poolStr} · others ${pct(healthiest.otherFraction)}]`);
  console.log(`${green('active')} ${bold(profile.email)}${labelStr} ${metricsStr}`);
}
