#!/usr/bin/env node
// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const DEFAULT_WASM_URL =
  process.env.OPENSCAD_WASM_URL ||
  'https://files.openscad.org/rc/OpenSCAD-2026.11-RC1-WebAssembly-web.zip';

const ROOT = resolve(import.meta.dirname, '..');
const OUT_DIR = join(ROOT, 'dist', 'wasm');
const FORCE = process.argv.includes('--force');

function findFileRecursive(dir, filename) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      const found = findFileRecursive(full, filename);
      if (found) return found;
    } else if (entry === filename) {
      return full;
    }
  }
  return null;
}

async function main() {
  const targetJs = join(OUT_DIR, 'openscad.js');
  const targetWasm = join(OUT_DIR, 'openscad.wasm');

  if (!FORCE && existsSync(targetJs) && existsSync(targetWasm)) {
    console.log('[fetch-wasm] dist/wasm/openscad.js and openscad.wasm already present. Skipping.');
    return;
  }

  mkdirSync(OUT_DIR, { recursive: true });
  const workDir = mkdtempSync(join(tmpdir(), 'openscad-wasm-'));
  const zipPath = join(workDir, 'openscad-wasm.zip');

  try {
    console.log(`[fetch-wasm] Downloading ${DEFAULT_WASM_URL}...`);
    const resp = await fetch(DEFAULT_WASM_URL);
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status} ${resp.statusText}`);
    }
    const buf = Buffer.from(await resp.arrayBuffer());
    writeFileSync(zipPath, buf);
    console.log(`[fetch-wasm] Downloaded ${(buf.length / (1024 * 1024)).toFixed(2)} MB.`);

    const extractDir = join(workDir, 'extracted');
    mkdirSync(extractDir, { recursive: true });
    execFileSync('unzip', ['-qo', zipPath, '-d', extractDir]);

    const jsSrc = findFileRecursive(extractDir, 'openscad.js');
    const wasmSrc = findFileRecursive(extractDir, 'openscad.wasm');
    if (!jsSrc || !wasmSrc) {
      throw new Error(
        `Archive did not contain expected openscad.js and openscad.wasm files.`
      );
    }

    copyFileSync(jsSrc, targetJs);
    copyFileSync(wasmSrc, targetWasm);
    console.log('[fetch-wasm] Extracted openscad.js and openscad.wasm into dist/wasm/.');
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[fetch-wasm] Error:', err.message);
  process.exit(1);
});
