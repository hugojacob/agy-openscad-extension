// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import { normalizeIterationDescription } from '../shared/iterationHistory.ts';
import { SERVER_ITER_DEFERRED_ID_RE } from './deferredAssets.ts';
import { evaluateScadDiff } from './diffService.ts';
import { evaluateScadExport } from './exportService.ts';
import { VALID_MODEL_KEY_RE, isValidIterationId } from './iterationStore.ts';
import { isValidMcpLogLevel } from './logger.ts';
import { sanitizeOverrides } from './pathSecurity.ts';
import { evaluateScad } from './previewService.ts';
import {
  negotiateProtocolVersion,
  validateToolArguments,
} from './protocolValidation.ts';
import { dispatchRenderScadAction } from './renderActions.ts';
import {
  getDefaultServerContext,
  type ProgressReporter,
  type ServerContext,
} from './serverContext.ts';
import { getGitRefBundleCacheStats } from './gitSource.ts';
import {
  HEALTH_RESOURCE_URI,
  MCP_TOOLS,
  SERVER_INFO,
  VIEWER_RESOURCE_URI,
  findToolDefinition,
} from './toolsSchema.ts';
import {
  JSONRPC_INTERNAL_ERROR,
  JSONRPC_INVALID_PARAMS,
  JSONRPC_INVALID_REQUEST,
  JSONRPC_METHOD_NOT_FOUND,
  JSONRPC_SERVER_NOT_INITIALIZED,
  type JsonRpcReplySink,
  type JsonRpcRequest,
  type JsonRpcTransport,
} from './transport.ts';
import {
  NODE_RUNTIME_INFO,
  serverResolvePersistedIterationMesh,
} from './wasmRuntime.ts';
import { listOpenScadLibrariesAsync } from './workspaceDeps.ts';

export type McpLifecycleState = 'uninitialized' | 'initialized';

export interface McpServerHandlerOptions {
  transport: JsonRpcTransport;
  serverContext?: ServerContext;
  getViewerHtmlFn?: () => string;
  enforceLifecycle?: boolean;
}

export interface McpServerHandler {
  handleRequest(req: JsonRpcRequest, replyTransport?: JsonRpcReplySink): Promise<void>;
  getClientSupportsUi(): boolean;
  getLifecycleState(): McpLifecycleState;
  getNegotiatedProtocolVersion(): string | null;
}

async function handleDeferredMeshLookup(
  reply: JsonRpcReplySink,
  sctx: ServerContext,
  id: string | number,
  args: Record<string, unknown>
): Promise<boolean> {
  if (typeof args.deferredMeshId !== 'string') {
    return false;
  }

  const deferredId = args.deferredMeshId;
  const cached = sctx.deferredAssets.get(deferredId);
  if (cached) {
    reply.send({
      jsonrpc: '2.0',
      id,
      result: {
        isError: false,
        content: [{ type: 'text', text: 'Loaded cached geometry.' }],
        structuredContent: {
          ok: true,
          mode: cached.mode,
          format: cached.format,
          dataText: cached.dataText,
        },
      },
    });
    return true;
  }

  // Tier 1 deterministic iteration fallback (survives RAM eviction & server restarts)
  const iterMatch = SERVER_ITER_DEFERRED_ID_RE.exec(deferredId);
  if (iterMatch) {
    const [, iterModelKey, iterId] = iterMatch;
    if (VALID_MODEL_KEY_RE.test(iterModelKey) && isValidIterationId(iterId)) {
      const resolvedAbsEntry = await sctx.resolveAuthorizedEntryPathAsync(iterModelKey, undefined);
      const storeHandle = await sctx.resolveIterationStoreForModelAsync({
        absEntry: resolvedAbsEntry,
        modelKey: iterModelKey,
        ensureGit: false,
      });
      const resolved = await serverResolvePersistedIterationMesh(iterModelKey, iterId, {
        store: storeHandle.store,
        loadIterationAsync: storeHandle.loadIterationAsync,
        absEntry: resolvedAbsEntry,
        workspaceRoot: storeHandle.workspaceRoot,
        logger: sctx.logger,
        timeoutMs: typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined,
        rpcRequestId: id,
      });
      if (resolved) {
        sctx.deferredAssets.put(
          {
            mode: resolved.mode,
            format: resolved.format,
            dataText: resolved.dataText,
          },
          deferredId
        );
        reply.send({
          jsonrpc: '2.0',
          id,
          result: {
            isError: false,
            content: [{ type: 'text', text: 'Loaded persisted iteration geometry.' }],
            structuredContent: {
              ok: true,
              mode: resolved.mode,
              format: resolved.format,
              dataText: resolved.dataText,
            },
          },
        });
        return true;
      }
    }
  }

  reply.send({
    jsonrpc: '2.0',
    id,
    result: {
      isError: true,
      content: [{ type: 'text', text: 'Deferred mesh expired; re-render required.' }],
      structuredContent: {
        ok: false,
        error: 'Deferred mesh expired',
      },
    },
  });
  return true;
}

function extractProgressToken(params: Record<string, unknown> | undefined): string | number | undefined {
  const meta = params?._meta;
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
    return undefined;
  }
  const token = (meta as Record<string, unknown>).progressToken;
  if (typeof token === 'string' && token.length > 0) {
    return token;
  }
  if (typeof token === 'number' && Number.isFinite(token)) {
    return token;
  }
  return undefined;
}

/**
 * Creates a pure, directly testable MCP JSON-RPC 2.0 request router decoupled from
 * process.stdin/process.stdout and CLI signal handlers, with lifecycle enforcement,
 * structured logging (`logging/setLevel`), progress notifications, runtime health
 * introspection (`openscad://runtime/health`), and full ServerContext DI.
 */
export function createMcpServerHandler(options: McpServerHandlerOptions): McpServerHandler {
  const { transport } = options;
  const baseCtx = options.serverContext ?? getDefaultServerContext();
  const sctx: ServerContext = options.getViewerHtmlFn
    ? { ...baseCtx, getViewerHtml: options.getViewerHtmlFn }
    : baseCtx;

  const enforceLifecycle = options.enforceLifecycle ?? true;
  const serverStartedAt = performance.now();

  sctx.logger.setNotificationSink(({ level, logger, data }) => {
    transport.sendNotification('notifications/message', { level, logger, data });
  });

  let clientSupportsUi = false;
  let lifecycleState: McpLifecycleState = 'uninitialized';
  let negotiatedProtocolVersion: string | null = null;

  function buildSanitizedHealthPayload(): Record<string, unknown> {
    const mem = process.memoryUsage();
    const pool = sctx.getWasmPoolIfInitialized();
    return {
      server: {
        name: SERVER_INFO.name,
        version: SERVER_INFO.version,
        uptimeMs: Math.max(0, Math.round(performance.now() - serverStartedAt)),
        lifecycleState,
        negotiatedProtocolVersion,
        clientSupportsUi,
      },
      runtime: {
        nodeVersion: NODE_RUNTIME_INFO.nodeVersion,
        nodeMajor: NODE_RUNTIME_INFO.nodeMajor,
        isBundledRuntime: NODE_RUNTIME_INFO.isBundledRuntime,
        isSupported: NODE_RUNTIME_INFO.isSupported,
        platform: process.platform,
        arch: process.arch,
      },
      memory: {
        rssBytes: mem.rss,
        heapUsedBytes: mem.heapUsed,
        heapTotalBytes: mem.heapTotal,
        externalBytes: mem.external,
      },
      transport: transport.getStats(),
      caches: {
        deferredAssetsCount: sctx.deferredAssets.size,
        deferredAssetsBytes: sctx.deferredAssets.bytes,
        authorizedProjectsCount: sctx.authorizedProjects.size,
        gitRefBundleCache: getGitRefBundleCacheStats(),
      },
      wasmPool: pool ? { initialized: true, ...pool.getMetrics() } : { initialized: false },
    };
  }

  async function handleToolsCall(
    reply: JsonRpcReplySink,
    id: string | number,
    params: Record<string, unknown> | undefined
  ): Promise<void> {
    const rawToolName = params?.name;
    if (typeof rawToolName !== 'string' || rawToolName.trim().length === 0) {
      reply.sendError(
        id,
        JSONRPC_INVALID_PARAMS,
        'Invalid params: tools/call requires a non-empty string "name".'
      );
      return;
    }

    const toolDef = findToolDefinition(rawToolName);
    if (!toolDef) {
      reply.sendError(id, JSONRPC_INVALID_PARAMS, `Unknown tool: ${rawToolName}`);
      return;
    }

    const rawArgs = params?.arguments;
    if (
      rawArgs !== undefined &&
      (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs))
    ) {
      reply.sendError(
        id,
        JSONRPC_INVALID_PARAMS,
        'Invalid params: tools/call "arguments" must be an object when provided.'
      );
      return;
    }

    const validated = validateToolArguments(toolDef.inputSchema, rawArgs, toolDef.name);
    if (!validated.ok) {
      reply.sendToolError(id, validated.error);
      return;
    }
    const args = validated.args;

    const progressToken = extractProgressToken(params);
    const onProgress: ProgressReporter | undefined =
      progressToken !== undefined
        ? (progress, total, message) => {
            transport.sendNotification('notifications/progress', {
              progressToken,
              progress,
              total,
              ...(message ? { message } : {}),
            });
          }
        : undefined;

    sctx.logger.debug(`Executing tool ${toolDef.name}`, {
      component: 'requestRouter',
      rpcId: id,
      tool: toolDef.name,
      action: typeof args.action === 'string' ? args.action : undefined,
    });

    if (toolDef.name === 'view_scad_file') {
      const file = args.file as { name?: string; resourceUri?: string } | undefined;
      reply.send({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: `Opened ${file?.name ?? 'OpenSCAD file'} in viewer.` }],
          structuredContent: file ? { file } : {},
        },
      });
      return;
    }

    if (toolDef.name === 'render_scad') {
      const handledAction = await dispatchRenderScadAction(
        { transport: reply, id, serverContext: sctx, onProgress },
        args
      );
      if (handledAction) {
        return;
      }

      const handledDeferred = await handleDeferredMeshLookup(reply, sctx, id, args);
      if (handledDeferred) {
        return;
      }
    }

    if (toolDef.name === 'preview_openscad' || toolDef.name === 'render_scad') {
      const recordTrigger: 'llm' | 'manual' | 'customizer_save' | undefined =
        toolDef.name === 'preview_openscad'
          ? 'llm'
          : args.recordTrigger === 'manual' || args.recordTrigger === 'customizer_save'
            ? args.recordTrigger
            : undefined;
      const changeDescription = normalizeIterationDescription(
        typeof args.changeDescription === 'string'
          ? args.changeDescription
          : typeof args.description === 'string'
            ? args.description
            : undefined
      );

      const evalResult = await evaluateScad({
        code: typeof args.code === 'string' ? args.code : undefined,
        // Only model-facing preview_openscad may supply a raw filePath; iframe render_scad uses opaque projectId
        filePath:
          toolDef.name === 'preview_openscad' && typeof args.filePath === 'string'
            ? args.filePath
            : undefined,
        projectId:
          toolDef.name === 'render_scad' && typeof args.projectId === 'string'
            ? args.projectId
            : undefined,
        displayName: typeof args.displayName === 'string' ? args.displayName : undefined,
        changeDescription,
        backend: args.backend === 'cgal' ? 'cgal' : 'manifold',
        overrides: sanitizeOverrides(args.overrides),
        exportFormat:
          args.exportFormat === 'stl' ||
          args.exportFormat === 'off' ||
          args.exportFormat === '3mf' ||
          args.exportFormat === 'svg'
            ? args.exportFormat
            : undefined,
        omitLargeMesh: true,
        writeHtmlPreview: toolDef.name === 'preview_openscad' && !clientSupportsUi,
        outputHtmlPath:
          toolDef.name === 'preview_openscad' && typeof args.outputHtmlPath === 'string'
            ? args.outputHtmlPath
            : undefined,
        recordTrigger,
        requestKey: typeof args.requestKey === 'string' ? args.requestKey : undefined,
        supersedeKey: typeof args.supersedeKey === 'string' ? args.supersedeKey : undefined,
        timeoutMs: typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined,
        rpcRequestId: id,
        serverContext: sctx,
        onProgress,
      });
      reply.send({ jsonrpc: '2.0', id, result: evalResult });
      return;
    }

    if (toolDef.name === 'diff_openscad') {
      const diffResult = await evaluateScadDiff({
        filePath: typeof args.filePath === 'string' ? args.filePath : undefined,
        projectId: typeof args.projectId === 'string' ? args.projectId : undefined,
        ref: typeof args.ref === 'string' ? args.ref : undefined,
        beforeCode: typeof args.beforeCode === 'string' ? args.beforeCode : undefined,
        afterCode: typeof args.afterCode === 'string' ? args.afterCode : undefined,
        displayName: typeof args.displayName === 'string' ? args.displayName : undefined,
        backend: args.backend === 'cgal' ? 'cgal' : 'manifold',
        overrides: sanitizeOverrides(args.overrides),
        computationMode: args.computationMode === 'overlay' ? 'overlay' : 'csg3',
        omitLargeMesh: true,
        writeHtmlPreview: !clientSupportsUi,
        outputHtmlPath:
          typeof args.outputHtmlPath === 'string' ? args.outputHtmlPath : undefined,
        requestKey: typeof args.requestKey === 'string' ? args.requestKey : undefined,
        supersedeKey: typeof args.supersedeKey === 'string' ? args.supersedeKey : undefined,
        timeoutMs: typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined,
        rpcRequestId: id,
        serverContext: sctx,
        onProgress,
      });
      reply.send({ jsonrpc: '2.0', id, result: diffResult });
      return;
    }

    if (toolDef.name === 'export_openscad') {
      const exportResult = await evaluateScadExport({
        filePath: typeof args.filePath === 'string' ? args.filePath : undefined,
        code: typeof args.code === 'string' ? args.code : undefined,
        displayName: typeof args.displayName === 'string' ? args.displayName : undefined,
        format: args.format,
        outputPath: typeof args.outputPath === 'string' ? args.outputPath : undefined,
        versionLabel: typeof args.versionLabel === 'string' ? args.versionLabel : undefined,
        overwrite: args.overwrite === true,
        backend: args.backend === 'cgal' ? 'cgal' : 'manifold',
        overrides: sanitizeOverrides(args.overrides),
        exportOptions: args.exportOptions,
        timeoutMs: typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined,
        rpcRequestId: id,
        serverContext: sctx,
        onProgress,
      });
      reply.send({ jsonrpc: '2.0', id, result: exportResult });
      return;
    }

    if (toolDef.name === 'list_openscad_libraries') {
      onProgress?.(0, 2, 'Discovering OpenSCAD libraries');
      const libResult = await listOpenScadLibrariesAsync({
        workspacePath: typeof args.workspacePath === 'string' ? args.workspacePath : undefined,
        library: typeof args.library === 'string' ? args.library : undefined,
        query: typeof args.query === 'string' ? args.query : undefined,
        includeSymbols: typeof args.includeSymbols === 'boolean' ? args.includeSymbols : undefined,
        maxSymbols: typeof args.maxSymbols === 'number' ? args.maxSymbols : undefined,
        logger: sctx.logger,
      });
      onProgress?.(2, 2, 'Library discovery complete');

      const lines: string[] = [];
      if (libResult.libraries.length === 0) {
        lines.push(
          `No OpenSCAD libraries discovered across ${libResult.searchRoots.length} existing search root(s) (${libResult.durationMs} ms).`
        );
      } else {
        lines.push(
          `Discovered ${libResult.libraries.length} OpenSCAD librar${libResult.libraries.length === 1 ? 'y' : 'ies'} across ${libResult.searchRoots.length} root(s) (${libResult.durationMs} ms):`
        );
        for (const lib of libResult.libraries) {
          const previewEntries = lib.entryFiles.slice(0, 4).join(', ');
          lines.push(
            `- ${lib.name} (${lib.scadFileCount} .scad file${lib.scadFileCount === 1 ? '' : 's'}, source: ${lib.source}) — entries: ${previewEntries}`
          );
        }
      }
      if (libResult.symbols.length > 0) {
        lines.push(
          `\nMatching top-level symbols (${libResult.symbols.length}${libResult.truncatedSymbols ? ', truncated' : ''}):`
        );
        for (const sym of libResult.symbols.slice(0, 30)) {
          lines.push(`- ${sym.signature}  [${sym.file}:${sym.line}]`);
        }
        if (libResult.symbols.length > 30) {
          lines.push(`... and ${libResult.symbols.length - 30} more in structuredContent.symbols.`);
        }
      }

      reply.send({
        jsonrpc: '2.0',
        id,
        result: {
          isError: false,
          content: [{ type: 'text', text: lines.join('\n') }],
          structuredContent: libResult,
        },
      });
      return;
    }
  }

  async function handleRequest(
    req: JsonRpcRequest,
    replyTransport?: JsonRpcReplySink
  ): Promise<void> {
    const reply: JsonRpcReplySink = replyTransport ?? transport;
    const { id, method, params } = req;

    if (method === 'notifications/cancelled') {
      const targetId = params?.requestId;
      if (typeof targetId === 'string' || typeof targetId === 'number') {
        sctx.getWasmPoolIfInitialized()?.cancelByRpcId(targetId);
      }
      return;
    }

    if (method === 'notifications/initialized') {
      sctx.logger.debug('Received notifications/initialized', { component: 'requestRouter' });
      return;
    }

    if (id === undefined || id === null) {
      return;
    }

    if (
      enforceLifecycle &&
      lifecycleState === 'uninitialized' &&
      method !== 'initialize' &&
      method !== 'ping'
    ) {
      reply.sendError(
        id,
        JSONRPC_SERVER_NOT_INITIALIZED,
        `Server not initialized: call "initialize" before invoking "${method}".`
      );
      return;
    }

    try {
      switch (method) {
        case 'initialize': {
          if (enforceLifecycle && lifecycleState === 'initialized') {
            reply.sendError(id, JSONRPC_INVALID_REQUEST, 'Server already initialized.');
            return;
          }
          const clientCaps = params?.capabilities as
            | { extensions?: Record<string, unknown> }
            | undefined;
          clientSupportsUi = Boolean(clientCaps?.extensions?.['io.modelcontextprotocol/ui']);
          const protocolVersion = negotiateProtocolVersion(params?.protocolVersion);
          negotiatedProtocolVersion = protocolVersion;
          lifecycleState = 'initialized';
          reply.send({
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion,
              serverInfo: SERVER_INFO,
              capabilities: {
                tools: { listChanged: false },
                resources: { subscribe: false, listChanged: false },
                logging: {},
                extensions: {
                  'io.modelcontextprotocol/ui': {},
                },
              },
              _meta: {
                runtime: {
                  nodeVersion: NODE_RUNTIME_INFO.nodeVersion,
                  nodeMajor: NODE_RUNTIME_INFO.nodeMajor,
                  ...(NODE_RUNTIME_INFO.electronVersion
                    ? { electronVersion: NODE_RUNTIME_INFO.electronVersion }
                    : {}),
                  isBundledRuntime: NODE_RUNTIME_INFO.isBundledRuntime,
                  isSupported: NODE_RUNTIME_INFO.isSupported,
                  label: NODE_RUNTIME_INFO.label,
                  ...(NODE_RUNTIME_INFO.warning ? { warning: NODE_RUNTIME_INFO.warning } : {}),
                },
              },
            },
          });
          return;
        }

        case 'ping': {
          reply.send({ jsonrpc: '2.0', id, result: {} });
          return;
        }

        case 'logging/setLevel': {
          const level = params?.level;
          if (!isValidMcpLogLevel(level)) {
            reply.sendError(
              id,
              JSONRPC_INVALID_PARAMS,
              `Invalid log level: ${JSON.stringify(level)}`
            );
            return;
          }
          sctx.logger.setClientLogLevel(level);
          reply.send({ jsonrpc: '2.0', id, result: {} });
          return;
        }

        case 'tools/list': {
          reply.send({ jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } });
          return;
        }

        case 'resources/list': {
          reply.send({
            jsonrpc: '2.0',
            id,
            result: {
              resources: [
                {
                  uri: VIEWER_RESOURCE_URI,
                  name: 'OpenSCAD Interactive 3D/2D Viewer',
                  description: 'WebGL2 CAD 3D and 2D SVG viewer for OpenSCAD models.',
                  mimeType: 'text/html;profile=mcp-app',
                  _meta: {
                    ui: {
                      csp: {
                        connectDomains: [],
                        resourceDomains: [],
                      },
                    },
                  },
                },
                {
                  uri: HEALTH_RESOURCE_URI,
                  name: 'OpenSCAD Runtime Health & Telemetry',
                  description:
                    'Sanitized read-only JSON snapshot of MCP server runtime, memory, transport queue, cache, and WASM worker pool metrics (no host paths).',
                  mimeType: 'application/json',
                },
              ],
            },
          });
          return;
        }

        case 'resources/read': {
          const uri = params?.uri as string | undefined;
          if (uri === HEALTH_RESOURCE_URI) {
            reply.send({
              jsonrpc: '2.0',
              id,
              result: {
                contents: [
                  {
                    uri: HEALTH_RESOURCE_URI,
                    mimeType: 'application/json',
                    text: JSON.stringify(buildSanitizedHealthPayload()),
                  },
                ],
              },
            });
            return;
          }
          if (uri !== VIEWER_RESOURCE_URI) {
            reply.sendError(id, -32002, `Unknown resource URI: ${String(uri)}`);
            return;
          }
          reply.send({
            jsonrpc: '2.0',
            id,
            result: {
              contents: [
                {
                  uri: VIEWER_RESOURCE_URI,
                  mimeType: 'text/html;profile=mcp-app',
                  text: sctx.getViewerHtml(),
                  _meta: {
                    ui: {
                      csp: {
                        connectDomains: [],
                        resourceDomains: [],
                      },
                    },
                  },
                },
              ],
            },
          });
          return;
        }

        case 'tools/call': {
          const startedAt = performance.now();
          await handleToolsCall(reply, id, params);
          const pool = sctx.getWasmPoolIfInitialized();
          sctx.logger.debug('Completed tools/call', {
            component: 'requestRouter',
            rpcId: id,
            tool: typeof params?.name === 'string' ? params.name : undefined,
            durationMs: Math.round(performance.now() - startedAt),
            ...(pool ? { poolMetrics: pool.getMetrics() } : {}),
          });
          return;
        }

        default: {
          reply.sendError(id, JSONRPC_METHOD_NOT_FOUND, `Method not found: ${method}`);
        }
      }
    } catch (err) {
      sctx.logger.error('Unhandled error in MCP request handler', {
        component: 'requestRouter',
        rpcId: id,
        method,
        error: err,
      });
      reply.sendError(
        id,
        JSONRPC_INTERNAL_ERROR,
        err instanceof Error ? err.message : String(err)
      );
    }
  }

  return {
    handleRequest,
    getClientSupportsUi: () => clientSupportsUi,
    getLifecycleState: () => lifecycleState,
    getNegotiatedProtocolVersion: () => negotiatedProtocolVersion,
  };
}
