#!/usr/bin/env node
/**
 * Fail the build when a credential shape appears in a tracked file.
 *
 * `npm run verify` runs this, and CI runs `npm run verify`, so a secret cannot
 * reach a release artifact through a commit. This is a tripwire, not a
 * substitute for care: it catches the shapes it knows about, and it reports
 * every hit with a file and line so the fix is obvious.
 *
 * The check reads the working tree (what would be committed), skipping
 * ignored and generated directories. It never prints the matched value — only
 * its location and its kind — so a CI log cannot become the leak.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');

/** Directories that never contain first-party source. */
const SKIP_DIRECTORIES = new Set([
  '.git',
  'node_modules',
  'dist',
  'dist-sea',
  'dist-site',
  'build',
  'coverage',
  '.vitest',
  '.tmp-verify',
  'screenshots',
]);

/** Files that are binary or otherwise not worth scanning. */
const SKIP_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.ico', '.woff2', '.woff', '.zip', '.exe', '.msi', '.blob', '.lock']);

/** A credential shape worth failing on. */
const PATTERNS = [
  { name: 'openai-style key', pattern: /\bsk-(?:proj-|live-)?[A-Za-z0-9_-]{24,}\b/g },
  { name: 'github token', pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b/g },
  { name: 'github fine-grained token', pattern: /\bgithub_pat_[A-Za-z0-9_]{30,}\b/g },
  { name: 'aws access key id', pattern: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: 'google api key', pattern: /\bAIza[0-9A-Za-z_-]{30,}\b/g },
  { name: 'slack token', pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { name: 'private key block', pattern: /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/g },
  { name: 'anthropic key', pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
];

/**
 * Strings that are deliberately not secrets.
 *
 * The redaction patterns and the tests that assert on redaction contain
 * look-alike values; a scanner that flagged them would train people to
 * ignore it.
 */
const ALLOWED_LINES = [
  /\[REDACTED\]/,
  /test\/redact\.test\.ts/,
  /test\/observability\.test\.ts/,
  /src\/security\/redact\.ts/,
  /scripts\/check-secrets\.mjs/,
  /test\/dpapi\.test\.ts/, // fixture asserting that DPAPI never echoes a secret
  /sk-live-abcdefghijklmnopqrstuvwxyz012345/, // fixture in the log-redaction test
];

/** Every file under the repository, minus the skip list. */
function* walk(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (SKIP_DIRECTORIES.has(entry.name)) continue;
    const full = join(directory, entry.name);
    if (entry.isDirectory()) {
      yield* walk(full);
      continue;
    }
    if (!entry.isFile()) continue;
    const extension = entry.name.slice(entry.name.lastIndexOf('.'));
    if (SKIP_EXTENSIONS.has(extension)) continue;
    if (entry.name === 'package-lock.json') continue;
    yield full;
  }
}

const findings = [];

for (const file of walk(root)) {
  const relativePath = relative(root, file).replace(/\\/g, '/');
  let contents;
  try {
    const info = statSync(file);
    if (info.size > 2 * 1024 * 1024) continue;
    contents = readFileSync(file, 'utf8');
  } catch {
    continue;
  }
  if (!contents.includes('sk-') && !contents.includes('ghp_') && !contents.includes('AKIA') &&
      !contents.includes('AIza') && !contents.includes('xox') && !contents.includes('PRIVATE KEY') &&
      !contents.includes('github_pat_')) {
    continue;
  }

  const lines = contents.split('\n');
  for (const [index, line] of lines.entries()) {
    if (ALLOWED_LINES.some((allowed) => allowed.test(relativePath) || allowed.test(line))) continue;
    for (const { name, pattern } of PATTERNS) {
      pattern.lastIndex = 0;
      if (pattern.test(line)) {
        findings.push({ file: relativePath, line: index + 1, kind: name });
      }
    }
  }
}

if (findings.length === 0) {
  console.log('check:secrets — no credential shapes found in the working tree.');
  process.exit(0);
}

console.error('check:secrets — refusing to continue: credential shapes found.');
for (const finding of findings) {
  // Never echo the value; the location is enough to fix it.
  console.error(`  ${finding.file}:${finding.line}  (${finding.kind})`);
}
console.error('');
console.error('Remove the value, rotate it, and use the DPAPI secret store instead.');
process.exit(1);
