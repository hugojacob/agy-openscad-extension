#!/usr/bin/env bash
# Copyright (c) 2026 Hugo Drumond Jacob
# SPDX-License-Identifier: MIT
# Licensed under the MIT License. See LICENSE for details.

set -euo pipefail

DEFAULT_REPO="hugojacob/agy-openscad-extension"
ARTIFACT_PREFIX="openscad-preview-antigravity-plugin"

usage() {
  cat <<'EOF'
Download and uncompress the GitHub Actions CI plugin artifact for a Pull Request.

Usage:
  scripts/download-pr-artifact.sh <pr-number> [output-dir] [--repo <owner/repo>]

Arguments:
  <pr-number>           Pull request number (e.g. 97 or #97).
  [output-dir]          Destination directory for the uncompressed artifact folder
                        (default: current working directory).

Options:
  -o, --out <dir>       Destination directory (alternative to positional [output-dir]).
  -r, --repo <o/r>      GitHub repository in owner/repo format
                        (default: current git repo via gh, or hugojacob/agy-openscad-extension).
  -h, --help            Show this help message and exit.

Example:
  scripts/download-pr-artifact.sh 97
  scripts/download-pr-artifact.sh 97 /tmp/openscad-test
EOF
}

die() {
  echo "Error: $*" >&2
  exit 1
}

PR_NUMBER=""
OUT_DIR=""
REPO=""

while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    -o|--out)
      [ $# -ge 2 ] || die "Missing value for $1"
      OUT_DIR="$2"
      shift 2
      ;;
    -r|--repo)
      [ $# -ge 2 ] || die "Missing value for $1"
      REPO="$2"
      shift 2
      ;;
    --)
      shift
      break
      ;;
    -*)
      die "Unknown option: $1 (run with --help for usage)"
      ;;
    *)
      if [ -z "$PR_NUMBER" ]; then
        PR_NUMBER="$1"
      elif [ -z "$OUT_DIR" ]; then
        OUT_DIR="$1"
      else
        die "Unexpected extra argument: $1 (run with --help for usage)"
      fi
      shift
      ;;
  esac
done

[ -n "$PR_NUMBER" ] || {
  usage >&2
  die "Missing required <pr-number> argument."
}

PR_NUMBER="${PR_NUMBER#\#}"
case "$PR_NUMBER" in
  ''|*[!0-9]*)
    die "Invalid PR number: '$PR_NUMBER' (expected a positive integer, e.g. 97)"
    ;;
esac
if [ "$PR_NUMBER" -le 0 ] 2>/dev/null; then
  die "Invalid PR number: '$PR_NUMBER' (expected a positive integer)"
fi

command -v gh >/dev/null 2>&1 || die "GitHub CLI ('gh') is required. Install it from https://cli.github.com/"

if [ -z "$OUT_DIR" ]; then
  OUT_DIR="."
fi

if [ -z "$REPO" ]; then
  if REPO_DETECTED="$(gh repo view --json nameWithOwner --jq '.nameWithOwner' 2>/dev/null)" && [ -n "$REPO_DETECTED" ]; then
    REPO="$REPO_DETECTED"
  else
    REPO="$DEFAULT_REPO"
  fi
fi

echo "Looking up PR #${PR_NUMBER} in ${REPO}..."
PR_INFO="$(gh pr view "$PR_NUMBER" --repo "$REPO" --json headRefOid,headRefName,title --jq '[.headRefOid, .headRefName, .title] | @tsv')" \
  || die "Could not fetch PR #${PR_NUMBER} from ${REPO}."

IFS="$(printf '\t')" read -r HEAD_SHA HEAD_BRANCH PR_TITLE <<EOF
$PR_INFO
EOF

[ -n "$HEAD_SHA" ] || die "Could not determine head commit SHA for PR #${PR_NUMBER}."
echo "PR #${PR_NUMBER}: ${PR_TITLE}"
echo "Head: ${HEAD_BRANCH} @ ${HEAD_SHA:0:7}"

# Find workflow runs for this exact PR head SHA, preferring successful pull_request runs
RUN_CANDIDATES="$(
  gh api "repos/${REPO}/actions/runs?head_sha=${HEAD_SHA}&per_page=20" \
    --jq '
      .workflow_runs
      | sort_by([
          (if .event == "pull_request" then 0 else 1 end),
          (if .conclusion == "success" then 0 elif .status == "completed" then 1 else 2 end)
        ])
      | .[]
      | "\(.id)\t\(.status)\t\(.conclusion // "")\t\(.html_url // "")"
    '
)"

[ -n "$RUN_CANDIDATES" ] || die "No GitHub Actions workflow runs found for PR #${PR_NUMBER} (${HEAD_SHA:0:7})."

SELECTED_RUN_ID=""
ARTIFACT_NAME=""
PENDING_RUN_URL=""

while IFS="$(printf '\t')" read -r RUN_ID RUN_STATUS RUN_CONCLUSION RUN_URL; do
  [ -n "$RUN_ID" ] || continue
  if [ "$RUN_STATUS" != "completed" ] && [ -z "$PENDING_RUN_URL" ]; then
    PENDING_RUN_URL="$RUN_URL"
  fi
  FOUND_NAME="$(
    gh api "repos/${REPO}/actions/runs/${RUN_ID}/artifacts" \
      --jq ".artifacts | map(select(.expired == false and (.name | startswith(\"${ARTIFACT_PREFIX}\")))) | .[0].name // \"\"" \
      2>/dev/null || true
  )"
  if [ -n "$FOUND_NAME" ]; then
    SELECTED_RUN_ID="$RUN_ID"
    ARTIFACT_NAME="$FOUND_NAME"
    break
  fi
done <<EOF
$RUN_CANDIDATES
EOF

if [ -z "$SELECTED_RUN_ID" ] || [ -z "$ARTIFACT_NAME" ]; then
  if [ -n "$PENDING_RUN_URL" ]; then
    die "No plugin artifact available yet for PR #${PR_NUMBER} (${HEAD_SHA:0:7}) — checks are still running: ${PENDING_RUN_URL}"
  fi
  die "No non-expired '${ARTIFACT_PREFIX}*' artifact found for PR #${PR_NUMBER} (${HEAD_SHA:0:7})."
fi

case "$ARTIFACT_NAME" in
  ''|*[!A-Za-z0-9._-]*|*..*|.)
    die "Refusing unsafe artifact name: '${ARTIFACT_NAME}'"
    ;;
esac

mkdir -p "$OUT_DIR"
OUT_DIR_ABS="$(cd "$OUT_DIR" && pwd)"
TARGET_DIR="${OUT_DIR_ABS}/${ARTIFACT_NAME}"

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/openscad-pr-artifact.XXXXXX")"
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

echo "Downloading & uncompressing '${ARTIFACT_NAME}' from run ${SELECTED_RUN_ID}..."
gh run download "$SELECTED_RUN_ID" --repo "$REPO" --name "$ARTIFACT_NAME" --dir "$TMP_DIR"

rm -rf "$TARGET_DIR"
if [ -d "${TMP_DIR}/${ARTIFACT_NAME}" ] && [ -f "${TMP_DIR}/${ARTIFACT_NAME}/plugin.json" ]; then
  # New nested artifact layout: <artifact_name>.zip => <artifact_name>/plugin.json
  mv "${TMP_DIR}/${ARTIFACT_NAME}" "$TARGET_DIR"
elif [ -f "${TMP_DIR}/plugin.json" ]; then
  # Backward-compatible fallback for older flat artifacts
  mkdir -p "$TARGET_DIR"
  cp -a "${TMP_DIR}/." "$TARGET_DIR/"
else
  die "Downloaded artifact '${ARTIFACT_NAME}' did not contain plugin.json."
fi

PLUGIN_VERSION="$(sed -n 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "${TARGET_DIR}/plugin.json" | head -n 1)"
PLUGIN_NAME="$(sed -n 's/^[[:space:]]*"name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "${TARGET_DIR}/plugin.json" | head -n 1)"
case "$PLUGIN_NAME" in
  ''|*[!A-Za-z0-9._-]*)
    PLUGIN_NAME="openscad-preview"
    ;;
esac

echo ""
echo "Ready: ${TARGET_DIR}"
if [ -n "$PLUGIN_VERSION" ]; then
  echo "Version: ${PLUGIN_VERSION}"
fi
echo ""
echo "Next steps:"
echo "  agy plugin validate --strict \"${TARGET_DIR}\""
echo "  agy plugin install \"${TARGET_DIR}\""
echo "  agy plugin disable ${PLUGIN_NAME} && agy plugin enable ${PLUGIN_NAME}  # restart the MCP app"
