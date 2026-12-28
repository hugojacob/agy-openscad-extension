#!/usr/bin/env node
// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const OFFICIAL_WASM_URL =
  'https://files.openscad.org/rc/OpenSCAD-2026.11-RC1-WebAssembly-web.zip';
const DEFAULT_WASM_URL = process.env.OPENSCAD_WASM_URL || OFFICIAL_WASM_URL;
const CUSTOM_ARCHIVE_SHA256 = (process.env.OPENSCAD_WASM_SHA256 || '').trim().toLowerCase();
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024; // 64 MiB ceiling
const MAX_UNCOMPRESSED_BYTES = 64 * 1024 * 1024; // 64 MiB zip-bomb ceiling
const MAX_ZIP_ENTRIES = 1024;
const EXPECTED_SHA256 = {
  'openscad.js': '30908fca827b8673b368344a0bdab20eefc7468032df33741afbb3937822db34',
  'openscad.wasm': 'aad48e8f8c7b7cd89d2f865e4a7691f38eb7f9c40fbbc2289d4f11c771467151',
};

const ROOT = resolve(import.meta.dirname, '..');
const OUT_DIR = join(ROOT, 'dist', 'wasm');
const FORCE = process.argv.includes('--force');

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function sha256File(filePath) {
  return sha256Buffer(readFileSync(filePath));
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

/**
 * Parses the binary ZIP Central Directory in pure Node.js BEFORE invoking `unzip`.
 * Fails closed on malformed structures, POSIX symlink entries, zip-slip paths,
 * excessive entry counts, or declared uncompressed sizes exceeding MAX_UNCOMPRESSED_BYTES.
 * Returns the exact safe archive entry paths for `openscad.js` and `openscad.wasm`.
 */
export function inspectZipBufferBeforeExtract(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) {
    throw new Error('Refusing malformed or truncated ZIP archive.');
  }

  // Locate End of Central Directory (EOCD) signature 0x06054b50 from the end of the buffer
  const minEocdOffset = Math.max(0, buf.length - 65557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minEocdOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error('Refusing archive without valid ZIP End-of-Central-Directory record.');
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (totalEntries === 0 || totalEntries > MAX_ZIP_ENTRIES) {
    throw new Error(`Refusing archive with unsafe entry count (${totalEntries}).`);
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new Error('Refusing archive with out-of-bounds ZIP Central Directory.');
  }

  let cursor = cdOffset;
  let totalUncompressed = 0;
  let jsEntry = null;
  let wasmEntry = null;

  for (let idx = 0; idx < totalEntries; idx++) {
    if (cursor + 46 > cdOffset + cdSize) {
      throw new Error('Refusing archive with truncated Central Directory entry.');
    }
    if (buf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error('Refusing archive with invalid Central Directory entry signature.');
    }
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const externalAttr = buf.readUInt32LE(cursor + 38);

    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd > cdOffset + cdSize) {
      throw new Error('Refusing archive with out-of-bounds entry filename.');
    }
    const entryName = buf.subarray(nameStart, nameEnd).toString('utf8');

    // POSIX mode lives in upper 16 bits of external file attributes; 0o120000 is S_IFLNK
    const posixMode = (externalAttr >>> 16) & 0o170000;
    if (posixMode === 0o120000) {
      throw new Error(`Refusing to extract archive containing symlink entry: "${entryName}"`);
    }

    if (
      !entryName ||
      entryName.includes('\0') ||
      entryName.startsWith('/') ||
      entryName.startsWith('\\') ||
      entryName.startsWith('-') ||
      /^[A-Za-z]:/.test(entryName) ||
      entryName.split(/[\\/]/).includes('..')
    ) {
      throw new Error(`Refusing to extract archive containing unsafe path entry: "${entryName}"`);
    }

    totalUncompressed += uncompressedSize;
    if (totalUncompressed > MAX_UNCOMPRESSED_BYTES) {
      throw new Error(
        `Refusing to extract archive exceeding ${MAX_UNCOMPRESSED_BYTES} uncompressed bytes.`
      );
    }

    if (!entryName.endsWith('/')) {
      const base = basename(entryName);
      if (base === 'openscad.js' && !jsEntry) jsEntry = entryName;
      if (base === 'openscad.wasm' && !wasmEntry) wasmEntry = entryName;
    }

    cursor = nameEnd + extraLen + commentLen;
  }

  return { totalEntries, totalUncompressed, jsEntry, wasmEntry };
}

function copyFileAtomic(srcPath, destPath) {
  const tmpPath = `${destPath}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    copyFileSync(srcPath, tmpPath);
    renameSync(tmpPath, destPath);
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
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

  const parsedUrl = new URL(DEFAULT_WASM_URL);
  if (parsedUrl.protocol !== 'https:' && process.env.OPENSCAD_WASM_ALLOW_HTTP !== '1') {
    throw new Error(
      `Refusing non-HTTPS WASM URL "${DEFAULT_WASM_URL}" (set OPENSCAD_WASM_ALLOW_HTTP=1 to override).`
    );
  }
  if (DEFAULT_WASM_URL !== OFFICIAL_WASM_URL && !CUSTOM_ARCHIVE_SHA256) {
    console.warn(
      '[fetch-wasm] WARNING: Custom OPENSCAD_WASM_URL set without OPENSCAD_WASM_SHA256; pinned official hashes will not apply.'
    );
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
    if (resp.url) {
      const finalUrl = new URL(resp.url);
      if (finalUrl.protocol !== 'https:' && process.env.OPENSCAD_WASM_ALLOW_HTTP !== '1') {
        throw new Error(`Refusing redirect to non-HTTPS URL "${resp.url}".`);
      }
    }
    const contentLen = Number(resp.headers.get('content-length') || '0');
    if (Number.isFinite(contentLen) && contentLen > MAX_ARCHIVE_BYTES) {
      throw new Error(`Archive exceeds maximum allowed size (${MAX_ARCHIVE_BYTES} bytes).`);
    }
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.byteLength > MAX_ARCHIVE_BYTES) {
      throw new Error(`Downloaded archive exceeds maximum allowed size (${MAX_ARCHIVE_BYTES} bytes).`);
    }
    if (CUSTOM_ARCHIVE_SHA256) {
      const actualZipHash = sha256Buffer(buf);
      if (actualZipHash !== CUSTOM_ARCHIVE_SHA256) {
        throw new Error(
          `Archive SHA-256 mismatch: expected ${CUSTOM_ARCHIVE_SHA256}, got ${actualZipHash}.`
        );
      }
    }

    // Fail-closed binary ZIP central directory validation BEFORE writing or extracting
    const zipInfo = inspectZipBufferBeforeExtract(buf);
    if (!zipInfo.jsEntry || !zipInfo.wasmEntry) {
      throw new Error('Archive did not contain expected openscad.js and openscad.wasm entries.');
    }

    writeFileSync(zipPath, buf);
    console.log(`[fetch-wasm] Downloaded ${(buf.length / (1024 * 1024)).toFixed(2)} MB.`);

    // Extract ONLY the two verified entries (junking directory paths via -j) into isolated temp dir
    const extractDir = join(workDir, 'extracted');
    mkdirSync(extractDir, { recursive: true });
    execFileSync('unzip', ['-qo', '-j', zipPath, zipInfo.jsEntry, zipInfo.wasmEntry, '-d', extractDir]);

    const jsSrc = join(extractDir, 'openscad.js');
    const wasmSrc = join(extractDir, 'openscad.wasm');
    for (const extractedPath of [jsSrc, wasmSrc]) {
      const st = lstatSync(extractedPath);
      if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_UNCOMPRESSED_BYTES) {
        throw new Error(`Refusing unsafe or oversized extracted artifact: "${extractedPath}"`);
      }
    }

    verifyExtractedSha256(jsSrc, 'openscad.js');
    verifyExtractedSha256(wasmSrc, 'openscad.wasm');
    copyFileAtomic(jsSrc, targetJs);
    copyFileAtomic(wasmSrc, targetWasm);
    console.log('[fetch-wasm] Verified SHA-256 and atomically extracted openscad.js and openscad.wasm into dist/wasm/.');
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error('[fetch-wasm] Error:', err.message);
    process.exit(1);
  });
}
