#!/usr/bin/env node
// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

/**
 * Standalone CLI tool to inspect and convert legacy OpenSCAD 3D Preview design histories
 * (v1.5-v1.10 `${PLUGIN_DATA}/iterations`, OS-cache iterations, early PR #97 `.openscad_history`,
 * subdir `.openscad_history` after parent `git init`, and relocated/cloned workspace paths)
 * into the current `.openscad_history/` format with chronological Git commits.
 *
 * Runs directly on Node.js >= 24 (erasable TypeScript, zero third-party dependencies):
 *   node scripts/convert-openscad-history.ts --workspace /path/to/project --dry-run
 *   node scripts/convert-openscad-history.ts --workspace /path/to/project
 */

import { resolve } from 'node:path';
import { convertWorkspaceHistoryBatchAsync } from '../src/mcp-app/historyMigrationService.ts';

interface CliOptions {
  workspaceRoot: string;
  legacyDirs: string[];
  includeOsCache: boolean;
  dryRun: boolean;
  json: boolean;
  help: boolean;
}

function printUsage(): void {
  process.stdout.write(
    [
      'Usage: node scripts/convert-openscad-history.ts [options]',
      '',
      'Options:',
      '  --workspace <dir>   Target OpenSCAD project workspace directory (default: cwd)',
      '  --legacy-dir <dir>  Additional legacy iterations directory to merge (repeatable)',
      '  --include-os-cache  Also probe OS-cache fallback directory (~/.cache / ~/Library/Caches)',
      '  --dry-run           Inspect only; perform ZERO disk writes, mkdir, or git init',
      '  --json              Emit machine-readable JSON report to stdout',
      '  -h, --help          Show this help message',
      '',
    ].join('\n')
  );
}

function parseCliArgs(argv: readonly string[]): CliOptions {
  const opts: CliOptions = {
    workspaceRoot: process.cwd(),
    legacyDirs: [],
    includeOsCache: false,
    dryRun: false,
    json: false,
    help: false,
  };

  let hasExplicitWorkspace = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--include-os-cache') {
      opts.includeOsCache = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--workspace') {
      const next = argv[++i];
      if (!next) {
        throw new Error('Missing value for --workspace');
      }
      opts.workspaceRoot = resolve(next);
      hasExplicitWorkspace = true;
    } else if (arg.startsWith('--workspace=')) {
      const val = arg.slice('--workspace='.length);
      if (!val) throw new Error('Missing value for --workspace=');
      opts.workspaceRoot = resolve(val);
      hasExplicitWorkspace = true;
    } else if (arg === '--legacy-dir') {
      const next = argv[++i];
      if (!next) {
        throw new Error('Missing value for --legacy-dir');
      }
      opts.legacyDirs.push(resolve(next));
    } else if (arg.startsWith('--legacy-dir=')) {
      const val = arg.slice('--legacy-dir='.length);
      if (!val) throw new Error('Missing value for --legacy-dir=');
      opts.legacyDirs.push(resolve(val));
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    } else if (!hasExplicitWorkspace) {
      opts.workspaceRoot = resolve(arg);
      hasExplicitWorkspace = true;
    } else {
      throw new Error(`Unexpected positional argument: ${arg}`);
    }
  }

  return opts;
}

async function main(): Promise<void> {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    printUsage();
    return;
  }

  const report = await convertWorkspaceHistoryBatchAsync({
    workspaceRoot: opts.workspaceRoot,
    legacyDirs: opts.legacyDirs,
    includeOsCache: opts.includeOsCache,
    dryRun: opts.dryRun,
  });

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }

  const modeLabel = report.dryRun ? 'DRY RUN (no changes written)' : 'CONVERSION COMPLETE';
  process.stdout.write(`OpenSCAD History Converter — ${modeLabel}\n`);
  process.stdout.write(`Workspace: ${report.workspaceRoot}\n`);
  if (report.legacyRootsScanned.length > 0) {
    process.stdout.write(`Legacy stores scanned:\n`);
    for (const root of report.legacyRootsScanned) {
      process.stdout.write(`  - ${root}\n`);
    }
  }
  process.stdout.write(
    `Models inspected: ${report.modelsInspected} | ${report.dryRun ? 'Pending conversion' : 'Converted'}: ${report.modelsConverted} | Up-to-date/skipped: ${report.modelsSkipped}\n`
  );
  for (const entry of report.entries) {
    const ops = entry.operations.length > 0 ? entry.operations.join(', ') : 'up-to-date';
    const status = entry.error
      ? `ERROR: ${entry.error}`
      : entry.changed
        ? report.dryRun
          ? `WOULD CONVERT (${ops})`
          : `CONVERTED (${ops})`
        : 'OK (up-to-date)';
    process.stdout.write(`  - ${entry.displayName} [${entry.modelKey.slice(0, 12)}]: ${status}\n`);
  }
}

main().catch((err) => {
  process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
