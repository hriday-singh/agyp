#!/usr/bin/env node
/**
 * agyp: multi-account profile manager for the Antigravity (`agy`) CLI.
 *
 * See ARCHITECTURE.md for why this works the way it does. The short version:
 * `agy` keeps exactly one credential in the OS keyring, so a profile switch is
 * "swap that entry", and everything else in this file exists to make sure the
 * swap never loses or crosses tokens between accounts.
 */
import { readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import * as agy from './agy.js';
import { UserError, parseArgs } from './args.js';
import { guestBrowserEnv } from './browser.js';
import { describeDiff, loadCatalog, parseAgyModels, removeCatalog, trackCatalog } from './catalog.js';
import { fetchEmail, refreshAccessToken, renewCredential, type Snapshot } from './google.js';
import { COMMAND_HELP, HELP } from './help.js';
import * as keyring from './keyring.js';
import { bold, cyan, dim, green, red, renderSnapshot, spinner, yellow } from './render.js';
import { cmdSpinner } from './spinner.js';
import { cmdStats, findHealthiestProfile, printActiveProfile, recordUsageSnapshot, recordUsageSnapshots, removeUsageSnapshot, type HealthiestProfileResult } from './stats.js';
import { ALL_COMMAND_NAMES, COMMAND_ALIASES, findBestMatch, formatSuggestion } from './suggest.js';
import {
  PENDING_ACCOUNT, VAULT_SERVICE, activeEmail, delSecret, fingerprint,
  getSecret, indexPath, install, loadIndex, pickDefault, resolve, saveIndex,
  requireEnabled, secretsDir, setSecret, snapshotFor, upsert, validateLabel,
  type ProfileMeta, type VaultIndex,
} from './vault.js';

export { validateLabel } from './vault.js';

const now = () => new Date().toISOString();

function warn(message: string): void {
  console.error(`${yellow('warning')} ${message}`);
}

function info(message: string): void {
  console.error(dim(message));
}

/**
 * Persist the live credential back into whichever profile owns it, so token
 * refreshes (and mid-session re-logins) are never lost when we switch away.
 *
 * The fingerprint is the fast path. When it does not match anything we ask
 * Google who this token belongs to rather than guessing. Guessing could cause one
 * account's token to be saved under another account's profile.
 */
async function syncBack(index: VaultIndex): Promise<VaultIndex> {
  const raw = agy.readLiveRaw();
  if (!raw) return index;

  let blob: agy.AgyBlob;
  try {
    blob = agy.parseBlob(raw);
  } catch {
    warn('agy has a credential this tool cannot parse; leaving it alone');
    return index;
  }

  const print = fingerprint(blob.token.refresh_token);
  const byFingerprint = index.profiles.find((p) => p.fingerprint === print);
  if (byFingerprint) {
    setSecret(byFingerprint.email, raw);
    return { ...upsert(index, { ...byFingerprint, lastUsed: now() }), active: byFingerprint.email };
  }

  let email: string;
  try {
    email = await fetchEmail(await refreshAccessToken(blob.token.refresh_token));
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    warn(`agy holds a credential this tool does not recognise and could not identify (${reason}); left untouched`);
    return index;
  }

  const known = index.profiles.find((p) => p.email === email);
  if (!known) {
    warn(`agy is signed in as ${email}, which is not a saved profile. Run \`agyp adopt\` to save it.`);
    return index;
  }
  setSecret(email, raw);
  return { ...upsert(index, { ...known, fingerprint: print, lastUsed: now() }), active: email };
}

/** Undo a `login` that was interrupted before it could capture a new credential. */
function recoverPending(): void {
  const pending = getSecret(PENDING_ACCOUNT);
  if (!pending) return;
  if (agy.readLiveRaw()) return; // a login completed; the stale backup is harmless
  agy.writeLive(pending);
  delSecret(PENDING_ACCOUNT);
  warn('restored the credential saved before an interrupted `agyp login`');
}

function requireIdle(force: boolean): void {
  if (force || !agy.agyRunning()) return;
  throw new UserError(
    'agy is running. It rewrites its credential when the token refreshes, which would clobber the profile you are switching to.\n' +
      'Close it first, or pass --force if you are sure.',
  );
}

async function identify(raw: string): Promise<{ email: string; projectId?: string }> {
  const blob = agy.parseBlob(raw);
  const accessToken = await refreshAccessToken(blob.token.refresh_token);
  return { email: await fetchEmail(accessToken) };
}

// ---------------------------------------------------------------- commands

async function cmdAdopt(label: string | undefined): Promise<void> {
  const raw = agy.readLiveRaw();
  if (!raw) throw new UserError('agy is not signed in to an account. Run `agyp login` instead.');

  const stop = spinner('identifying account');
  let email: string;
  try {
    email = (await identify(raw)).email;
  } finally {
    stop();
  }
  const index = loadIndex();
  const validLabel = label ? validateLabel(label, email, index) : undefined;
  const existing = index.profiles.find((p) => p.email === email);
  setSecret(email, raw);
  const meta: ProfileMeta = {
    ...existing,
    email,
    label: validLabel ?? existing?.label,
    fingerprint: fingerprint(agy.parseBlob(raw).token.refresh_token),
    projectId: existing?.projectId,
    addedAt: existing?.addedAt ?? now(),
    lastUsed: now(),
  };
  saveIndex({ ...upsert(index, meta), active: email });
  console.log(`${green('saved')} ${bold(email)}${validLabel ? dim(` (${validLabel})`) : ''}`);
}

/**
 * Sign-in browser. Guest Chrome by default so the OAuth page neither picks up
 * nor leaves behind a session in your normal browser; `--default-browser` opts
 * back out, and we fall back to it silently-ish if Chrome is not installed.
 */
function browserEnv(useDefault: boolean): NodeJS.ProcessEnv | undefined {
  if (useDefault) return undefined;
  const env = guestBrowserEnv();
  if (!env) {
    warn('Chrome was not found; sign-in will open in your default browser.');
    return undefined;
  }
  info('Sign-in opens in a Chrome guest window (isolated from your normal profile).');
  return env;
}

async function cmdLogin(
  label: string | undefined,
  force: boolean,
  defaultBrowser: boolean,
  agyArgs: string[],
): Promise<void> {
  requireIdle(force);
  const stopSync = spinner('syncing current credential');
  let index: VaultIndex;
  try {
    index = await syncBack(loadIndex());
  } finally {
    stopSync();
  }

  const previous = agy.readLiveRaw();
  if (previous) {
    setSecret(PENDING_ACCOUNT, previous); // crash-safe: recoverPending() puts it back
    agy.clearLive();
  }

  info('Starting agy with no credential. Sign in, then exit agy to finish adding the profile.');
  try {
    agy.launchAgy(agyArgs, browserEnv(defaultBrowser));
  } catch (err) {
    if (previous) agy.writeLive(previous);
    delSecret(PENDING_ACCOUNT);
    throw err;
  }

  const fresh = agy.readLiveRaw();
  if (!fresh || fresh === previous) {
    if (previous) {
      agy.writeLive(previous);
      delSecret(PENDING_ACCOUNT);
      throw new UserError('no new sign-in detected; your previous account is still active');
    }
    throw new UserError('no sign-in detected');
  }

  const stopIdentify = spinner('identifying new account');
  let email: string;
  try {
    email = (await identify(fresh)).email;
  } finally {
    stopIdentify();
  }

  const validLabel = label ? validateLabel(label, email, index) : undefined;
  const existing = index.profiles.find((p) => p.email === email);
  setSecret(email, fresh);
  const finalLabel = validLabel ?? existing?.label;
  index = upsert(index, {
    ...existing,
    email,
    label: finalLabel,
    fingerprint: fingerprint(agy.parseBlob(fresh).token.refresh_token),
    projectId: existing?.projectId,
    addedAt: existing?.addedAt ?? now(),
    lastUsed: now(),
  });
  if (existing?.disabled) {
    if (previous) agy.writeLive(previous);
    else agy.clearLive();
  }
  saveIndex({ ...index, active: existing?.disabled ? activeEmail(index) ?? undefined : email });
  delSecret(PENDING_ACCOUNT);
  console.log(`${green(existing ? 're-authenticated' : 'added')} ${bold(email)}${finalLabel ? dim(` (${finalLabel})`) : ''}`);
}

function cmdList(json: boolean): void {
  const stop = spinner('loading profiles');
  let index: VaultIndex;
  let active: string | null;
  try {
    index = loadIndex();
    active = activeEmail(index);
  } finally {
    stop();
  }

  if (json) {
    console.log(JSON.stringify({ active, profiles: index.profiles }, null, 2));
    return;
  }
  if (index.profiles.length === 0) {
    console.log(dim('no profiles configured yet. Run `agyp adopt` to save your current account, or `agyp login` to add one.'));
    return;
  }
  index.profiles.forEach((profile, i) => {
    const marker = profile.email === active ? green('●') : dim('○');
    const label = profile.label ? cyan(` ${profile.label}`) : '';
    const used = profile.lastUsed ? dim(`  last used ${profile.lastUsed.slice(0, 10)}`) : '';
    const disabled = profile.disabled ? dim(' [disabled]') : '';
    console.log(`${marker} ${String(i + 1).padStart(2)}. ${profile.email.padEnd(30)}${label}${disabled}${used}`);
  });
  if (!active) warn('agy is not signed in as any saved profile. Run `agyp use <target>` or `agyp adopt`.');
}

async function cmdUse(target: string, force: boolean): Promise<void> {
  requireIdle(force);
  const stop = spinner('syncing credential');
  let index: VaultIndex;
  try {
    index = await syncBack(loadIndex());
  } finally {
    stop();
  }
  const profile = resolve(index, target);
  saveIndex(install(index, profile));
  console.log(`${green('active')} ${bold(profile.email)}`);
}

async function cmdRun(
  target: string | undefined,
  force: boolean,
  defaultBrowser: boolean,
  agyArgs: string[],
): Promise<never> {
  const stop = spinner('syncing credential');
  let index: VaultIndex;
  try {
    index = await syncBack(loadIndex());
  } finally {
    stop();
  }
  if (target) {
    requireIdle(force);
    const profile = resolve(index, target);
    index = install(index, profile);
    saveIndex(index);
    info(`running as ${profile.email}`);
  } else {
    const active = activeEmail(index);
    if (active) requireEnabled(resolve(index, active));
  }

  // If agy decides it needs a fresh sign-in mid-session, that page gets the same
  // guest window as `login` for the same reason.
  const code = agy.launchAgy(agyArgs, defaultBrowser ? undefined : (guestBrowserEnv() ?? undefined));
  // agy refreshes (or replaces) its token while running; capture that before exit.
  const stopBack = spinner('syncing profile updates');
  try {
    saveIndex(await syncBack(loadIndex()));
  } finally {
    stopBack();
  }
  process.exit(code);
}

async function resolveHealthiestProfile(
  index: VaultIndex,
): Promise<{ profile: ProfileMeta; healthiest: HealthiestProfileResult }> {
  if (index.profiles.length === 0) {
    throw new UserError('no profiles found. Run `agyp adopt` or `agyp login`.');
  }

  const enabled = index.profiles.filter((profile) => !profile.disabled);
  if (!enabled.length) throw new UserError('no enabled profiles available. Run `agyp enable <target>` first.');
  const stop = spinner('checking accounts for healthiest quota');
  const results = await Promise.allSettled(enabled.map(snapshotFor)).finally(stop);
  const validSnapshots: Snapshot[] = [];

  results.forEach((res) => {
    if (res.status === 'fulfilled') {
      validSnapshots.push(res.value.snapshot);
    }
  });
  recordUsageSnapshots(validSnapshots);

  if (validSnapshots.length === 0) {
    throw new UserError('failed to fetch quota for any profile. Check network connectivity.');
  }

  const active = activeEmail(index);
  const healthiest = findHealthiestProfile(validSnapshots, active);
  if (!healthiest) throw new UserError('no healthy profile found');
  const profile = resolve(index, healthiest.email);
  return { profile, healthiest };
}

function savedProfile(index: VaultIndex, email: string): ProfileMeta {
  const profile = index.profiles.find((entry) => entry.email === email);
  if (!profile) throw new UserError(`${email} is no longer a saved profile`);
  return profile;
}

async function cmdAutoUse(force: boolean): Promise<void> {
  requireIdle(force);
  const stopSync = spinner('syncing credential');
  let index: VaultIndex;
  try {
    index = await syncBack(loadIndex());
    saveIndex(index);
  } finally {
    stopSync();
  }

  const { profile, healthiest } = await resolveHealthiestProfile(index);
  const latest = loadIndex();
  requireIdle(force);
  saveIndex(install(latest, savedProfile(latest, profile.email)));
  printActiveProfile(profile, healthiest);
}

async function cmdAvailability(target: string, disabled: boolean, force: boolean): Promise<void> {
  let index = loadIndex();
  const email = resolve(index, target).email;
  if (disabled) {
    const synced = await syncBack(index);
    if (synced !== index) saveIndex(synced);
    index = synced;
  }
  let next = upsert(index, { ...savedProfile(index, email), disabled });
  let activated: string | undefined;
  if (disabled && activeEmail(index) === email) {
    requireIdle(force);
    if (!next.profiles.some((p) => !p.disabled)) {
      throw new UserError('this is the last enabled account. Enable another account before disabling it.');
    }
    const replacement = await resolveHealthiestProfile(next);
    requireIdle(force);
    if (activeEmail(index) !== email) throw new UserError('active account changed. Run disable again.');
    index = loadIndex();
    next = upsert(index, { ...savedProfile(index, email), disabled });
    next = install(next, savedProfile(next, replacement.profile.email));
    activated = replacement.profile.email;
  }
  saveIndex(next);
  console.log(`${disabled ? 'disabled' : 'enabled'} ${email}`);
  if (activated) console.log(`active ${activated}`);
}

async function cmdRefresh(target: string | undefined, force: boolean): Promise<void> {
  const before = loadIndex();
  const index = await syncBack(before);
  if (index !== before) saveIndex(index);
  const active = activeEmail(index);
  const selected = target ?? active;
  if (!selected) throw new UserError('no active saved account. Run `agyp refresh <target>`.');
  const profile = resolve(index, selected);
  const isActive = profile.email === active;
  if (isActive) requireIdle(force);
  const raw = getSecret(profile.email);
  if (!raw) throw new UserError(`no stored credential for ${profile.email}`);
  const stop = spinner(`refreshing ${profile.email}`);
  const fresh = await renewCredential(raw).finally(stop);
  const latest = loadIndex();
  const current = savedProfile(latest, profile.email);
  if ((activeEmail(latest) === profile.email) !== isActive || getSecret(profile.email) !== raw ||
      (isActive && agy.readLiveRaw() !== raw)) {
    throw new UserError('credential changed during refresh. Run refresh again.');
  }
  if (isActive) {
    requireIdle(force);
    agy.writeLive(fresh);
    if (agy.readLiveRaw() !== fresh) throw new UserError('could not verify the refreshed live credential');
  }
  setSecret(profile.email, fresh);
  saveIndex(upsert(latest, { ...current, fingerprint: fingerprint(agy.parseBlob(fresh).token.refresh_token) }));
  console.log(`refreshed ${profile.email}`);
}

async function cmdAutoRun(
  force: boolean,
  defaultBrowser: boolean,
  agyArgs: string[],
): Promise<never> {
  const stopSync = spinner('syncing credential');
  let index: VaultIndex;
  try {
    index = await syncBack(loadIndex());
    saveIndex(index);
  } finally {
    stopSync();
  }

  requireIdle(force);
  const { profile, healthiest } = await resolveHealthiestProfile(index);
  const latest = loadIndex();
  requireIdle(force);
  index = install(latest, savedProfile(latest, profile.email));
  saveIndex(index);
  printActiveProfile(profile, healthiest);

  const code = agy.launchAgy(agyArgs, defaultBrowser ? undefined : (guestBrowserEnv() ?? undefined));
  const stopBack = spinner('syncing profile updates');
  try {
    saveIndex(await syncBack(loadIndex()));
  } finally {
    stopBack();
  }
  process.exit(code);
}

async function cmdUsage(target: string | undefined, json: boolean, showModels = false): Promise<void> {
  const index = loadIndex();
  if (index.profiles.length === 0) throw new UserError('no profiles found. Run `agyp adopt` or `agyp login`.');

  // No target means every profile: the usual question is "how much is left across
  // my accounts", not "how much is left on the one agy happens to hold".
  const all = !target;
  const targets = all ? index.profiles : [resolve(index, target)];

  const stop = spinner(targets.length > 1 ? `checking ${targets.length} accounts` : `checking ${targets[0]!.email}`);
  const results = await Promise.allSettled(targets.map(snapshotFor)).finally(stop);
  const snapshots: (Snapshot & { disabled: boolean; error?: string })[] = [];
  const latest = loadIndex();
  let updated = latest;

  results.forEach((result, i) => {
    const email = targets[i]!.email;
    const profile = latest.profiles.find((p) => p.email === email);
    if (!profile) return;
    const disabled = Boolean(profile.disabled);
    if (result.status === 'rejected') {
      const reason = result.reason instanceof Error ? result.reason.message : String(result.reason);
      snapshots.push({ email, models: [], disabled, error: reason });
      if (!json) console.log(`${bold(email)}${disabled ? dim(' [disabled]') : ''}\n  ${red(reason)}`);
      return;
    }
    snapshots.push({ ...result.value.snapshot, disabled });
    if (result.value.projectId && result.value.projectId !== profile.projectId) {
      updated = upsert(updated, { ...profile, projectId: result.value.projectId });
    }
    if (!json) console.log(renderSnapshot(result.value.snapshot, showModels, disabled) + '\n');
  });

  recordUsageSnapshots(results.flatMap((r) => r.status === 'fulfilled' ? [r.value.snapshot] : []));
  if (updated !== latest) saveIndex(updated);
  if (json) console.log(JSON.stringify(all ? snapshots : snapshots[0], null, 2));
}

/**
 * Update agy, then say what moved. The quota view adapts to renames and removals
 * on its own; this command ensures model modifications are visible rather than silent.
 */
async function cmdUpdate(checkOnly: boolean, force: boolean): Promise<void> {
  const index = loadIndex();
  const profile = pickDefault(index);

  if (!checkOnly) {
    if (agy.agyRunning() && !force) {
      throw new UserError('agy is running. Close it before updating, or pass --force.');
    }
    const before = agy.agyVersion();
    if (agy.agyUpdating()) {
      // fixed 1s poll with a 5-minute ceiling; agy exposes no progress hook.
      const stopWait = spinner('agy is already updating itself in the background; waiting');
      const deadline = Date.now() + 5 * 60_000;
      try {
        while (agy.agyUpdating()) {
          if (Date.now() > deadline) throw new UserError('agy background update is still running after 5 minutes. Please try again later.');
          await new Promise((r) => setTimeout(r, 1000));
        }
      } finally {
        stopWait();
      }
    }
    const stopUpdate = spinner(`updating agy ${before ?? ''}`.trimEnd());
    const { code, output } = await agy
      .runAgyQuiet(['update'], (line) => stopUpdate.log(dim(line)))
      .finally(stopUpdate);
    if (code !== 0) throw new UserError(`agy update exited ${code}\n${output.trim()}`);
    const after = agy.agyVersion();
    console.log(
      after && before && after !== before
        ? `${green('updated')} agy ${before} -> ${after}`
        : `agy ${after ?? 'unknown'} ${dim('(already current)')}`,
    );
  }

  // The lineup is whatever agy's own picker offers, read from the binary we just installed.
  const stop = spinner('checking model lineup');
  const { code, output } = await agy.runAgyQuiet(['models']).finally(stop);
  const lineup = parseAgyModels(output);
  const count = Object.keys(lineup).length;
  if (count === 0) {
    const reason = output.split(/\r?\n/).map(agy.finalFrame).filter(Boolean).pop() ?? `agy models exited ${code}`;
    throw new UserError(`could not read the model lineup from agy: ${reason}`);
  }
  const owner = activeEmail(index) ?? profile.email;
  const firstSighting = loadCatalog(owner) === null;
  const changed = trackCatalog(owner, lineup);
  if (!changed) {
    const what = firstSighting ? 'baseline recorded' : 'no changes';
    console.log(dim(`models: ${what} for ${owner} (${count} available)`));
    return;
  }
  console.log(bold('\nmodel changes:'));
  for (const line of describeDiff(changed)) {
    const tint = line.startsWith('+') ? green : line.startsWith('-') ? red : yellow;
    console.log('  ' + tint(line));
  }
  console.log(dim('\nNo action needed; quota tracks whatever the API reports.'));
}

async function cmdStatus(json: boolean): Promise<void> {
  const index = loadIndex();
  const raw = agy.readLiveRaw();
  const active = activeEmail(index);

  let expiry: string | undefined;
  let unknownEmail: string | undefined;
  if (raw) {
    try {
      expiry = agy.parseBlob(raw).token.expiry;
    } catch {
      /* reported below as unparseable */
    }
    if (!active) {
      const stop = spinner('identifying the signed-in account');
      try {
        unknownEmail = (await identify(raw).finally(stop)).email;
      } catch {
        /* offline; leave undefined */
      }
    }
  }

  if (json) {
    console.log(
      JSON.stringify(
        { signedIn: Boolean(raw), activeProfile: active, unknownAccount: unknownEmail, accessTokenExpiry: expiry, profiles: index.profiles.length },
        null,
        2,
      ),
    );
    return;
  }

  if (!raw) {
    console.log(`agy: ${red('not signed in')}`);
  } else if (active) {
    console.log(`agy: ${green('signed in')} as ${bold(active)}`);
  } else {
    console.log(`agy: ${yellow('signed in')} as ${bold(unknownEmail ?? 'an unrecognised account')} ${dim('(not a saved profile; run `agyp adopt`)')}`);
  }
  if (expiry) {
    const ms = new Date(expiry).getTime() - Date.now();
    console.log(dim(`  access token ${ms > 0 ? 'valid' : 'expired'}; agy refreshes it automatically`));
  }
  console.log(dim(`  ${index.profiles.length} profile(s), index at ${indexPath()}`));
}

async function cmdRemove(target: string): Promise<void> {
  const stop = spinner(`removing profile ${target}`);
  let profileEmail = '';
  try {
    const index = loadIndex();
    const profile = resolve(index, target);
    profileEmail = profile.email;
    if (activeEmail(index) === profile.email) {
      warn(`${profile.email} is the account agy is currently using; it stays signed in until you switch or log out`);
    }
    delSecret(profile.email);
    removeCatalog(profile.email);
    removeUsageSnapshot(profile.email);
    saveIndex({
      ...index,
      active: index.active === profile.email ? undefined : index.active,
      profiles: index.profiles.filter((p) => p.email !== profile.email),
    });
  } finally {
    stop();
  }
  console.log(`${green('removed')} ${profileEmail}`);
}

export function cmdLabel(target: string, newLabel: string | undefined, clear: boolean): void {
  const index = loadIndex();
  const profile = resolve(index, target);

  if (clear) {
    if (!profile.label) {
      console.log(dim(`${profile.email} has no label to clear`));
      return;
    }
    const updated = { ...profile, label: undefined };
    saveIndex(upsert(index, updated));
    console.log(`${green('cleared label')} for ${bold(profile.email)}`);
    return;
  }

  if (newLabel !== undefined && newLabel !== '') {
    const valid = validateLabel(newLabel, profile.email, index);
    const updated = { ...profile, label: valid };
    saveIndex(upsert(index, updated));
    console.log(`${green('labeled')} ${bold(profile.email)} as ${cyan(valid)}`);
    return;
  }

  if (profile.label) {
    console.log(`${bold(profile.email)} is labeled ${cyan(profile.label)}`);
  } else {
    console.log(`${bold(profile.email)} has no label`);
  }
}

function cmdDoctor(): void {
  const stop = spinner('running health checks');
  stop();
  const backend = keyring.backendAvailable();
  const line = (ok: boolean, text: string) => console.log(`${ok ? green('ok  ') : red('fail')} ${text}`);

  if (backend.ok) {
    line(true, `keyring: ${keyring.backendName()}`);
  } else {
    line(true, `storage: file storage fallback (${backend.detail})`);
  }

  const path = agy.agyPath();
  line(Boolean(path), `agy binary: ${path ?? 'not found on PATH'}`);

  const major = Number(process.versions.node.split('.')[0]);
  line(major >= 20, `node ${process.versions.node}${major >= 20 ? '' : ' (need >= 20.12, see package.json engines)'}`);

  try {
    const index = loadIndex();
    line(true, `vault: ${index.profiles.length} profile(s) at ${indexPath()}`);
    const orphans = index.profiles.filter((p) => !getSecret(p.email));
    if (orphans.length > 0) {
      line(false, `keyring entries missing for: ${orphans.map((o) => o.email).join(', ')}. Run \`agyp login\` to re-add.`);
    }
  } catch (err) {
    line(false, err instanceof Error ? err.message : String(err));
  }

  const isRunning = agy.agyRunning();
  line(!isRunning, isRunning ? 'agy is running: switching is blocked' : 'agy is not running');
  if (backend.ok) {
    console.log(dim(`  secrets stored under keyring service "${VAULT_SERVICE}"`));
  } else {
    console.log(dim(`  secrets stored in ${secretsDir()}`));
  }
}

// ---------------------------------------------------------------- entrypoint

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const { command, positional, flags, options, passthrough } = parseArgs(argv);
  const primaryCommand = COMMAND_ALIASES[command] ?? command;

  if (flags.has('version') || command === '-v' || command === 'version') {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
    console.log(`agyp ${pkg.version}`);
    return;
  }

  if (flags.has('help') || command === 'help') {
    const topic = command === 'help' ? positional[0] : command;
    const resolvedTopic = topic ? (COMMAND_ALIASES[topic] ?? topic) : undefined;
    if (resolvedTopic && COMMAND_HELP[resolvedTopic]) {
      console.log(COMMAND_HELP[resolvedTopic]);
    } else {
      console.log(HELP);
    }
    return;
  }

  const defaultBrowser = flags.has('default-browser');
  const force = flags.has('force');
  const json = flags.has('json');
  const label = options.get('label');
  const target = positional[0];

  if (command !== 'doctor' && primaryCommand !== 'doctor') recoverPending();

  switch (primaryCommand) {
    case 'adopt':
      return cmdAdopt(label);
    case 'login':
      return cmdLogin(label, force, defaultBrowser, passthrough);
    case 'list':
      return cmdList(json);
    case 'enable':
    case 'disable':
      if (!target) throw new UserError(`${primaryCommand}: which profile? \`agyp list\` to see them`);
      return cmdAvailability(target, primaryCommand === 'disable', force);
    case 'refresh':
      return cmdRefresh(target, force);
    case 'use':
      if (flags.has('auto') || flags.has('best') || target === 'auto' || target === 'best') return cmdAutoUse(force);
      if (!target) throw new UserError('use: which profile? `agyp list` to see them');
      return cmdUse(target, force);
    case 'run':
      if (flags.has('auto') || flags.has('best') || target === 'auto' || target === 'best') {
        return cmdAutoRun(force, defaultBrowser, passthrough);
      }
      return cmdRun(target, force, defaultBrowser, passthrough);
    case 'auto':
      if (target === 'run') return cmdAutoRun(force, defaultBrowser, passthrough);
      return cmdAutoUse(force);
    case 'autorun':
      return cmdAutoRun(force, defaultBrowser, passthrough);
    case 'usage':
      return cmdUsage(flags.has('all') ? undefined : target, json, flags.has('models'));
    case 'update':
      return cmdUpdate(flags.has('check'), force);
    case 'status':
      return cmdStatus(json);
    case 'label':
      if (!target) throw new UserError('label: which profile? `agyp list` to see them');
      return cmdLabel(target, positional[1], flags.has('clear'));
    case 'remove':
      if (!target) throw new UserError('remove: which profile?');
      return cmdRemove(target);
    case 'doctor':
      return cmdDoctor();
    case 'stats':
      return cmdStats(json, flags.has('reset') || flags.has('clear'));
    case 'spinner':
      return cmdSpinner(target);
    default: {
      const bestMatch = findBestMatch(command, ALL_COMMAND_NAMES);
      const suggestion = formatSuggestion(command, bestMatch);
      throw new UserError(`unknown command "${command}"${suggestion}. Run \`agyp help\` to view commands.`);
    }
  }
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`${red('error')} ${message}`);
  if (process.env.DEBUG && err instanceof Error && err.stack) {
    console.error(dim(err.stack));
  }
  process.exit(1);
});
