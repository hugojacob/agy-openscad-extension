import * as vscode from 'vscode';

interface GitRepository {
  readonly rootUri: vscode.Uri;
  show(ref: string, path: string): Promise<string>;
}

interface GitApi {
  readonly repositories: GitRepository[];
  getRepository(uri: vscode.Uri): GitRepository | null;
}

interface GitExtensionExports {
  getAPI(version: number): GitApi;
}

export type GitHeadResult =
  | {
      ok: true;
      content: string;
      ref: string;
      relativePath: string;
    }
  | {
      ok: false;
      reason: string;
    };

function computeRelativePosixPath(rootUri: vscode.Uri, fileUri: vscode.Uri): string | null {
  const rootPath = rootUri.path.replace(/\/+$/, '');
  const filePath = fileUri.path;
  if (filePath.toLowerCase().startsWith(`${rootPath.toLowerCase()}/`)) {
    return filePath.slice(rootPath.length + 1);
  }
  return null;
}

/**
 * Fetches the contents of a workspace document at a Git ref (default: HEAD) using
 * VS Code's built-in `vscode.git` extension API. Uses zero Node.js APIs so it remains
 * 100% compatible with VS Code Web and degrades gracefully when Git is unavailable.
 */
export async function readFileAtGitRef(
  uri: vscode.Uri,
  ref = 'HEAD'
): Promise<GitHeadResult> {
  const gitExt = vscode.extensions.getExtension<GitExtensionExports>('vscode.git');
  if (!gitExt) {
    return {
      ok: false,
      reason: 'Git extension (vscode.git) is not available in this environment.',
    };
  }

  let api: GitApi;
  try {
    const exports = gitExt.isActive ? gitExt.exports : await gitExt.activate();
    api = exports.getAPI(1);
  } catch (err) {
    return {
      ok: false,
      reason: `Could not access VS Code Git API: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const repo =
    api.getRepository(uri) ??
    api.repositories.find((r) => computeRelativePosixPath(r.rootUri, uri) !== null) ??
    null;

  if (!repo) {
    return {
      ok: false,
      reason: 'This .scad file is not inside an open Git repository.',
    };
  }

  const relPath = computeRelativePosixPath(repo.rootUri, uri);
  if (!relPath) {
    return {
      ok: false,
      reason: 'Could not resolve the file path relative to the Git repository root.',
    };
  }

  try {
    const content = await repo.show(ref, relPath);
    return {
      ok: true,
      content,
      ref,
      relativePath: relPath,
    };
  } catch {
    return {
      ok: false,
      reason: `This file is untracked or does not exist at Git ${ref}.`,
    };
  }
}
