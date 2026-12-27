/**
 * Harness setup, from the runtime application itself.
 *
 * A coding harness (Claude Code, Codex CLI, OpenCode) needs three values and,
 * for two of them, one environment variable that has to be named exactly right.
 * Getting that wrong is the most common reason a harness "does not work", and
 * it is a documentation problem the application can solve instead.
 *
 *   mukto-dwar.exe --harness                       list the harnesses
 *   mukto-dwar.exe --harness claude-code           print the setup
 *   mukto-dwar.exe --harness claude-code --launch  set the environment and start it
 *
 * The generation is pure and separately tested; the launch is a thin, explicit
 * wrapper that refuses to start a harness when the gateway is not listening,
 * because a harness pointed at a dead port produces a confusing timeout rather
 * than a useful error.
 */

import { spawn } from 'node:child_process';

/** Identifiers accepted by `--harness`. */
export type HarnessId = 'claude-code' | 'codex' | 'opencode' | 'cline' | 'generic';

/** Values every harness setup needs. */
export interface HarnessSetupInput {
  /** The gateway origin, e.g. `http://127.0.0.1:8787`. No trailing slash. */
  readonly origin: string;
  /** The gateway token. Printed only because the operator asked for it. */
  readonly token: string;
  /** The model alias or id the harness should request. */
  readonly model: string;
}

/** One harness the application knows how to configure. */
export interface HarnessDefinition {
  readonly id: HarnessId;
  readonly label: string;
  /** The executable to launch, when `--launch` is used. */
  readonly command: string;
  /** What the operator has to do that the application cannot do for them. */
  readonly note: string;
  /** The protocol the harness speaks. */
  readonly protocol: 'anthropic-messages' | 'openai-chat';
}

/** The harnesses this build knows about, in the order they are listed. */
export const HARNESSES: readonly HarnessDefinition[] = Object.freeze([
  {
    id: 'claude-code',
    label: 'Claude Code',
    command: 'claude',
    protocol: 'anthropic-messages',
    note: 'ANTHROPIC_BASE_URL takes no /v1 suffix: Claude Code appends /v1/messages itself.',
  },
  {
    id: 'codex',
    label: 'Codex CLI',
    command: 'codex',
    protocol: 'openai-chat',
    note: 'Codex needs the config.toml block below, with wire_api = "chat". The environment variable alone is not enough.',
  },
  {
    id: 'opencode',
    label: 'OpenCode',
    command: 'opencode',
    protocol: 'openai-chat',
    note: 'OpenCode also accepts the same values in its own config file; see docs/connect-a-client.md.',
  },
  {
    id: 'cline',
    label: 'Cline / Roo Code',
    command: '',
    protocol: 'openai-chat',
    note: 'A VS Code extension is configured in its own settings panel, not from a shell.',
  },
  {
    id: 'generic',
    label: 'Any OpenAI-compatible client',
    command: '',
    protocol: 'openai-chat',
    note: 'Base URL, API key and model — that is all any OpenAI-compatible client needs.',
  },
]);

/** Look a harness up by id, accepting a few friendly aliases. */
export function findHarness(name: string): HarnessDefinition | null {
  const wanted = name.trim().toLowerCase();
  const aliases: Record<string, HarnessId> = {
    claude: 'claude-code',
    'claude-code': 'claude-code',
    claudecode: 'claude-code',
    codex: 'codex',
    'codex-cli': 'codex',
    opencode: 'opencode',
    cline: 'cline',
    roo: 'cline',
    'roo-code': 'cline',
    generic: 'generic',
    openai: 'generic',
  };
  const id = aliases[wanted];
  return id === undefined ? null : (HARNESSES.find((harness) => harness.id === id) ?? null);
}

/**
 * The environment a harness needs.
 *
 * Both credentials are exported for Claude Code: some versions read
 * `ANTHROPIC_AUTH_TOKEN`, others `ANTHROPIC_API_KEY`, and the gateway accepts
 * either header. Setting both removes a version-dependent footgun.
 */
export function harnessEnv(harness: HarnessDefinition, input: HarnessSetupInput): Record<string, string> {
  switch (harness.id) {
    case 'claude-code':
      return {
        ANTHROPIC_BASE_URL: input.origin,
        ANTHROPIC_AUTH_TOKEN: input.token,
        ANTHROPIC_API_KEY: input.token,
        ANTHROPIC_MODEL: input.model,
      };
    case 'codex':
      return { MUKTODWAR_TOKEN: input.token };
    case 'opencode':
    case 'cline':
    case 'generic':
      return {
        OPENAI_BASE_URL: `${input.origin}/v1`,
        OPENAI_API_KEY: input.token,
        OPENAI_MODEL: input.model,
      };
  }
}

/** The `config.toml` block Codex CLI needs. */
export function codexConfigToml(input: HarnessSetupInput): string {
  return [
    'model = "' + input.model + '"',
    'model_provider = "muktodwar"',
    '',
    '[model_providers.muktodwar]',
    'name = "MuktoDwar"',
    'base_url = "' + input.origin + '/v1"',
    'env_key = "MUKTODWAR_TOKEN"',
    'wire_api = "chat"',
  ].join('\n');
}

/** Render the setup as a copyable PowerShell block. */
export function renderPowerShell(harness: HarnessDefinition, input: HarnessSetupInput): string {
  const lines: string[] = [];
  if (harness.id === 'codex') {
    lines.push('# 1. Save this as %USERPROFILE%\\.codex\\config.toml', '', codexConfigToml(input), '');
    lines.push('# 2. Then, in this session:');
  }
  for (const [name, value] of Object.entries(harnessEnv(harness, input))) {
    lines.push(`$env:${name} = "${value}"`);
  }
  if (harness.command.length > 0) lines.push(harness.command);
  return lines.join('\n');
}

/** Render the setup as a copyable POSIX shell block. */
export function renderPosixShell(harness: HarnessDefinition, input: HarnessSetupInput): string {
  const lines: string[] = [];
  if (harness.id === 'codex') {
    lines.push('# 1. Save this as ~/.codex/config.toml', '', codexConfigToml(input), '');
    lines.push('# 2. Then, in this session:');
  }
  for (const [name, value] of Object.entries(harnessEnv(harness, input))) {
    lines.push(`export ${name}="${value}"`);
  }
  if (harness.command.length > 0) lines.push(harness.command);
  return lines.join('\n');
}

/** Mask a token for display, keeping enough for the operator to recognise it. */
export function maskToken(token: string): string {
  if (token.length <= 8) return '********';
  return `${token.slice(0, 4)}…${token.slice(-4)}`;
}

/**
 * Parse `--harness <name> [--launch] [--show]`.
 *
 * Returns `null` when the flag is absent, so the caller can keep booting.
 */
export function parseHarnessArgs(argv: readonly string[]): {
  name: string | null;
  launch: boolean;
  showToken: boolean;
} | null {
  const index = argv.indexOf('--harness');
  if (index === -1) return null;
  const candidate = argv[index + 1];
  const name = candidate === undefined || candidate.startsWith('--') ? null : candidate;
  return { name, launch: argv.includes('--launch'), showToken: argv.includes('--show-token') };
}

/** The text the CLI prints when `--harness` is given without a name. */
export function harnessIndex(): string {
  const lines = [
    'Point a coding harness at this gateway.',
    '',
    '  mukto-dwar.exe --harness <name>             print the setup',
    '  mukto-dwar.exe --harness <name> --launch    set it and start the harness',
    '  mukto-dwar.exe --harness <name> --show-token   include the token in the output',
    '',
    'Harnesses:',
  ];
  for (const harness of HARNESSES) {
    lines.push(`  ${harness.id.padEnd(12)} ${harness.label}  (${harness.protocol})`);
  }
  lines.push('', 'The gateway must already be running. The token is masked unless --show-token is given.');
  return lines.join('\n');
}

/** Result of {@link runHarnessCommand}, so the caller can set an exit code. */
export interface HarnessCommandResult {
  readonly exitCode: number;
  readonly launched: boolean;
}

/** Probe the gateway without spending a request on a provider. */
async function gatewayIsListening(origin: string, timeoutMs = 1500): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const response = await fetch(`${origin}/health`, { signal: controller.signal });
    if (!response.ok) return false;
    const body = (await response.json()) as { status?: unknown };
    return body.status === 'ok';
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Implement `--harness`.
 *
 * `write` is injectable so the caller can route this through the same output
 * path as the rest of the CLI, and tests can capture it.
 */
export async function runHarnessCommand(
  argv: readonly string[],
  options: {
    readonly origin: string;
    readonly token: string | null;
    readonly model: string;
    readonly write?: (text: string) => void;
    readonly spawnProcess?: typeof spawn;
  },
): Promise<HarnessCommandResult> {
  const write = options.write ?? ((text: string): void => console.log(text));
  const parsed = parseHarnessArgs(argv);
  if (parsed === null) return { exitCode: 0, launched: false };

  if (parsed.name === null) {
    write(harnessIndex());
    return { exitCode: 0, launched: false };
  }

  const harness = findHarness(parsed.name);
  if (harness === null) {
    write(`Unknown harness "${parsed.name}".`);
    write('');
    write(harnessIndex());
    return { exitCode: 2, launched: false };
  }

  if (options.token === null) {
    write('No gateway token exists yet. Start the gateway once, then run this again.');
    return { exitCode: 1, launched: false };
  }

  const shown = parsed.showToken ? options.token : maskToken(options.token);
  const setup: HarnessSetupInput = { origin: options.origin, token: shown, model: options.model };

  write(`${harness.label} — ${options.origin}`);
  write('');
  write(renderPowerShell(harness, setup));
  write('');
  write(`POSIX shell:`);
  write(renderPosixShell(harness, setup));
  write('');
  write(harness.note);
  if (!parsed.showToken) {
    write('');
    write('The token above is masked. Re-run with --show-token to print it, or copy it');
    write('from the console: Settings → Reveal.');
  }

  if (!parsed.launch) return { exitCode: 0, launched: false };

  if (harness.command.length === 0) {
    write('');
    write(`${harness.label} is configured in its own settings, so there is nothing to launch.`);
    return { exitCode: 0, launched: false };
  }

  const listening = await gatewayIsListening(options.origin);
  if (!listening) {
    write('');
    write(`The gateway is not answering on ${options.origin}, so ${harness.command} would`);
    write('wait for a connection that never comes. Start the gateway first, then re-run this.');
    return { exitCode: 1, launched: false };
  }

  write('');
  write(`Launching ${harness.command}…`);
  // The real token, never the masked one, is what the child receives.
  const env = { ...process.env, ...harnessEnv(harness, { ...setup, token: options.token }) };
  const child = (options.spawnProcess ?? spawn)(harness.command, [], {
    env,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });

  return await new Promise<HarnessCommandResult>((resolve) => {
    child.once('error', (error: NodeJS.ErrnoException) => {
      write('');
      write(`${harness.command} could not be started (${error.code ?? 'unknown error'}).`);
      write(`Install it, or run the setup above in a shell where ${harness.command} is on PATH.`);
      resolve({ exitCode: 1, launched: false });
    });
    child.once('exit', (code: number | null) => {
      resolve({ exitCode: code ?? 0, launched: true });
    });
  });
}
