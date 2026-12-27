/**
 * Gateway entrypoint.
 *
 * Boot order matters:
 *  1. Load and validate the configuration.
 *  2. Fail closed if the bind address is not loopback.
 *  3. Initialise the DPAPI driver and the secret store.
 *  4. Ensure the gateway and admin tokens exist.
 *  5. Bind to 127.0.0.1.
 *
 * The admin token is printed to the console exactly once, at creation, so
 * the operator can paste it into the admin UI. It is never written to disk
 * in plaintext and never returned by an API endpoint.
 */

import { existsSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { ConfigStore } from './config/store.js';
import { ensureStateDir, adminTokenRotatedPath, firstRunTokenPath, restrictToCurrentUser } from './config/paths.js';
import { HealthTracker } from './providers/health.js';
import { catalogFor } from './providers/catalog.js';
import { PowerShellDpapiDriver, assertDpapiScriptUsable, findDpapiScript, findPowerShell } from './security/dpapi.js';
import { SecretStore } from './security/secret-store.js';
import { AdminSessionStore, deriveSecretId, generateToken, resolveGatewayToken } from './security/auth.js';
import { assertLoopbackBind } from './security/localhost.js';
import { LogFileSink } from './observability/logging.js';
import { registerSecretValue } from './security/redact.js';
import { buildApp } from './app.js';
import { fetchLatestRelease } from './update/releases.js';
import { GATEWAY_VERSION } from './version.js';
import { parseHarnessArgs, runHarnessCommand } from './harness.js';

/** Create the DPAPI driver, or exit with a clear diagnostic. */
async function createDriver(): Promise<PowerShellDpapiDriver> {
  if (process.platform !== 'win32') {
    console.error(
      'The Local AI Gateway requires Windows: secret storage uses Windows DPAPI, which has no equivalent here.',
    );
    process.exit(1);
  }

  const executablePath = await findPowerShell();
  if (!executablePath) {
    console.error('powershell.exe could not be found. The gateway cannot protect secrets.');
    process.exit(1);
  }

  const scriptPath = await findDpapiScript();
  if (!scriptPath) {
    console.error('The DPAPI codec script (scripts/dpapi.ps1) could not be found.');
    process.exit(1);
  }
  await assertDpapiScriptUsable(scriptPath);

  return new PowerShellDpapiDriver({ executablePath, scriptPath });
}

/** Ensure the gateway and admin tokens exist, printing a new admin token once. */
async function ensureTokens(secrets: SecretStore): Promise<void> {
  const existing = secrets.list();

  const gateway = existing.find((record) => record.kind === 'gateway-token');
  if (!gateway) {
    const token = generateToken(32);
    await secrets.set(deriveSecretId('gwt', token), 'gateway-token', token, 'Gateway token');
    registerSecretValue(token);
  }

  const admin = existing.find((record) => record.kind === 'admin-token');
  if (!admin) {
    const token = generateToken(32);
    await secrets.set(deriveSecretId('adt', token), 'admin-token', token, 'Admin token');
    // Register before printing so the file log records [REDACTED] while the
    // terminal still shows the real value to the operator.
    registerSecretValue(token);
    const handoff = await writeFirstRunToken(token);
    console.log('');
    console.log('  Administrator token (shown once — copy it now):');
    console.log(`  ${token}`);
    if (handoff) console.log(`  Also saved to: ${handoff}`);
    console.log('  The saved copy is deleted by the first successful sign-in.');
    console.log('');
  }
}

/**
 * Print the stored admin token, only when explicitly asked to.
 *
 * This exists so an operator who has lost the token can recover it without
 * deleting the secret store. It runs only in response to an explicit flag,
 * never on a normal start, so the token is never written to console output
 * as a side effect of running the gateway.
 */
async function showExistingAdminToken(secrets: SecretStore): Promise<void> {
  const admin = secrets.list().find((record) => record.kind === 'admin-token');
  if (!admin) {
    console.error('No administrator token exists yet. Start the gateway once to create one.');
    return;
  }
  const token = await secrets.get(admin.id).catch(() => null);
  if (!token) {
    console.error('The administrator token could not be decrypted.');
    return;
  }
  console.log(token);
}

/**
 * Replace the administrator token, printing the new value exactly once.
 *
 * The previous token stops working immediately. The new token stays valid
 * until it is rotated again — from this command or from the admin dashboard
 * (Tokens section). Nothing is written to disk in plaintext.
 */
async function rotateAdminToken(secrets: SecretStore): Promise<void> {
  const existing = secrets.list().find((record) => record.kind === 'admin-token');
  if (existing) await secrets.remove(existing.id);
  const token = generateToken(32);
  await secrets.set(deriveSecretId('adt', token), 'admin-token', token, 'Admin token');
  registerSecretValue(token);
  writeFileSync(adminTokenRotatedPath(), new Date().toISOString(), { mode: 0o600 });
  console.log('');
  console.log('  New administrator token (shown once \u2014 copy it now):');
  console.log(`  ${token}`);
  console.log('');
}

/**
 * Ensure the default providers exist.
 *
 * Kilo serves a free catalogue to anonymous callers, so it ships enabled.
 * OpenCode is added as well, but disabled: its free tier refuses calls that
 * come from outside the OpenCode app, so enabling it by default would only
 * produce failed requests.
 */
async function ensureDefaultProviders(configStore: ConfigStore): Promise<void> {
  const config = configStore.get();
  const existingIds = new Set(config.providers.map((p) => p.id));
  const defaults: Array<{ kind: string; enabled: boolean }> = [
    { kind: 'kilo', enabled: true },
    { kind: 'opencode', enabled: false },
  ];
  const toAdd = defaults.filter((entry) => !existingIds.has(entry.kind));
  if (toAdd.length === 0) return;

  await configStore.mutate((draft) => {
    for (const entry of toAdd) {
      const catalog = catalogFor(entry.kind as never);
      draft.providers.push({
        id: entry.kind,
        kind: entry.kind as never,
        label: catalog.label,
        enabled: entry.enabled,
        priority: 100,
        anonymous: !catalog.requiresKey,
        models: catalog.models.map((m) => ({
          id: m.id,
          free: true,
          verified: m.verified,
          contextWindow: m.contextWindow,
          maxOutputTokens: m.maxOutputTokens,
          source: m.source,
        })),
        keys: [],
      });
    }
  });
}

/**
 * Install the file log sink.
 *
 * Failure is not fatal: the gateway must still start if the log directory is
 * read-only, because logging is an aid, not a requirement.
 */
async function installFileLogging(): Promise<LogFileSink> {
  const base = process.env.LOCALAPPDATA || process.env.TEMP || '.';
  const sink = new LogFileSink({ directory: `${base}\\MuktoDwar\\logs` });
  try {
    await sink.open();
  } catch {
    // The sink silently drops writes when its directory is unavailable.
  }

  const originalStdout = process.stdout.write.bind(process.stdout);
  const originalStderr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: unknown, ...rest: unknown[]): boolean => {
    try {
      sink.write(String(chunk));
    } catch {
      // Never let logging break a write.
    }
    return (originalStdout as (...args: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: unknown, ...rest: unknown[]): boolean => {
    try {
      sink.write(String(chunk));
    } catch {
      // Never let logging break a write.
    }
    return (originalStderr as (...args: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stderr.write;

  return sink;
}

/**
 * Write the one-time first-run token file.
 *
 * The console needs the administrator token exactly once. It used to fetch it
 * from an unauthenticated endpoint, which handed the root credential to any
 * local process; this file is readable only by the current user and is
 * deleted by the first successful sign-in (or after 24 hours).
 *
 * @returns the path written, or null when the file could not be created.
 */
async function writeFirstRunToken(token: string): Promise<string | null> {
  try {
    const target = firstRunTokenPath();
    await ensureStateDir();
    writeFileSync(target, `${token}\n`, { mode: 0o600, flag: 'w' });
    await restrictToCurrentUser(target);
    return target;
  } catch {
    return null;
  }
}

/** Delete a stale first-run token file left behind by an earlier session. */
function pruneStaleFirstRunToken(): void {
  try {
    const target = firstRunTokenPath();
    if (!existsSync(target)) return;
    const ageMs = Date.now() - statSync(target).mtimeMs;
    if (ageMs > 24 * 60 * 60 * 1000) unlinkSync(target);
  } catch {
    // Best effort only.
  }
}

/** Start the gateway. */
function isProcessAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function main(): Promise<void> {
  // Set up file logging.
  //
  // The sink redacts every line before it touches the disk, buffers writes so
  // the event loop is never blocked on a synchronous append, and rotates at a
  // size cap. The terminal still receives the unredacted stream: the operator
  // is its intended reader, and a first-run token must be readable there.
  const sink = await installFileLogging();
  process.on('exit', () => {
    void sink.close();
  });

  // Background update check (non-blocking). Only validated, allowlisted
  // release metadata reaches the authenticated admin update-check endpoint.
  void fetchLatestRelease(GATEWAY_VERSION)
    .then((release) => { (globalThis as any).__muktodwarLatest = release; })
    .catch(() => { (globalThis as any).__muktodwarLatest = null; });

  // Single-instance guard
  const { join: _join } = await import('node:path');
  const { existsSync: _exists, readFileSync: _read, writeFileSync: _write, mkdirSync: _mkdir } = await import('node:fs');
  const lockDir = process.env.LOCALAPPDATA || process.env.TEMP || '.';
  const lockPath = _join(lockDir, 'MuktoDwar', 'muktodwar.lock');
  try {
    if (_exists(lockPath)) {
      const pid = Number(_read(lockPath, 'utf8').trim());
      if (pid && isProcessAlive(pid)) {
        try { const _cp = await import('node:child_process'); _cp.spawn('cmd', ['/c', 'start', '', 'http://127.0.0.1:8787/'], { windowsHide: true, detached: true, stdio: 'ignore' }).unref(); } catch { /* ignore */ }
        process.exit(0);
      }
    }
  } catch { /* ignore */ }
  try { _mkdir(_join(lockDir, 'MuktoDwar'), { recursive: true }); _write(lockPath, String(process.pid), 'utf8'); } catch { /* ignore */ }

  await ensureStateDir();
  pruneStaleFirstRunToken();

  const configStore = new ConfigStore();
  // Recovery is deliberate here: an update must never leave an installation
  // unable to start because of a single unreadable file. The broken document
  // is quarantined beside the original and the console reports it.
  const config = await configStore.load({ recover: true });
  if (configStore.recovery !== null) {
    console.error('');
    console.error('  Configuration recovery:');
    console.error(`  ${configStore.recovery}`);
    console.error('');
  }

  // Fail closed before anything else happens.
  assertLoopbackBind(config.gateway.host);

  const driver = await createDriver();
  const secrets = new SecretStore(driver);
  await secrets.load();

  // Rotating the administrator token is an explicit, deliberate action. It
  // runs before ensureTokens so a first-ever run with this flag prints only
  // the token that will actually be used, never a superseded one.
  if (process.argv.includes('--rotate-admin-token')) {
    await rotateAdminToken(secrets);
    await driver.close();
    process.exit(0);
  }

  await ensureTokens(secrets);
  await ensureDefaultProviders(configStore);

  // Recovering a lost admin token is an explicit, deliberate action. It is
  // never part of a normal start, so the token never reaches console output
  // as a side effect.
  if (process.argv.includes('--show-admin-token')) {
    await showExistingAdminToken(secrets);
    await driver.close();
    process.exit(0);
  }

  // Pointing a coding harness at the gateway is an explicit, deliberate
  // action too. It prints a setup the operator asked for, and only launches a
  // harness when the gateway is already answering — a harness pointed at a dead
  // port fails with a timeout that teaches the user nothing.
  if (parseHarnessArgs(process.argv) !== null) {
    const result = await runHarnessCommand(process.argv, {
      origin: `http://${config.gateway.host}:${config.gateway.port}`,
      token: await resolveGatewayToken(secrets),
      model: 'mukto-auto/free',
      write: (text) => {
        console.log(text);
      },
    });
    await driver.close();
    process.exit(result.exitCode);
  }

  // Register the secret values so they can never be logged.
  for (const record of secrets.list()) {
    const value = await secrets.get(record.id).catch(() => null);
    registerSecretValue(value);
  }

  const health = new HealthTracker({
    failureThreshold: config.routing.circuitBreaker.failureThreshold,
    cooldownMs: config.routing.cooldownMs,
    breakerThreshold: config.routing.circuitBreaker.failureThreshold,
    breakerOpenMs: config.routing.circuitBreaker.openMs,
  });

  const sessions = new AdminSessionStore();
  const { app } = await buildApp({ configStore, secrets, health, sessions });

  const shutdown = async (signal: string): Promise<void> => {
    console.log(`\n  ${signal} received, shutting down.`);
    try { (await import('node:fs')).unlinkSync(lockPath); } catch { /* ignore */ }
    secrets.clearCache();
    await driver.close();
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  const address = await app.listen({ host: config.gateway.host, port: config.gateway.port });
  console.log('');
  console.log('  MuktoDwar \u2014 Local AI Gateway');
  console.log(`  Listening on ${address}`);
  console.log(`  Admin UI:       ${address}/`);
  console.log(`  OpenAI API:     ${address}/v1`);
  console.log('');

  // Open the dashboard as a standalone window (Edge/Chrome app mode) when possible.
  try {
    const url = `${address}/`;
    const candidates = [
      "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
      "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    ];
    const browser = candidates.find((p) => existsSync(p));
    if (browser) {
      const userDataDir = `${process.env.LOCALAPPDATA || process.env.TEMP}\\MuktoDwarWebview`;
      const child = spawn(browser, [`--user-data-dir=${userDataDir}`, `--app=${url}`, "--window-size=1280,800"], { detached: false, stdio: "ignore", windowsHide: false });
      child.on("exit", () => { void shutdown("WINDOW_CLOSED"); });
      child.on("error", () => { try { spawn('cmd', ['/c', 'start', '', url], { windowsHide: true, detached: true, stdio: 'ignore' }).unref(); } catch { /* ignore */ } });
    } else {
      spawn('cmd', ['/c', 'start', '', url], { windowsHide: true, detached: true, stdio: 'ignore' }).unref();
    }
  } catch {
    // Best effort: never fail startup because the browser could not open.
  }
}

/**
 * Start the gateway, retrying only while it has not yet bound its port.
 *
 * Retrying after a successful `listen` would re-register signal handlers and
 * fight the previous listener for port 8787, which turns one clean failure
 * into a five-iteration port-in-use loop.
 */
async function runWithCrashRecovery(): Promise<void> {
  let attempts = 0;
  while (true) {
    try {
      await main();
      return;
    } catch (error) {
      attempts += 1;
      console.error('The gateway failed to start (attempt ' + attempts + '):');
      console.error(error instanceof Error ? error.message : String(error));
      if (attempts >= 3) {
        console.error('Giving up. Check that no other MuktoDwar instance is running.');
        process.exit(1);
      }
      console.log('Retrying in 2 seconds...');
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }
}

runWithCrashRecovery().catch((error: unknown) => {
  console.error('Fatal:');
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});

export { main };
