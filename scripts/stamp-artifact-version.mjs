// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

function parseArgs(argv) {
  const opts = {
    dir: 'dist/artifact',
    pr: process.env.PR_NUMBER ?? '',
    sha: process.env.PR_HEAD_SHA || process.env.GITHUB_SHA_VAL || process.env.GITHUB_SHA || '',
    githubOutput: process.env.GITHUB_OUTPUT ?? '',
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dir' && i + 1 < argv.length) {
      opts.dir = argv[++i];
    } else if (arg === '--pr' && i + 1 < argv.length) {
      opts.pr = argv[++i];
    } else if (arg === '--sha' && i + 1 < argv.length) {
      opts.sha = argv[++i];
    } else if (arg === '--github-output' && i + 1 < argv.length) {
      opts.githubOutput = argv[++i];
    }
  }
  return opts;
}

function resolveShortSha(rawSha) {
  const cleaned = String(rawSha || '')
    .trim()
    .toLowerCase()
    .replace(/[^0-9a-f]/g, '');
  if (cleaned.length >= 7) {
    return cleaned.slice(0, 7);
  }
  try {
    const out = execFileSync('git', ['rev-parse', '--short=7', 'HEAD'], { encoding: 'utf8' }).trim();
    if (/^[0-9a-f]{7,}$/i.test(out)) {
      return out.slice(0, 7).toLowerCase();
    }
  } catch {
    // Fallback below if git is unavailable
  }
  return cleaned || 'unknown';
}

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const artifactDir = resolve(opts.dir);
  const manifestPath = join(artifactDir, 'plugin.json');
  if (!existsSync(manifestPath)) {
    throw new Error(`Missing plugin manifest at ${manifestPath}`);
  }

  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const rawBase = String(manifest.version || '').trim();
  const baseVersion = rawBase.split('-')[0].split('+')[0];
  if (!/^\d+\.\d+\.\d+$/.test(baseVersion)) {
    throw new Error(`Unexpected base version in ${manifestPath}: "${rawBase}"`);
  }

  const prNum = String(opts.pr || '')
    .trim()
    .replace(/[^0-9]/g, '');
  const shortSha = resolveShortSha(opts.sha);
  const dirtyVersion = prNum
    ? `${baseVersion}-pr.${prNum}.g${shortSha}-dirty`
    : `${baseVersion}-g${shortSha}-dirty`;

  manifest.version = dirtyVersion;
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  const verRe = new RegExp(
    `(name\\s*:\\s*['"]openscad-preview['"]\\s*,\\s*version\\s*:\\s*['"])${escapeRegex(rawBase)}(['"])`,
    'g'
  );
  for (const rel of ['scripts/mcp-server.mjs', 'scripts/viewer.html']) {
    const targetPath = join(artifactDir, rel);
    if (!existsSync(targetPath)) {
      throw new Error(`Missing built artifact file: ${targetPath}`);
    }
    const original = readFileSync(targetPath, 'utf8');
    const updated = original.replace(verRe, `$1${dirtyVersion}$2`);
    if (updated === original) {
      throw new Error(`Failed to stamp dirty git version into ${targetPath}`);
    }
    writeFileSync(targetPath, updated, 'utf8');
  }

  const artifactName = `openscad-preview-antigravity-plugin-${dirtyVersion}`;
  if (opts.githubOutput) {
    appendFileSync(
      opts.githubOutput,
      `artifact_name=${artifactName}\nplugin_version=${dirtyVersion}\n`,
      'utf8'
    );
  }
  console.log(`[stamp-artifact-version] Stamped PR artifact: ${artifactName} (version ${dirtyVersion})`);
}

main();
