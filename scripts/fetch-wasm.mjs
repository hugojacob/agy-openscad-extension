#!/usr/bin/env node
// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const OFFICIAL_WASM_URL =
  'https://files.openscad.org/rc/OpenSCAD-2026.11-RC1-WebAssembly-web.zip';
const DEFAULT_WASM_URL = process.env.OPENSCAD_WASM_URL || OFFICIAL_WASM_URL;
const EXPECTED_SHA256 = {
  'openscad.js': '30908fca827b8673b368344a0bdab20eefc7468032df33741afbb3937822db34',
  'openscad.wasm': 'aad48e8f8c7b7cd89d2f865e4a7691f38eb7f9c40fbbc2289d4f11c771467151',
};

const ROOT = resolve(import.meta.dirname, '..');
const OUT_DIR = join(ROOT, 'dist', 'wasm');
const FORCE = process.argv.includes('--force');

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function verifyExtractedSha256(filePath, filename) {
  if (DEFAULT_WASM_URL !== OFFICIAL_WASM_URL) {
    return;
  }
  const expected = EXPECTED_SHA256[filename];
  if (!expected) return;
  const actual = sha256File(filePath);
  if (actual !== expected) {
    throw new Error(
      `SHA-256 mismatch for ${filename}: expected ${expected}, got ${actual}.`
    );
  }
}

function findFileRecursive(dir, filename) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = lstatSync(full);
    if (st.isSymbolicLink()) {
      continue;
    }
    if (st.isDirectory()) {
      const found = findFileRecursive(full, filename);
      if (found) return found;
    } else if (st.isFile() && entry === filename) {
      return full;
    }
  }
  return null;
}

async function main() {
  const targetJs = join(OUT_DIR, 'openscad.js');
  const targetWasm = join(OUT_DIR, 'openscad.wasm');

  if (!FORCE && existsSync(targetJs) && existsSync(targetWasm)) {
    verifyExtractedSha256(targetJs, 'openscad.js');
    verifyExtractedSha256(targetWasm, 'openscad.wasm');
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

    verifyExtractedSha256(jsSrc, 'openscad.js');
    verifyExtractedSha256(wasmSrc, 'openscad.wasm');
    copyFileSync(jsSrc, targetJs);
    copyFileSync(wasmSrc, targetWasm);
    console.log('[fetch-wasm] Verified SHA-256 and extracted openscad.js and openscad.wasm into dist/wasm/.');
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[fetch-wasm] Error:', err.message);
  process.exit(1);
});
