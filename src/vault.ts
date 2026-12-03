/**
 * Profile storage.
 *
 * Two halves, deliberately split:
 *   - secrets  -> OS keyring, service `agy-profiler`, account = the email
 *   - metadata -> ~/.agy-profiler/profiles.json (no secrets, safe to read/back up)
 *
 * The index carries a *fingerprint* of each profile's refresh token so we can
 * answer "which profile is agy currently logged in as?" with a single keyring
 * read instead of decrypting every profile.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseBlob, readLiveRaw, writeLive } from './agy.js';
import { UserError } from './args.js';
import { fetchQuota, type Snapshot } from './google.js';
import * as keyring from './keyring.js';
import { ALL_COMMAND_NAMES, COMMAND_ALIASES, findBestMatch, formatSuggestion } from './suggest.js';

export const VAULT_SERVICE = 'agy-profiler';
/** Holds the outgoing credential while `agyp login` runs, so a crash can't lose it. */
export const PENDING_ACCOUNT = '_pending';

export interface ProfileMeta {
  email: string;
  label?: string;
  disabled?: boolean;
  /** sha256(refresh_token) truncated; identity check without exposing the token. */
  fingerprint: string;
  /** Cloud Code project, cached so quota lookups skip loadCodeAssist. */
  projectId?: string;
  addedAt: string;
  lastUsed?: string;
}

export interface VaultIndex {
  version: 1;
  /** Email of the profile we last installed into agy's keyring entry. */
  active?: string;
  profiles: ProfileMeta[];
}

export function vaultDir(): string {
  return process.env.AGYP_HOME || join(homedir(), '.agy-profiler');
}

export function secretsDir(): string {
  return join(vaultDir(), 'secrets');
}

export function indexPath(): string {
  return join(vaultDir(), 'profiles.json');
}

export function fingerprint(refreshToken: string): string {
  return createHash('sha256').update(refreshToken).digest('hex').slice(0, 16);
}

export function loadIndex(): VaultIndex {
  const path = indexPath();
  if (!existsSync(path)) return { version: 1, profiles: [] };
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as VaultIndex;
    if (!Array.isArray(parsed.profiles)) throw new Error('bad shape');
    return { version: 1, active: parsed.active, profiles: parsed.profiles };
  } catch {
    throw new Error(`${path} is corrupt; delete it to start over (secrets live in the keyring, not this file)`);
  }
}

export function saveIndex(index: VaultIndex): void {
  const dir = vaultDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = indexPath();
  const tmp = join(dir, `profiles.json.tmp.${process.pid}.${Date.now()}`);
  const data = JSON.stringify(index, null, 2) + '\n';
  try {
    writeFileSync(tmp, data, { mode: 0o600 });
    renameSync(tmp, target);
  } catch {
    writeFileSync(target, data, { mode: 0o600 });
    try {
      rmSync(tmp, { force: true });
    } catch {
      // ignore
    }
  }
}

function encodeAccount(account: string): string {
  return Buffer.from(account, 'utf8').toString('hex');
}

export function getSecret(email: string): string | null {
  try {
    const val = keyring.get(VAULT_SERVICE, email);
    if (val !== null) return val;
  } catch {
    // Keyring unavailable, fall back to file store
  }
  const file = join(secretsDir(), encodeAccount(email));
  if (existsSync(file)) {
    try {
      return readFileSync(file, 'utf8');
    } catch {
      return null;
    }
  }
  return null;
}

export function setSecret(email: string, raw: string): void {
  let keyringSuccess = false;
  try {
    keyring.set(VAULT_SERVICE, email, raw);
    keyringSuccess = true;
  } catch {
    // Keyring unavailable, fall back to file store
  }
  if (!keyringSuccess) {
    mkdirSync(secretsDir(), { recursive: true, mode: 0o700 });
    writeFileSync(join(secretsDir(), encodeAccount(email)), raw, { mode: 0o600 });
  } else {
    const file = join(secretsDir(), encodeAccount(email));
    if (existsSync(file)) {
      try {
        rmSync(file, { force: true });
      } catch {
        // ignore
      }
    }
  }
}

export function delSecret(email: string): void {
  try {
    keyring.del(VAULT_SERVICE, email);
  } catch {
    // Ignore keyring failure
  }
  const file = join(secretsDir(), encodeAccount(email));
  if (existsSync(file)) {
    try {
      rmSync(file, { force: true });
    } catch {
      // Ignore
    }
  }
}

export function activeEmail(index: VaultIndex): string | null {
  const raw = readLiveRaw();
  if (!raw) return null;
  try {
    const print = fingerprint(parseBlob(raw).token.refresh_token);
    return index.profiles.find((p) => p.fingerprint === print)?.email ?? null;
  } catch {
    return null;
  }
}

export function install(index: VaultIndex, profile: ProfileMeta): VaultIndex {
  requireEnabled(profile);
  const raw = getSecret(profile.email);
  if (!raw) {
    throw new UserError(
      `no stored credential for ${profile.email}; the keyring entry is missing. Run \`agyp login\` to re-add it.`,
    );
  }
  writeLive(raw);
  if (readLiveRaw() !== raw) throw new UserError('could not verify the installed credential');
  return { ...upsert(index, { ...profile, lastUsed: new Date().toISOString() }), active: profile.email };
}

export function requireEnabled(profile: ProfileMeta): void {
  if (profile.disabled) throw new UserError(`${profile.email} is disabled. Run \`agyp enable ${profile.email}\` first.`);
}

export function validateLabel(label: string, currentEmail?: string, index?: VaultIndex): string {
  const trimmed = label.trim();
  if (/^\d+$/.test(trimmed)) {
    throw new UserError('labels cannot be numbers only');
  }
  // Labels are typed as targets (`agyp use work`, `agyp work login`), so keep them shell- and parser-safe.
  if (!/^[a-z0-9][a-z0-9._-]{0,31}$/i.test(trimmed)) {
    throw new UserError('labels must be 1-32 characters: letters, digits, ".", "_" or "-", starting with a letter or digit');
  }
  const lower = trimmed.toLowerCase();
  if (lower === 'auto' || lower === 'best' || ALL_COMMAND_NAMES.includes(lower) || Object.hasOwn(COMMAND_ALIASES, lower)) {
    throw new UserError(`"${trimmed}" is a command name and cannot be used as a label`);
  }
  if (index) {
    const duplicate = index.profiles.find(
      (p) => p.email !== currentEmail && p.label?.toLowerCase() === trimmed.toLowerCase(),
    );
    if (duplicate) {
      throw new UserError(`label "${trimmed}" is already used by ${duplicate.email}`);
    }
  }
  return trimmed;
}

export async function snapshotFor(profile: ProfileMeta): Promise<{ snapshot: Snapshot; projectId?: string }> {
  const raw = getSecret(profile.email);
  if (!raw) throw new Error(`no stored credential for ${profile.email}`);
  const blob = parseBlob(raw);
  return fetchQuota(blob.token.refresh_token, profile.email, profile.projectId);
}

/**
 * Resolve a user-supplied target to a profile: exact email, 1-based list index,
 * label, or unambiguous email prefix.
 */
export function resolve(index: VaultIndex, target: string): ProfileMeta {
  const trimmed = target.trim();
  const byEmail = index.profiles.find((p) => p.email === trimmed);
  if (byEmail) return byEmail;

  if (/^\d+$/.test(trimmed)) {
    const at = index.profiles[Number(trimmed) - 1];
    if (!at) throw new Error(`no profile #${trimmed} (have ${index.profiles.length})`);
    return at;
  }

  const lower = trimmed.toLowerCase();
  const matches = index.profiles.filter(
    (p) => p.label?.toLowerCase() === lower || p.email.toLowerCase().startsWith(lower),
  );
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    throw new Error(`"${trimmed}" matches ${matches.map((m) => m.email).join(', ')}; please be more specific`);
  }
  const candidates: string[] = [];
  for (const p of index.profiles) {
    candidates.push(p.email);
    if (p.label) candidates.push(p.label);
  }
  const bestMatch = findBestMatch(trimmed, candidates);
  const suggestion = formatSuggestion(trimmed, bestMatch);
  throw new Error(`no profile matching "${trimmed}"${suggestion}. Run \`agyp list\` to view available profiles.`);
}

export function upsert(index: VaultIndex, meta: ProfileMeta): VaultIndex {
  const rest = index.profiles.filter((p) => p.email !== meta.email);
  return { ...index, profiles: [...rest, meta].sort((a, b) => a.email.localeCompare(b.email)) };
}

export function pickDefault(index: VaultIndex): ProfileMeta {
  const active = activeEmail(index);
  const chosen = index.profiles.find((p) => p.email === active) ?? index.profiles[0];
  if (!chosen) throw new UserError('no profiles found. Run `agyp adopt` or `agyp login`.');
  return chosen;
}
