// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  open,
  readFile,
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

function assertTargetNotSymlinkSync(targetPath: string, label: string): void {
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

async function assertTargetNotSymlinkAsync(targetPath: string, label: string): Promise<void> {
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
    assertTargetNotSymlinkSync(targetPath, label);
  }

  const nonce = randomBytes(8).toString('hex');
  const prefix = options.tempPrefix ?? 'openscad-atomic';
  const tmpPath = join(dir, `.${prefix}-${process.pid}-${Date.now()}-${nonce}.tmp`);

  try {
    if (typeof data === 'string') {
      writeFileSync(tmpPath, data, { encoding: 'utf8', flag: 'wx' });
    } else {
      writeFileSync(tmpPath, data, { flag: 'wx' });
    }

    if (options.matchedRealRoot) {
      serverAssertNoSymlinkBelowRoot(targetPath, options.matchedRealRoot, label);
    } else {
      assertTargetNotSymlinkSync(targetPath, label);
    }

    try {
      renameSync(tmpPath, targetPath);
    } catch (renameErr) {
      const code = (renameErr as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'EPERM' || code === 'EBUSY' || code === 'EEXIST') {
        if (options.matchedRealRoot) {
          serverAssertNoSymlinkBelowRoot(targetPath, options.matchedRealRoot, label);
        } else {
          assertTargetNotSymlinkSync(targetPath, label);
        }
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
    await assertTargetNotSymlinkAsync(targetPath, label);
  }

  const nonce = randomBytes(8).toString('hex');
  const prefix = options.tempPrefix ?? 'openscad-atomic';
  const tmpPath = join(dir, `.${prefix}-${process.pid}-${Date.now()}-${nonce}.tmp`);

  try {
    if (typeof data === 'string') {
      await writeFile(tmpPath, data, { encoding: 'utf8', flag: 'wx' });
    } else {
      await writeFile(tmpPath, data, { flag: 'wx' });
    }

    if (options.matchedRealRoot) {
      await serverAssertNoSymlinkBelowRootAsync(targetPath, options.matchedRealRoot, label);
    } else {
      await assertTargetNotSymlinkAsync(targetPath, label);
    }

    try {
      await rename(tmpPath, targetPath);
    } catch (renameErr) {
      const code = (renameErr as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'EPERM' || code === 'EBUSY' || code === 'EEXIST') {
        if (options.matchedRealRoot) {
          await serverAssertNoSymlinkBelowRootAsync(targetPath, options.matchedRealRoot, label);
        } else {
          await assertTargetNotSymlinkAsync(targetPath, label);
        }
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
 * Ensures a directory (such as a shared `tmpdir()` fallback directory) is a non-symlink
 * directory created with `0o700` permissions and owned by the current POSIX UID.
 */
export function ensureOwnedPrivateDirSync(rawDir: string, label: string): string {
  const verify = (): void => {
    const st = lstatSync(rawDir);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to use ${label}: directory is a symlink ("${rawDir}")`);
    }
    if (!st.isDirectory()) {
      throw new Error(`Refusing to use ${label}: path is not a directory ("${rawDir}")`);
    }
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
      throw new Error(
        `Refusing to use ${label}: directory is not owned by the current user ("${rawDir}")`
      );
    }
    if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
      chmodSync(rawDir, 0o700);
    }
  };
  try {
    verify();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') {
      mkdirSync(rawDir, { recursive: true, mode: 0o700 });
      verify();
    } else {
      throw err;
    }
  }
  return rawDir;
}

export async function ensureOwnedPrivateDirAsync(rawDir: string, label: string): Promise<string> {
  const verify = async (): Promise<void> => {
    const st = await lstat(rawDir);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to use ${label}: directory is a symlink ("${rawDir}")`);
    }
    if (!st.isDirectory()) {
      throw new Error(`Refusing to use ${label}: path is not a directory ("${rawDir}")`);
    }
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
      throw new Error(
        `Refusing to use ${label}: directory is not owned by the current user ("${rawDir}")`
      );
    }
    if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
      await chmod(rawDir, 0o700);
    }
  };
  try {
    await verify();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') {
      await mkdir(rawDir, { recursive: true, mode: 0o700 });
      await verify();
    } else {
      throw err;
    }
  }
  return rawDir;
}

export function isAtomicLockPidDead(pid: unknown): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code === 'ESRCH';
  }
}

function readAtomicLockMetaSync(
  lockPath: string
): { pid?: number; token?: string; ts?: number } | null {
  try {
    const st = lstatSync(lockPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return null;
    }
    const raw = readFileSync(lockPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>;
      return {
        pid: typeof rec.pid === 'number' ? rec.pid : undefined,
        token: typeof rec.token === 'string' ? rec.token : undefined,
        ts: typeof rec.ts === 'number' ? rec.ts : undefined,
      };
    }
  } catch {
    // Missing or partially written lockfile
  }
  return null;
}

async function readAtomicLockMetaAsync(
  lockPath: string
): Promise<{ pid?: number; token?: string; ts?: number } | null> {
  try {
    const st = await lstat(lockPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return null;
    }
    const raw = await readFile(lockPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>;
      return {
        pid: typeof rec.pid === 'number' ? rec.pid : undefined,
        token: typeof rec.token === 'string' ? rec.token : undefined,
        ts: typeof rec.ts === 'number' ? rec.ts : undefined,
      };
    }
  } catch {
    // Missing or partially written lockfile
  }
  return null;
}

/**
 * Serialized stale-lock reclamation using a `.reclaim` mutex with owner-token verification
 * and PID-liveness / hard-stale checks so concurrent waiters can never unlink a live lock.
 */
export function tryReclaimStaleLockSync(
  lockPath: string,
  staleMs: number,
  livePidHardStaleMs: number
): boolean {
  const reclaimLockPath = `${lockPath}.reclaim`;
  try {
    const st = lstatSync(lockPath);
    const ageMs = Date.now() - st.mtimeMs;
    if (st.isSymbolicLink() || !st.isFile() || ageMs <= staleMs) {
      return false;
    }
    const meta = readAtomicLockMetaSync(lockPath);
    const pidDead = meta?.pid !== undefined && isAtomicLockPidDead(meta.pid);
    if (!(pidDead || meta?.pid === undefined || ageMs > livePidHardStaleMs)) {
      return false;
    }
    const reclaimToken = randomBytes(16).toString('hex');
    let fd: number | null = null;
    try {
      fd = openSync(reclaimLockPath, 'wx');
      try {
        writeFileSync(
          fd,
          JSON.stringify({ pid: process.pid, token: reclaimToken, ts: Date.now() }),
          'utf8'
        );
      } finally {
        closeSync(fd);
        fd = null;
      }
      try {
        const stAgain = lstatSync(lockPath);
        const ageAgain = Date.now() - stAgain.mtimeMs;
        if (!stAgain.isSymbolicLink() && stAgain.isFile() && ageAgain > staleMs) {
          const metaAgain = readAtomicLockMetaSync(lockPath);
          const pidDeadAgain =
            metaAgain?.pid !== undefined && isAtomicLockPidDead(metaAgain.pid);
          if (
            pidDeadAgain ||
            metaAgain?.pid === undefined ||
            ageAgain > livePidHardStaleMs
          ) {
            try {
              unlinkSync(lockPath);
              return true;
            } catch {
              return false;
            }
          }
        }
        return false;
      } finally {
        const currentReclaim = readAtomicLockMetaSync(reclaimLockPath);
        if (currentReclaim?.token === reclaimToken) {
          try {
            unlinkSync(reclaimLockPath);
          } catch {
            // Disappeared concurrently
          }
        }
      }
    } catch (reclaimErr) {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // ignore
        }
      }
      const rCode = (reclaimErr as NodeJS.ErrnoException | undefined)?.code;
      if (rCode === 'EEXIST') {
        try {
          const rst = lstatSync(reclaimLockPath);
          const reclaimAgeMs = Date.now() - rst.mtimeMs;
          if (!rst.isSymbolicLink() && reclaimAgeMs > staleMs) {
            const reclaimMeta = readAtomicLockMetaSync(reclaimLockPath);
            const reclaimPidDead =
              reclaimMeta?.pid !== undefined && isAtomicLockPidDead(reclaimMeta.pid);
            if (
              reclaimPidDead ||
              reclaimMeta?.pid === undefined ||
              reclaimAgeMs > livePidHardStaleMs
            ) {
              try {
                unlinkSync(reclaimLockPath);
              } catch {
                // Disappeared concurrently
              }
            }
          }
        } catch {
          // Disappeared concurrently
        }
      }
      return false;
    }
  } catch {
    return false;
  }
}

export async function tryReclaimStaleLockAsync(
  lockPath: string,
  staleMs: number,
  livePidHardStaleMs: number
): Promise<boolean> {
  const reclaimLockPath = `${lockPath}.reclaim`;
  try {
    const st = await lstat(lockPath);
    const ageMs = Date.now() - st.mtimeMs;
    if (st.isSymbolicLink() || !st.isFile() || ageMs <= staleMs) {
      return false;
    }
    const meta = await readAtomicLockMetaAsync(lockPath);
    const pidDead = meta?.pid !== undefined && isAtomicLockPidDead(meta.pid);
    if (!(pidDead || meta?.pid === undefined || ageMs > livePidHardStaleMs)) {
      return false;
    }
    const reclaimToken = randomBytes(16).toString('hex');
    let reclaimHandle: Awaited<ReturnType<typeof open>> | null = null;
    try {
      reclaimHandle = await open(reclaimLockPath, 'wx');
      try {
        await reclaimHandle.writeFile(
          JSON.stringify({ pid: process.pid, token: reclaimToken, ts: Date.now() }),
          'utf8'
        );
      } finally {
        await reclaimHandle.close();
        reclaimHandle = null;
      }
      try {
        const stAgain = await lstat(lockPath);
        const ageAgain = Date.now() - stAgain.mtimeMs;
        if (!stAgain.isSymbolicLink() && stAgain.isFile() && ageAgain > staleMs) {
          const metaAgain = await readAtomicLockMetaAsync(lockPath);
          const pidDeadAgain =
            metaAgain?.pid !== undefined && isAtomicLockPidDead(metaAgain.pid);
          if (
            pidDeadAgain ||
            metaAgain?.pid === undefined ||
            ageAgain > livePidHardStaleMs
          ) {
            await unlink(lockPath).catch(() => {});
            return true;
          }
        }
        return false;
      } finally {
        const currentReclaim = await readAtomicLockMetaAsync(reclaimLockPath);
        if (currentReclaim?.token === reclaimToken) {
          await unlink(reclaimLockPath).catch(() => {});
        }
      }
    } catch (reclaimErr) {
      if (reclaimHandle) {
        await reclaimHandle.close().catch(() => {});
      }
      const rCode = (reclaimErr as NodeJS.ErrnoException | undefined)?.code;
      if (rCode === 'EEXIST') {
        try {
          const rst = await lstat(reclaimLockPath);
          const reclaimAgeMs = Date.now() - rst.mtimeMs;
          if (!rst.isSymbolicLink() && reclaimAgeMs > staleMs) {
            const reclaimMeta = await readAtomicLockMetaAsync(reclaimLockPath);
            const reclaimPidDead =
              reclaimMeta?.pid !== undefined && isAtomicLockPidDead(reclaimMeta.pid);
            if (
              reclaimPidDead ||
              reclaimMeta?.pid === undefined ||
              reclaimAgeMs > livePidHardStaleMs
            ) {
              await unlink(reclaimLockPath).catch(() => {});
            }
          }
        } catch {
          // Disappeared concurrently
        }
      }
      return false;
    }
  } catch {
    return false;
  }
}

/**
 * Cooperative cross-process advisory lock using atomic O_CREAT|O_EXCL (`wx`) lockfile creation
 * with cryptographic owner token verification and serialized stale-lock reclamation.
 */
export async function withAdvisoryFileLockAsync<T>(
  lockPath: string,
  fn: () => Promise<T>,
  options: AdvisoryLockOptions = {}
): Promise<T> {
  const timeoutMs = Math.max(100, Math.floor(options.timeoutMs ?? 5000));
  const staleMs = Math.max(500, Math.floor(options.staleMs ?? 10_000));
  const livePidHardStaleMs = Math.max(staleMs * 6, 60_000);
  const retryDelayMs = Math.max(5, Math.floor(options.retryDelayMs ?? 15));
  const ownerToken = randomBytes(16).toString('hex');

  await mkdir(dirname(lockPath), { recursive: true });

  const deadline = Date.now() + timeoutMs;
  let acquired = false;

  while (!acquired) {
    try {
      const handle = await open(lockPath, 'wx');
      try {
        await handle.writeFile(
          JSON.stringify({ pid: process.pid, token: ownerToken, ts: Date.now() }),
          'utf8'
        );
      } finally {
        await handle.close();
      }
      acquired = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== 'EEXIST') {
        throw err;
      }
      if (await tryReclaimStaleLockAsync(lockPath, staleMs, livePidHardStaleMs)) {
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
    const current = await readAtomicLockMetaAsync(lockPath);
    if (current?.token === ownerToken) {
      await unlink(lockPath).catch(() => {});
    }
  }
}
