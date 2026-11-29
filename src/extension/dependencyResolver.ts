import * as vscode from 'vscode';
import { extractDependencies } from '../shared/openscadParser.ts';
import type { WorkspaceFilePayload } from '../shared/protocol.ts';

export interface ResolvedWorkspaceBundle {
  entryFile: string;
  files: WorkspaceFilePayload[];
  dependencyUris: Set<string>;
  uriByVirtualPath: Map<string, vscode.Uri>;
}

const TEXT_EXTENSIONS = new Set(['.scad', '.txt', '.dat', '.svg', '.dxf', '.off', '.csv']);
const MAX_FILES = 200;

export function getPosixDir(path: string): string {
  const idx = path.lastIndexOf('/');
  if (idx < 0) return '';
  return idx === 0 ? '/' : path.slice(0, idx);
}

export function getPosixBase(path: string): string {
  const idx = path.lastIndexOf('/');
  return idx < 0 ? path : path.slice(idx + 1);
}

export function joinPosix(baseDir: string, rel: string): string {
  const isAbs = rel.startsWith('/') || baseDir.startsWith('/');
  const combined = rel.startsWith('/') ? rel : baseDir ? `${baseDir}/${rel}` : rel;
  const parts = combined.split('/');
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') {
      continue;
    }
    if (part === '..') {
      if (stack.length > 0 && stack[stack.length - 1] !== '..') {
        stack.pop();
      } else if (!isAbs) {
        stack.push('..');
      }
    } else {
      stack.push(part);
    }
  }
  const joined = stack.join('/');
  return isAbs ? `/${joined}` : joined;
}

/**
 * Checks whether `candidatePath` is inside `rootPath` (handling both `/workspace` and VFS root `/`).
 */
export function isPathInsideRoot(candidatePath: string, rootPath: string): boolean {
  const normRoot = rootPath.replace(/\/+$/, '');
  const normCand = joinPosix('/', candidatePath);
  if (!normRoot) {
    // Root is '/' — any normalized absolute POSIX path is inside '/'
    return normCand.startsWith('/');
  }
  return normCand === normRoot || normCand.startsWith(`${normRoot}/`);
}

/**
 * Computes a clean relative virtual path inside `/work/` from an absolute URI path and root path.
 * Handles VS Code Web VFS roots where `rootPath` is `/` (`normRoot === ''`).
 */
export function computeVirtualPath(uriPath: string, rootPath: string): string | null {
  const normRoot = rootPath.replace(/\/+$/, '');
  const normPath = joinPosix('/', uriPath);
  const prefix = normRoot ? `${normRoot}/` : '/';
  if (normPath.startsWith(prefix)) {
    const rel = normPath.slice(prefix.length);
    return rel || null;
  }
  return null;
}

function isTextFile(path: string): boolean {
  const lower = path.toLowerCase();
  for (const ext of TEXT_EXTENSIONS) {
    if (lower.endsWith(ext)) {
      return true;
    }
  }
  return false;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

/**
 * Recursively resolves all local workspace dependencies referenced by `include <...>`,
 * `use <...>`, `import("...")`, and `surface("...")` starting from `entryDocument`.
 * Uses open editor buffers when available so unsaved edits are reflected immediately,
 * and enforces containment within the workspace/entry root to prevent path traversal.
 */
export async function resolveWorkspaceDependencies(
  entryDocument: vscode.TextDocument
): Promise<ResolvedWorkspaceBundle> {
  const workspaceFolder = vscode.workspace.getWorkspaceFolder(entryDocument.uri);
  const entryParentUri = vscode.Uri.joinPath(entryDocument.uri, '..');
  const rootUri =
    workspaceFolder && isPathInsideRoot(entryDocument.uri.path, workspaceFolder.uri.path)
      ? workspaceFolder.uri
      : entryParentUri;

  const rootPath = rootUri.path.replace(/\/+$/, '');

  // Index open text documents for instant unsaved-buffer reads
  const openDocsByUri = new Map<string, vscode.TextDocument>();
  for (const doc of vscode.workspace.textDocuments) {
    openDocsByUri.set(doc.uri.toString(), doc);
  }
  openDocsByUri.set(entryDocument.uri.toString(), entryDocument);

  const files: WorkspaceFilePayload[] = [];
  const dependencyUris = new Set<string>();
  const uriByVirtualPath = new Map<string, vscode.Uri>();
  const visitedUris = new Set<string>();
  const decoder = new TextDecoder('utf-8');

  const queue: vscode.Uri[] = [entryDocument.uri];
  const entryVirtualPath =
    computeVirtualPath(entryDocument.uri.path, rootPath) ||
    getPosixBase(entryDocument.uri.path) ||
    'main.scad';

  while (queue.length > 0 && files.length < MAX_FILES) {
    const currentUri = queue.shift()!;
    const uriKey = currentUri.toString();
    if (visitedUris.has(uriKey)) {
      continue;
    }
    visitedUris.add(uriKey);

    const virtualPath =
      currentUri.toString() === entryDocument.uri.toString()
        ? entryVirtualPath
        : computeVirtualPath(currentUri.path, rootPath);
    if (!virtualPath) {
      // Skip files outside the allowed workspace/root boundary
      continue;
    }

    let contentText: string | undefined;
    let payload: WorkspaceFilePayload | undefined;

    const openDoc = openDocsByUri.get(uriKey);
    if (openDoc) {
      contentText = openDoc.getText();
      payload = { path: virtualPath, content: contentText, encoding: 'utf8' };
    } else {
      try {
        const rawBytes = await vscode.workspace.fs.readFile(currentUri);
        if (isTextFile(virtualPath)) {
          contentText = decoder.decode(rawBytes);
          payload = { path: virtualPath, content: contentText, encoding: 'utf8' };
        } else {
          payload = {
            path: virtualPath,
            content: bytesToBase64(rawBytes),
            encoding: 'base64',
          };
        }
      } catch {
        // File might be a built-in library or missing; let OpenSCAD report its own warning/error
        continue;
      }
    }

    if (!payload) {
      continue;
    }

    files.push(payload);
    dependencyUris.add(uriKey);
    uriByVirtualPath.set(virtualPath, currentUri);

    // Recursively follow dependencies in .scad files
    if (contentText !== undefined && virtualPath.toLowerCase().endsWith('.scad')) {
      const refs = extractDependencies(contentText);
      const currentDir = getPosixDir(currentUri.path);

      for (const ref of refs) {
        const candidates: vscode.Uri[] = [];
        // 1. Relative to the current file's directory (must stay inside rootPath)
        const relPath = joinPosix(currentDir, ref.path);
        if (isPathInsideRoot(relPath, rootPath)) {
          candidates.push(currentUri.with({ path: relPath }));
        }
        // 2. Relative to the workspace/root directory
        const wsPath = joinPosix(rootPath || '/', ref.path);
        if (isPathInsideRoot(wsPath, rootPath)) {
          candidates.push(rootUri.with({ path: wsPath }));
        }

        for (const candidate of candidates) {
          const candKey = candidate.toString();
          if (visitedUris.has(candKey)) {
            break;
          }
          if (openDocsByUri.has(candKey)) {
            queue.push(candidate);
            break;
          }
          try {
            await vscode.workspace.fs.stat(candidate);
            queue.push(candidate);
            break;
          } catch {
            // Try next candidate
          }
        }
      }
    }
  }

  return {
    entryFile: entryVirtualPath,
    files,
    dependencyUris,
    uriByVirtualPath,
  };
}
