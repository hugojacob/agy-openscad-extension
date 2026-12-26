---
name: mcp-audit
description: >-
  Perform a rigorous, reproducible 0–10 architectural, protocol, security,
  performance, and testing evaluation of any Model Context Protocol (MCP) server
  (and optional MCP Apps UI client) in a workspace, producing a weighted
  8-dimension scorecard, line-cited positive/negative findings, and a prioritized
  roadmap to reach a target score (default 9.5/10). Also invoke automatically
  during the development cycle whenever MCP server, MCP App client, or MCP
  manifest files are modified to enforce the 9.5/10 quality bar and prevent
  regressions.
---

<!--
  Copyright (c) 2026 Hugo Drumond Jacob
  SPDX-License-Identifier: MIT
  Licensed under the MIT License. See LICENSE for details.
-->

# MCP Implementation Audit (`mcp-audit`)

Use this skill whenever:
- The user asks to **evaluate, audit, grade, score, benchmark, or review an MCP server / MCP App implementation** on a `0–10` scale and identify improvements to reach a target score (default **9.5 / 10.0**).
- **Development-Cycle Gate**: Any file in the MCP stack (`src/mcp-app/**`, `mcp_config.json`, `plugin.json`, or MCP bundling/transport logic) is created, modified, or deleted in a repo whose workflow enforces `mcp-audit`. Enforce a **9.50 / 10.00** target quality bar and **zero score regression** vs. the prior baseline before opening or finalizing a PR.

---

## 1. Core Principles
1. **Evidence-Only Scoring**: Every single positive (`+`) and negative (`-`) finding MUST cite exact workspace files and line numbers (or command outputs). Never award points on assumptions or outdated documentation.
2. **Calibrated, Non-Sycophantic Grading**:
   - `0.0–3.9`: Broken / insecure / non-conformant prototype.
   - `4.0–5.9`: Functional hobby/demo MCP with major protocol, security, or reliability gaps.
   - `6.0–7.4`: Working server with monolithic structure, sync bottlenecks, or partial spec coverage.
   - `7.5–8.4`: Solid production-grade MCP with real testing and security, but missing advanced spec features, full async I/O, or observability.
   - `8.5–9.2`: High-maturity MCP with strong modular DI, async paths, strict protocol lifecycle, and observability.
   - `9.3–10.0`: State-of-the-art reference MCP implementation (complete spec conformance, zero blocking hot paths, airtight containment across *all* persistence modules, full DI, structured telemetry, and multi-tier tests including live client/iframe contract tests).
3. **Exact Arithmetic**: Every dimension starts at its max weight. Report positive findings (explaining points earned) and explicit negative deductions (`-0.xx`). Verify:
   - `dimension_score = max_weight - sum(negative_deductions_in_dimension)`
   - `sum(positive_credits_in_dimension) == dimension_score`
   - `total_score = sum(all_8_dimension_scores)` (always out of `10.00`).

---

## 2. Reproducible Inspection Workflow

Run these targeted static & runtime discovery steps before scoring:

### Step 1 — Inventory the MCP Surface
Locate and read:
- Plugin/server manifests (`mcp_config.json`, `plugin.json`, `package.json`, `manifest.json`).
- Transport & entrypoint (`server.*`, `index.*`, `transport.*`).
- Protocol router, capability negotiation & schema validation (`requestRouter.*`, `protocolValidation.*`, `toolsSchema.*`).
- All tool/action handlers, persistence stores, subprocess helpers, worker pools, and security/path helpers.
- If an MCP App (`io.modelcontextprotocol/ui`) exists: inspect the iframe/webview `postMessage` JSON-RPC client (`ui/initialize`, `ui/notifications/*`, CSP declarations, origin/source checks, timeouts).
- Test suites (`test/`, E2E harnesses, CI workflows).

### Step 2 — Run Deterministic Static Probes
Execute read-only searches across the MCP server source directory:
1. **Line counts & monolith detection**: `wc -l <mcp-src-dir>/*` — flag any single file >1,000 lines (and severe monoliths >2,000 lines).
2. **Synchronous I/O & subprocess blocking audit**: grep for `execSync|execFileSync|spawnSync|readFileSync|writeFileSync|renameSync|readdirSync|statSync|lstatSync|gzipSync|deflateSync` on request paths.
3. **Symlink & atomic-write consistency audit**: verify *every* disk-writing module (not just the primary exporter) uses temp-file + cryptographic nonce + `lstat`-based symlink verification + cross-platform rename fallback.
4. **Protocol surface checklist**: grep for `initialize`, `notifications/initialized`, `notifications/cancelled`, `notifications/progress`, `logging/setLevel`, `notifications/message`, `outputSchema`, `-32700`, `-32600`, `-32601`, `-32602`, `protocolVersion`, `readOnlyHint`, `destructiveHint`.
5. **Silent failure & process safety audit**: grep for empty `catch\s*\{\s*\}` / `catch\s*\([^)]*\)\s*\{\s*(?:\/\/.*)?\s*\}` blocks and check for `unhandledRejection` / `uncaughtException` / `EPIPE` / `drain` / `pause` handling.
6. **Input bounds & DoS audit**: check stdin line-length caps, outbound write queue bounds, concurrency limits, dependency/file bundle byte caps, and schema validation depth (`required`, `enum`, numeric bounds, discriminated unions).
7. **Live verification**: if tests exist and can run safely, verify current build/test pass status or check recent CI results.

---

## 3. Fixed 8-Dimension Weighted Rubric (Total = 10.00)

| # | Dimension | Max Weight | What 100% (State of the Art) Requires |
| :-: | :--- | :-: | :--- |
| **1** | **Protocol & Lifecycle Conformance** | **1.50** | Strict JSON-RPC 2.0 (`-32700/-32600/-32601/-32602`); `uninitialized → ready` lifecycle gate (`notifications/initialized`); explicit `protocolVersion` negotiation including latest stable MCP spec (`2025-06-18`/`2025-03-26`); real `notifications/cancelled` propagation; `notifications/progress` when `_meta.progressToken` is present; `logging/setLevel`; `outputSchema` when returning `structuredContent`; if MCP App: strict `event.source` + pinned origin + RPC timeouts/cleanup. |
| **2** | **Tool & Schema Design / Agent Ergonomics** | **1.25** | Lean, non-overlapping tool surface; clear agent-facing descriptions; accurate `annotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`); discriminated schemas for multiplexed tools; `outputSchema` for structured responses; clean plain-text fallback for non-UI CLI hosts; ergonomic manifest/config (zero required setup vars; **do NOT deduct points for eager vs. non-eager/lazy tool loading** — keeping an MCP server non-eager/on-demand is a valid, intentional design decision). |
| **3** | **Security, Containment & Authorization** | **1.50** | Uniform `realpath` + `lstat` ancestor symlink walks and cryptographic-nonce atomic writes across **every** write path (exports, restores, stores, snapshots, caches); strict session-bound authorization on every disk-mutating app/iframe action; command/Git/SQL/XSS injection defenses; zero-network/minimal CSP on `ui://` resources; bounded `stdin` line size and argument/payload ceilings. |
| **4** | **Performance, Concurrency & Resource Management** | **1.50** | Non-blocking event loop (async subprocesses with timeouts, async FS & async compression on hot paths, worker isolation for CPU/WASM workloads, zero-copy transfers); bounded LRU caches & payload size budgets; cross-process concurrency safety (advisory locks or CAS) on shared disk stores; bounded outbound write queue + inbound backpressure (`pause`/`resume`). |
| **5** | **Architecture, Modularity & Maintainability** | **1.25** | Thin CLI entrypoint decoupled from pure handler factory; cohesive, acyclic modules with no unsplit >1,500-line monoliths (including MCP App client); explicit Dependency Injection (`ServerContext`) instead of global mutable singletons; minimal/zero runtime dependencies; clean build/bundling pipeline. |
| **6** | **Reliability, Error Handling & Transport Resilience** | **1.00** | `EPIPE`/broken-pipe resilience, write backpressure, bounded in-flight concurrency, graceful `drain()` on EOF/SIGINT/SIGTERM; CWD/corrupt-state recovery; graceful degradation on partial failures; zero silent `catch {}` error swallowing; top-level `unhandledRejection`/`uncaughtException` teardown guards. |
| **7** | **Observability, Diagnostics & Operability** | **0.75** | Structured levelled logging (`stderr` JSON or MCP `logging/setLevel` + `notifications/message`); end-to-end request correlation IDs (`rpcId` → workers/subprocesses); monotonic timing (`performance.now()`); safe runtime introspection without host path leaks; cache/pool/storage health metrics. |
| **8** | **Testing, Packaging & Supply-Chain Discipline** | **1.25** | Direct in-process unit tests for *all* server modules and action handlers; live integration + opaque-box stdio E2E tests against built artifacts; if MCP App: live headless-browser `postMessage` contract test; multi-version CI matrix + strict typechecking; reproducible/pinned packaging and clean license/supply-chain hygiene. |

---

## 4. Deduction Calibration Guide

Apply consistent deductions so scores remain comparable across revisions of the same repo:
- **Minor polish / ergonomic / test-hygiene issue**: `-0.04` to `-0.08`
- **Moderate architectural, schema, or secondary-module gap**: `-0.08` to `-0.14`
- **Significant spec omission, sync hot-path bottleneck, or authorization inconsistency**: `-0.15` to `-0.22`
- **Critical security vulnerability, data-loss bug, or broken JSON-RPC framing**: `-0.25` to `-0.50`
- **Non-Deductible Design Decisions**: Never deduct points for intentional host-ergonomics choices such as keeping an MCP server or its tools non-eager (lazy/on-demand loading instead of `eager: true`).

Never exceed a dimension's max weight in deductions (floor each dimension at `0.00`).

---

## 5. Required Output Format

Always deliver:
1. **Header**: Evaluated commit/branch, target score (default `9.50 / 10.00`), overall score (`X.XX / 10.00`), and exact gap to target.
2. **Executive Scorecard Table**: All 8 dimensions with Weight, Score, %, Deductions, and Gap to Perfect, verified to sum cleanly.
3. **Deep Finding-by-Finding Assessment**: For each of the 8 dimensions, list:
   - **Positive Findings** with `(+0.xx)` score breakdown and clickable file/line links.
   - **Negative Findings** with `(-0.xx)` deduction, clickable file/line links, and deep technical explanation of impact and edge cases.
4. **Prioritized Gap-Closing Roadmap** (whenever `total_score < target_score`): Ordered P0..PN workstreams where each workstream lists concrete code changes, estimated score gain (`+0.xx`), and running projected score until `projected_score >= target_score`.
5. **Diff Tracking & Full PR Upload (on repeat audits & PRs)**: Compare against the previous baseline scorecard (`Before → After → Δ`), flag any regression immediately, and **upload the full MCP evaluation report** (complete 8-dimension scorecard, delta table, all finding-by-finding positive/negative assessments with GitHub-compatible repo links — never local `file://` URIs — and any remaining roadmap) to the PR (in the PR description's `## MCP Audit` section, or as a dedicated PR comment if the PR body would exceed host character limits).
