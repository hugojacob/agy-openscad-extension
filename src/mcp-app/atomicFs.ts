// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import { randomBytes } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import {
  copyFile,
  lstat,
  mkdir,
  open,
  realpath,
  rename,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

export interface AtomicWriteOptions {
  matchedRealRoot?: string;
  label?: string;
  tempPrefix?: string;
}

export interface AdvisoryLockOptions {
  timeoutMs?: number;
  staleMs?: number;
  retryDelayMs?: number;
}

/**
 * Verifies that no path segment strictly below matchedRealRoot is a symlink.
 * Stops at matchedRealRoot so OS-level symlinks above the root (e.g. /var -> /private/var)
 * are not treated as user symlinks.
 */
export function serverAssertNoSymlinkBelowRoot(
  candidatePath: string,
  matchedRealRoot: string,
  label: string
): void {
  let cur = resolve(candidatePath);
  while (true) {
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(cur);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        const parent = dirname(cur);
        if (parent === cur) break;
        cur = parent;
        continue;
      }
      throw err;
    }

    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to follow symlink for ${label}: "${cur}"`);
    }

    if (realpathSync(cur) === matchedRealRoot) {
      return;
    }

    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
}

/**
 * Async non-blocking equivalent of serverAssertNoSymlinkBelowRoot.
 */
export async function serverAssertNoSymlinkBelowRootAsync(
  candidatePath: string,
  matchedRealRoot: string,
  label: string
): Promise<void> {
  let cur = resolve(candidatePath);
  while (true) {
    let st;
    try {
      st = await lstat(cur);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        const parent = dirname(cur);
        if (parent === cur) break;
        cur = parent;
        continue;
      }
      throw err;
    }

    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to follow symlink for ${label}: "${cur}"`);
    }

    if ((await realpath(cur)) === matchedRealRoot) {
      return;
    }

    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
}

/**
 * Unified synchronous atomic file writer with cryptographic temp-file nonce, pre-write
 * symlink verification, and Windows EPERM/EBUSY/EEXIST rename fallback.
 */
export function writeFileAtomicSafe(
  targetPath: string,
  data: string | Uint8Array,
  options: AtomicWriteOptions = {}
): void {
  const label = options.label ?? 'file';
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true });

  if (options.matchedRealRoot) {
    serverAssertNoSymlinkBelowRoot(targetPath, options.matchedRealRoot, label);
  } else {
    try {
      const existingSt = lstatSync(targetPath);
      if (existingSt.isSymbolicLink()) {
        throw new Error(`Refusing to overwrite symlink for ${label}: "${targetPath}"`);
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== 'ENOENT') {
        throw err;
      }
    }
  }

  const nonce = randomBytes(8).toString('hex');
  const prefix = options.tempPrefix ?? 'openscad-atomic';
  const tmpPath = join(dir, `.${prefix}-${process.pid}-${Date.now()}-${nonce}.tmp`);

  try {
    if (typeof data === 'string') {
      writeFileSync(tmpPath, data, 'utf8');
    } else {
      writeFileSync(tmpPath, data);
    }

    if (options.matchedRealRoot) {
      serverAssertNoSymlinkBelowRoot(targetPath, options.matchedRealRoot, label);
    }

    try {
      renameSync(tmpPath, targetPath);
    } catch (renameErr) {
      const code = (renameErr as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'EPERM' || code === 'EBUSY' || code === 'EEXIST') {
        copyFileSync(tmpPath, targetPath);
        unlinkSync(tmpPath);
      } else {
        throw renameErr;
      }
    }
  } catch (err) {
    try {
      if (existsSync(tmpPath)) {
        unlinkSync(tmpPath);
      }
    } catch {
      // Best-effort temp cleanup
    }
    throw err;
  }
}

/**
 * Unified non-blocking async atomic file writer with cryptographic temp-file nonce,
 * pre-write symlink verification, and Windows EPERM/EBUSY/EEXIST rename fallback.
 */
export async function writeFileAtomicSafeAsync(
  targetPath: string,
  data: string | Uint8Array,
  options: AtomicWriteOptions = {}
): Promise<void> {
  const label = options.label ?? 'file';
  const dir = dirname(targetPath);
  await mkdir(dir, { recursive: true });

  if (options.matchedRealRoot) {
    await serverAssertNoSymlinkBelowRootAsync(targetPath, options.matchedRealRoot, label);
  } else {
    try {
      const existingSt = await lstat(targetPath);
      if (existingSt.isSymbolicLink()) {
        throw new Error(`Refusing to overwrite symlink for ${label}: "${targetPath}"`);
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== 'ENOENT') {
        throw err;
      }
    }
  }

  const nonce = randomBytes(8).toString('hex');
  const prefix = options.tempPrefix ?? 'openscad-atomic';
  const tmpPath = join(dir, `.${prefix}-${process.pid}-${Date.now()}-${nonce}.tmp`);

  try {
    if (typeof data === 'string') {
      await writeFile(tmpPath, data, 'utf8');
    } else {
      await writeFile(tmpPath, data);
    }

    if (options.matchedRealRoot) {
      await serverAssertNoSymlinkBelowRootAsync(targetPath, options.matchedRealRoot, label);
    }

    try {
      await rename(tmpPath, targetPath);
    } catch (renameErr) {
      const code = (renameErr as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'EPERM' || code === 'EBUSY' || code === 'EEXIST') {
        await copyFile(tmpPath, targetPath);
        await unlink(tmpPath);
      } else {
        throw renameErr;
      }
    }
  } catch (err) {
    try {
      await unlink(tmpPath);
    } catch {
      // Best-effort temp cleanup
    }
    throw err;
  }
}

/**
 * Cooperative cross-process advisory lock using atomic O_CREAT|O_EXCL (`wx`) lockfile creation.
 * Automatically reclaims stale lockfiles older than `staleMs` (default 10s).
 */
export async function withAdvisoryFileLockAsync<T>(
  lockPath: string,
  fn: () => Promise<T>,
  options: AdvisoryLockOptions = {}
): Promise<T> {
  const timeoutMs = Math.max(100, Math.floor(options.timeoutMs ?? 5000));
  const staleMs = Math.max(500, Math.floor(options.staleMs ?? 10_000));
  const retryDelayMs = Math.max(5, Math.floor(options.retryDelayMs ?? 15));

  await mkdir(dirname(lockPath), { recursive: true });

  const deadline = Date.now() + timeoutMs;
  let acquired = false;

  while (!acquired) {
    try {
      const handle = await open(lockPath, 'wx');
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, ts: Date.now() }), 'utf8');
      } finally {
        await handle.close();
      }
      acquired = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== 'EEXIST') {
        throw err;
      }
      // Check whether existing lock is stale
      try {
        const st = await lstat(lockPath);
        if (!st.isSymbolicLink() && Date.now() - st.mtimeMs > staleMs) {
          await unlink(lockPath).catch(() => {});
          continue;
        }
      } catch {
        // Lock disappeared concurrently; retry immediately
        continue;
      }

      if (Date.now() >= deadline) {
        throw new Error(`Timed out acquiring advisory lock "${lockPath}" after ${timeoutMs} ms.`);
      }
      const jitter = Math.floor(Math.random() * retryDelayMs);
      await new Promise<void>((r) => setTimeout(r, retryDelayMs + jitter));
    }
  }

  try {
    return await fn();
  } finally {
    await unlink(lockPath).catch(() => {});
  }
}
