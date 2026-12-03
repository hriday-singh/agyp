/**
 * Google Cloud Code API: the same endpoints Antigravity itself uses for quota.
 *
 * A profile's refresh token is enough to read that account's quota, so `agyp
 * usage --all` never has to touch the live `agy` credential or switch accounts.
 *
 * The OAuth client is Antigravity's own public desktop client. Its "secret" is
 * not a secret (it ships inside every agy binary), so we read it from the
 * installed binary instead of committing it here. Override with
 * ANTIGRAVITY_OAUTH_CLIENT_ID / _SECRET if Google ever rotates it.
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { agyPath, agyVersion, parseBlob } from './agy.js';
import { vaultDir } from './vault.js';

export const OAUTH = {
  clientId:
    process.env.ANTIGRAVITY_OAUTH_CLIENT_ID ||
    '1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com',
  tokenUrl: 'https://oauth2.googleapis.com/token',
  userInfoUrl: 'https://www.googleapis.com/oauth2/v3/userinfo',
};

export const CLOUDCODE = {
  baseUrl: process.env.ANTIGRAVITY_ENDPOINT || 'https://daily-cloudcode-pa.googleapis.com',
  // Exactly what agy 1.5.x sends to loadCodeAssist (captured via CLOUD_CODE_URL).
  metadata: { ideType: 'ANTIGRAVITY' },
};

/** Fallback when `agy --version` can't be read: a version Google accepts. */
const FALLBACK_AGY_VERSION = '1.5.20';

/**
 * The User-Agent agy itself sends. Google gates quota features on it:
 * retrieveUserQuotaSummary only returns the "Gemini Models" group (its weekly
 * and 5h buckets) for `antigravity/cli/<version>` with a recent version; a bare
 * `antigravity` gets the Claude/GPT group only.
 */
export function agyUserAgent(
  version: string | null,
  platform: string = process.platform,
  arch: string = process.arch,
): string {
  const os = platform === 'win32' ? 'windows' : platform;
  const goArch = arch === 'x64' ? 'amd64' : arch === 'ia32' ? '386' : arch;
  return `antigravity/cli/${version ?? FALLBACK_AGY_VERSION} (aidev_client; os_type=${os}; arch=${goArch}; auth_method=consumer)`;
}

let cachedUserAgent: string | undefined;
function userAgent(): string {
  // ponytail: one `agy --version` spawn per process, memoized.
  return (cachedUserAgent ??= agyUserAgent(agyVersion()));
}

export interface ModelQuota {
  label: string;
  /** Every model id that shares this label; they share one quota pool. */
  modelIds: string[];
  /**
   * Fraction of the pool left. Undefined only for unmetered pools (no fraction
   * and no reset time); see `fractionOf` for how an omitted 0 is recovered.
   */
  remainingPercentage?: number;
  isExhausted: boolean;
  resetTime?: string;
  timeUntilResetMs?: number;
  groupName?: string;
}

export interface QuotaBucket {
  bucketId: string;
  displayName: string;
  window?: string;
  remainingFraction?: number;
  resetTime?: string;
  timeUntilResetMs?: number;
  description?: string;
  /** The API pauses a bucket (e.g. the 5h window once the weekly one is spent). */
  disabled?: boolean;
}

export interface QuotaGroup {
  displayName: string;
  description?: string;
  buckets: QuotaBucket[];
}

export interface PromptCredits {
  available: number;
  monthly: number;
  remainingPercentage: number;
}

export interface Snapshot {
  email: string;
  planType?: string;
  promptCredits?: PromptCredits;
  models: ModelQuota[];
  quotaGroups?: QuotaGroup[];
  /** Model agy's agent runs by default; its pool is what a session actually drains. */
  defaultModelId?: string;
}

/**
 * The API speaks proto3 JSON, which omits zero values: an exhausted pool comes
 * back as `{ resetTime }` with no `remainingFraction`. A reset time with no
 * fraction is therefore 0; neither means an unmetered pool (undefined).
 */
export function fractionOf(q: { remainingFraction?: unknown; resetTime?: unknown }): number | undefined {
  if (typeof q.remainingFraction === 'number') return q.remainingFraction;
  return typeof q.resetTime === 'string' ? 0 : undefined;
}

/** Desktop OAuth client secrets embedded in a binary, in file order, deduped. */
export function secretsInBinary(bin: Buffer): string[] {
  const found = new Set<string>();
  const re = /^GOCSPX-[A-Za-z0-9_-]{28}/;
  for (let i = bin.indexOf('GOCSPX-'); i !== -1; i = bin.indexOf('GOCSPX-', i + 1)) {
    const m = re.exec(bin.toString('latin1', i, i + 35));
    if (m) found.add(m[0]);
  }
  return [...found];
}

interface SecretsCache {
  binPath: string;
  mtimeMs: number;
  size: number;
  secrets: string[];
}

function clientSecretsCachePath(): string {
  return join(vaultDir(), 'client_secrets.json');
}

function loadCachedSecrets(bin: string): string[] | null {
  try {
    const cachePath = clientSecretsCachePath();
    if (!existsSync(cachePath)) return null;
    const stat = statSync(bin);
    const data = JSON.parse(readFileSync(cachePath, 'utf8')) as SecretsCache;
    if (data.binPath === bin && data.mtimeMs === stat.mtimeMs && data.size === stat.size && Array.isArray(data.secrets) && data.secrets.length > 0) {
      return data.secrets;
    }
  } catch {
    // cache miss or corrupt
  }
  return null;
}

function saveCachedSecrets(bin: string, secrets: string[]): void {
  try {
    const stat = statSync(bin);
    const cache: SecretsCache = { binPath: bin, mtimeMs: stat.mtimeMs, size: stat.size, secrets };
    mkdirSync(vaultDir(), { recursive: true, mode: 0o700 });
    writeFileSync(clientSecretsCachePath(), JSON.stringify(cache, null, 2) + '\n', { mode: 0o600 });
  } catch {
    // non-fatal
  }
}

let cachedSecrets: string[] | undefined;
function clientSecrets(): string[] {
  const env = process.env.ANTIGRAVITY_OAUTH_CLIENT_SECRET;
  if (env) return [env];
  if (!cachedSecrets) {
    const bin = agyPath();
    if (bin) {
      const cached = loadCachedSecrets(bin);
      if (cached) {
        cachedSecrets = cached;
      } else {
        cachedSecrets = secretsInBinary(readFileSync(bin));
        if (cachedSecrets.length > 0) {
          saveCachedSecrets(bin, cachedSecrets);
        }
      }
    } else {
      cachedSecrets = [];
    }
  }
  if (!cachedSecrets.length) {
    throw new Error('could not find the OAuth client in the agy binary. Please install agy or set ANTIGRAVITY_OAUTH_CLIENT_SECRET.');
  }
  return cachedSecrets;
}

class RetryableRefreshError extends Error {}

async function exchangeToken(refreshToken: string): Promise<{ accessToken: string; expiresIn?: number; refreshToken?: string }> {
  // ponytail: agy ships more than one desktop client; try each until Google accepts it.
  const secrets = clientSecrets();
  let res!: Response;
  for (const secret of secrets) {
    res = await fetch(OAUTH.tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: OAUTH.clientId,
        client_secret: secret,
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
      }),
    });
    if (res.status !== 401) {
      if (res.ok && secrets[0] !== secret) secrets.unshift(...secrets.splice(secrets.indexOf(secret), 1));
      break;
    }
  }
  if (!res.ok) {
    const body = await res.json().catch(() => null) as { error?: unknown } | null;
    if (body?.error === 'invalid_grant') {
      throw new RetryableRefreshError('refresh token rejected. If this persists, sign in with `agyp login`.');
    }
    if (res.status === 429 || res.status >= 500) throw new RetryableRefreshError(`token refresh failed (HTTP ${res.status})`);
    throw new Error(`token refresh failed (HTTP ${res.status})`);
  }
  const json = (await res.json()) as { access_token?: unknown; expires_in?: unknown; refresh_token?: unknown } | null;
  if (typeof json?.access_token !== 'string' || !json.access_token) throw new Error('token refresh returned no access_token');
  return {
    accessToken: json.access_token,
    expiresIn: typeof json.expires_in === 'number' ? json.expires_in : undefined,
    refreshToken: typeof json.refresh_token === 'string' && json.refresh_token ? json.refresh_token : undefined,
  };
}

export async function refreshAccessToken(refreshToken: string): Promise<string> {
  return (await exchangeToken(refreshToken)).accessToken;
}

export async function renewCredential(raw: string): Promise<string> {
  const blob = parseBlob(raw);
  const result = await exchangeToken(blob.token.refresh_token).catch(async (err: unknown) => {
    if (!(err instanceof RetryableRefreshError || err instanceof TypeError)) throw err;
    await new Promise((resolve) => setTimeout(resolve, 500));
    return exchangeToken(blob.token.refresh_token);
  });
  if (!result.expiresIn || !Number.isFinite(result.expiresIn) || result.expiresIn <= 0) {
    throw new Error('token refresh returned an invalid expiry');
  }
  blob.token.access_token = result.accessToken;
  blob.token.expiry = new Date(Date.now() + result.expiresIn * 1000).toISOString();
  if (result.refreshToken) blob.token.refresh_token = result.refreshToken;
  return JSON.stringify(blob);
}

export async function fetchEmail(accessToken: string): Promise<string> {
  const res = await fetch(OAUTH.userInfoUrl, { headers: { Authorization: `Bearer ${accessToken}` } });
  if (!res.ok) throw new Error(`userinfo failed: ${res.status}`);
  const json = (await res.json()) as { email?: string };
  if (!json.email) throw new Error('userinfo returned no email');
  return json.email;
}

async function cloudCode(path: string, accessToken: string, body: unknown): Promise<Record<string, unknown>> {
  const primaryUrl = CLOUDCODE.baseUrl;
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json',
    'User-Agent': userAgent(),
  };

  let primaryRes: Response | undefined;
  try {
    primaryRes = await fetch(`${primaryUrl}${path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    if (primaryRes.ok) {
      return (await primaryRes.json()) as Record<string, unknown>;
    }
  } catch {
    // Network / DNS error on primaryUrl
  }

  // Attempt fallback once if primary was daily-cloudcode-pa and custom endpoint is not set
  if (primaryUrl.includes('daily-cloudcode-pa') && !process.env.ANTIGRAVITY_ENDPOINT) {
    const fallbackUrl = 'https://cloudcode-pa.googleapis.com';
    try {
      const fallbackRes = await fetch(`${fallbackUrl}${path}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      });
      if (fallbackRes.ok) {
        return (await fallbackRes.json()) as Record<string, unknown>;
      }
      primaryRes = fallbackRes;
    } catch {
      // Fallback network error
    }
  }

  if (primaryRes) {
    throw new Error(`${path} failed: ${primaryRes.status} ${(await primaryRes.text()).slice(0, 200)}`);
  }
  throw new Error(`${path} network request failed`);
}

export function loadCodeAssist(accessToken: string) {
  return cloudCode('/v1internal:loadCodeAssist', accessToken, { metadata: CLOUDCODE.metadata });
}

export function fetchAvailableModels(accessToken: string, projectId?: string) {
  return cloudCode('/v1internal:fetchAvailableModels', accessToken, projectId ? { project: projectId } : {});
}

export function retrieveUserQuotaSummary(accessToken: string, projectId?: string) {
  return cloudCode('/v1internal:retrieveUserQuotaSummary', accessToken, projectId ? { project: projectId } : {});
}

export function extractProjectId(loadResponse: Record<string, unknown>): string | undefined {
  const value = loadResponse['cloudaicompanionProject'];
  if (typeof value === 'string' && value.length > 0) return value;
  if (value && typeof value === 'object' && 'id' in value) {
    const id = (value as { id?: unknown }).id;
    if (typeof id === 'string' && id.length > 0) return id;
  }
  return undefined;
}

/**
 * Internal models (`chat_*`, `tab_*`, `rev*`) and anything without a display
 * name is plumbing the IDE uses, not something you pick in a session.
 */
export function shouldShowModel(modelId: string, model: { quotaInfo?: unknown; displayName?: string }): boolean {
  if (modelId.startsWith('chat_') || modelId.startsWith('tab_') || modelId.startsWith('rev')) return false;
  if (modelId.includes('mquery')) return false;
  return Boolean(model.quotaInfo) && Boolean(model.displayName);
}

export function parseQuotaGroups(
  quotaSummaryResponse?: Record<string, unknown>,
  now = Date.now(),
): QuotaGroup[] | undefined {
  if (!quotaSummaryResponse || !Array.isArray(quotaSummaryResponse['groups'])) return undefined;

  const rawGroups = quotaSummaryResponse['groups'] as Array<Record<string, unknown>>;
  const groups: QuotaGroup[] = [];

  for (const rawG of rawGroups) {
    const displayName = typeof rawG['displayName'] === 'string' ? rawG['displayName'] : 'Quota Group';
    const description = typeof rawG['description'] === 'string' ? rawG['description'] : undefined;
    const rawBuckets = Array.isArray(rawG['buckets']) ? (rawG['buckets'] as Array<Record<string, unknown>>) : [];
    const buckets: QuotaBucket[] = [];

    for (const rawB of rawBuckets) {
      const bucketId = typeof rawB['bucketId'] === 'string' ? rawB['bucketId'] : 'quota-bucket';
      const bDisplayName = typeof rawB['displayName'] === 'string' ? rawB['displayName'] : bucketId;
      const window = typeof rawB['window'] === 'string' ? rawB['window'] : undefined;
      const resetTime = typeof rawB['resetTime'] === 'string' ? rawB['resetTime'] : undefined;
      const resetMs = resetTime ? new Date(resetTime).getTime() - now : NaN;
      const remainingFraction = fractionOf(rawB);
      const desc = typeof rawB['description'] === 'string' ? rawB['description'] : undefined;

      buckets.push({
        bucketId,
        displayName: bDisplayName,
        window,
        remainingFraction,
        resetTime,
        timeUntilResetMs: Number.isFinite(resetMs) && resetMs > 0 ? resetMs : undefined,
        description: desc,
        disabled: rawB['disabled'] === true || undefined,
      });
    }

    groups.push({ displayName, description, buckets });
  }

  return groups.length > 0 ? groups : undefined;
}

export function matchModelToGroup(modelId: string, label: string, groups: QuotaGroup[]): QuotaGroup | undefined {
  const mid = modelId.toLowerCase();
  const lbl = label.toLowerCase();

  for (const group of groups) {
    const gName = group.displayName.toLowerCase();
    const gDesc = (group.description || '').toLowerCase();

    if (gName.includes('gemini') || gDesc.includes('gemini')) {
      if (mid.includes('gemini') || lbl.includes('gemini')) return group;
    }
    if (gName.includes('claude') || gDesc.includes('claude') || gName.includes('gpt') || gDesc.includes('gpt')) {
      if (mid.includes('claude') || lbl.includes('claude') || mid.includes('gpt') || lbl.includes('gpt')) return group;
    }
  }

  for (const group of groups) {
    const text = (group.displayName + ' ' + (group.description || '')).toLowerCase();
    const words = text.split(/[\s,:\(\)]+/).filter((w) => w.length > 3 && !['models', 'within', 'this', 'group'].includes(w));
    for (const w of words) {
      if (mid.includes(w) || lbl.includes(w)) return group;
    }
  }

  return undefined;
}

interface RawModel {
  displayName?: string;
  label?: string;
  recommended?: boolean;
  quotaInfo?: { remainingFraction?: number; isExhausted?: boolean; resetTime?: string };
}

export function parseSnapshot(
  loadResponse: Record<string, unknown>,
  modelsResponse: Record<string, unknown>,
  email: string,
  now = Date.now(),
  quotaSummaryResponse?: Record<string, unknown>,
): Snapshot {
  const quotaGroups = parseQuotaGroups(quotaSummaryResponse, now);
  const grouped = new Map<string, ModelQuota>();
  const raw = (modelsResponse['models'] ?? {}) as Record<string, RawModel>;
  const picker = pickerModelIds(modelsResponse);

  for (const [modelId, model] of Object.entries(raw)) {
    if (picker ? !picker.has(modelId) || !model.quotaInfo : !shouldShowModel(modelId, model)) continue;
    const quota = model.quotaInfo;
    const label = model.displayName || model.label || tieredLabel(modelId);
    const existing = grouped.get(label);

    const matchedGroup = quotaGroups ? matchModelToGroup(modelId, label, quotaGroups) : undefined;
    let remainingFraction = quota ? fractionOf(quota) : undefined;
    let resetTime = quota?.resetTime;
    let isExhausted = Boolean(quota?.isExhausted || remainingFraction === 0);
    // A paused bucket's fraction is stale; it does not limit anything right now.
    const liveBuckets = matchedGroup?.buckets.filter((b) => !b.disabled) ?? [];

    if (matchedGroup && liveBuckets.length > 0) {
      const minBucket = liveBuckets.reduce(
        (min, b) => ((b.remainingFraction ?? 1) < (min.remainingFraction ?? 1) ? b : min),
        liveBuckets[0]!,
      );
      remainingFraction = minBucket.remainingFraction;
      if ((minBucket.remainingFraction ?? 1) < 1) {
        resetTime = minBucket.resetTime;
      } else {
        const futureBuckets = liveBuckets.filter((b) => b.timeUntilResetMs !== undefined);
        if (futureBuckets.length > 0) {
          futureBuckets.sort((a, b) => (a.timeUntilResetMs ?? 0) - (b.timeUntilResetMs ?? 0));
          resetTime = futureBuckets[0]!.resetTime;
        }
      }
      isExhausted = liveBuckets.some((b) => b.remainingFraction !== undefined && b.remainingFraction <= 0);
    }

    const mergedResetTime = earliest(existing?.resetTime, resetTime);
    const resetMs = mergedResetTime ? new Date(mergedResetTime).getTime() - now : NaN;
    const finalFrac =
      remainingFraction !== undefined && existing?.remainingPercentage !== undefined
        ? Math.min(remainingFraction, existing.remainingPercentage)
        : (remainingFraction ?? existing?.remainingPercentage);

    grouped.set(label, {
      label,
      modelIds: [...(existing?.modelIds ?? []), modelId],
      remainingPercentage: finalFrac,
      isExhausted: (existing?.isExhausted ?? false) || isExhausted,
      resetTime: mergedResetTime,
      timeUntilResetMs: Number.isFinite(resetMs) && resetMs > 0 ? resetMs : undefined,
      groupName: matchedGroup?.displayName ?? existing?.groupName,
    });
  }

  const models = [...grouped.values()].sort((a, b) => a.label.localeCompare(b.label));

  const planInfo = loadResponse['planInfo'] as { planType?: string; monthlyPromptCredits?: number } | undefined;
  const paidTier = loadResponse['paidTier'] as { id?: string; name?: string } | undefined;
  const currentTier = loadResponse['currentTier'] as { id?: string; name?: string } | undefined;
  const available = loadResponse['availablePromptCredits'] as number | undefined;
  const monthly = planInfo?.monthlyPromptCredits;
  const promptCredits =
    monthly !== undefined && available !== undefined
      ? { available, monthly, remainingPercentage: monthly > 0 ? available / monthly : 0 }
      : undefined;

  return {
    email,
    planType: paidTier?.name ?? planInfo?.planType ?? currentTier?.name ?? currentTier?.id,
    promptCredits,
    models,
    quotaGroups,
    defaultModelId:
      typeof modelsResponse['defaultAgentModelId'] === 'string' ? modelsResponse['defaultAgentModelId'] : undefined,
  };
}

/**
 * The models agy actually offers in its picker (`agy models`): `agentModelSorts`,
 * the flash/pro tiered Gemini ids, and recommended models the API leaves unnamed
 * because agy names them itself (`gemini-4-hydrogen-sonar` -> Gemini 4 Hydrogen).
 * The rest of `models` is legacy or background plumbing (flashLite, commit
 * messages, web search, image gen). Undefined if the API omits all of these.
 */
export function pickerModelIds(modelsResponse: Record<string, unknown>): Set<string> | undefined {
  const sorts = modelsResponse['agentModelSorts'] as { groups?: { modelIds?: string[] }[] }[] | undefined;
  const tiered = modelsResponse['tieredModelIds'] as Record<string, string[]> | undefined;
  const models = (modelsResponse['models'] ?? {}) as Record<string, RawModel>;
  const ids = [
    ...(sorts ?? []).flatMap((s) => (s.groups ?? []).flatMap((g) => g.modelIds ?? [])),
    ...(tiered?.['flash'] ?? []),
    ...(tiered?.['pro'] ?? []),
  ];
  if (ids.length === 0) return undefined;
  // ponytail: heuristic; switch to `agy models` id prefixes if Google starts naming these.
  for (const [id, m] of Object.entries(models)) {
    if (m.recommended && !m.displayName && m.quotaInfo && shouldShowModel(id, { quotaInfo: m.quotaInfo, displayName: id })) ids.push(id);
  }
  return new Set(ids);
}

/** `gemini-3.8-flash-tiered` -> `Gemini 3.8 Flash`; these ids ship without a display name. */
export function tieredLabel(modelId: string): string {
  return modelId
    .replace(/-(tiered|sonar)$/, '')
    .split('-')
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

function earliest(a: string | undefined, b: string | undefined): string | undefined {
  if (!a) return b;
  if (!b) return a;
  return Date.parse(a) <= Date.parse(b) ? a : b;
}

/** Refresh token -> full quota snapshot. Returns the project id so callers can cache it. */
export async function fetchQuota(
  refreshToken: string,
  email: string,
  cachedProjectId?: string,
): Promise<{ snapshot: Snapshot; projectId?: string }> {
  const accessToken = await refreshAccessToken(refreshToken);

  if (cachedProjectId) {
    const [loadResponse, modelsResponse, quotaSummaryResponse] = await Promise.all([
      loadCodeAssist(accessToken),
      fetchAvailableModels(accessToken, cachedProjectId),
      retrieveUserQuotaSummary(accessToken, cachedProjectId).catch(() => undefined),
    ]);
    const projectId = extractProjectId(loadResponse) ?? cachedProjectId;
    return {
      snapshot: parseSnapshot(loadResponse, modelsResponse, email, Date.now(), quotaSummaryResponse),
      projectId,
    };
  }

  const loadResponse = await loadCodeAssist(accessToken);
  const projectId = extractProjectId(loadResponse);
  const [modelsResponse, quotaSummaryResponse] = await Promise.all([
    fetchAvailableModels(accessToken, projectId),
    retrieveUserQuotaSummary(accessToken, projectId).catch(() => undefined),
  ]);
  return {
    snapshot: parseSnapshot(loadResponse, modelsResponse, email, Date.now(), quotaSummaryResponse),
    projectId,
  };
}
