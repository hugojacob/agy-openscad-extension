// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import { normalizeIterationDescription } from '../shared/iterationHistory.ts';
import {
  SERVER_ITER_DEFERRED_ID_RE,
  cacheDeferredAsset,
  serverGetDeferredAsset,
} from './deferredAssets.ts';
import { evaluateScadDiff } from './diffService.ts';
import { evaluateScadExport } from './exportService.ts';
import { VALID_MODEL_KEY_RE, isValidIterationId } from './iterationStore.ts';
import { sanitizeOverrides } from './pathSecurity.ts';
import { evaluateScad } from './previewService.ts';
import {
  negotiateProtocolVersion,
  validateToolArguments,
} from './protocolValidation.ts';
import { dispatchRenderScadAction } from './renderActions.ts';
import { getViewerHtml } from './standaloneHtml.ts';
import {
  MCP_TOOLS,
  SERVER_INFO,
  VIEWER_RESOURCE_URI,
  findToolDefinition,
} from './toolsSchema.ts';
import {
  JSONRPC_INVALID_PARAMS,
  JSONRPC_METHOD_NOT_FOUND,
  type JsonRpcRequest,
  type JsonRpcTransport,
} from './transport.ts';
import {
  NODE_RUNTIME_INFO,
  getWasmPoolIfInitialized,
  serverResolvePersistedIterationMesh,
} from './wasmRuntime.ts';

export interface McpServerHandlerOptions {
  transport: JsonRpcTransport;
  getViewerHtmlFn?: () => string;
}

export interface McpServerHandler {
  handleRequest(req: JsonRpcRequest): Promise<void>;
  getClientSupportsUi(): boolean;
}

async function handleDeferredMeshLookup(
  transport: JsonRpcTransport,
  id: string | number,
  args: Record<string, unknown>
): Promise<boolean> {
  if (typeof args.deferredMeshId !== 'string') {
    return false;
  }

  const deferredId = args.deferredMeshId;
  const cached = serverGetDeferredAsset(deferredId);
  if (cached) {
    transport.send({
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
      const resolved = await serverResolvePersistedIterationMesh(iterModelKey, iterId, {
        timeoutMs: typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined,
        rpcRequestId: id,
      });
      if (resolved) {
        cacheDeferredAsset(
          {
            mode: resolved.mode,
            format: resolved.format,
            dataText: resolved.dataText,
          },
          deferredId
        );
        transport.send({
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

  transport.send({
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

/**
 * Creates a pure, directly testable MCP JSON-RPC 2.0 request router decoupled from
 * process.stdin/process.stdout and CLI signal handlers.
 */
export function createMcpServerHandler(options: McpServerHandlerOptions): McpServerHandler {
  const { transport } = options;
  const resolveViewerHtml = options.getViewerHtmlFn ?? getViewerHtml;
  let clientSupportsUi = false;

  async function handleToolsCall(
    id: string | number,
    params: Record<string, unknown> | undefined
  ): Promise<void> {
    const rawToolName = params?.name;
    if (typeof rawToolName !== 'string' || rawToolName.trim().length === 0) {
      transport.sendError(
        id,
        JSONRPC_INVALID_PARAMS,
        'Invalid params: tools/call requires a non-empty string "name".'
      );
      return;
    }

    const toolDef = findToolDefinition(rawToolName);
    if (!toolDef) {
      transport.sendError(id, JSONRPC_INVALID_PARAMS, `Unknown tool: ${rawToolName}`);
      return;
    }

    const rawArgs = params?.arguments;
    if (
      rawArgs !== undefined &&
      (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs))
    ) {
      transport.sendError(
        id,
        JSONRPC_INVALID_PARAMS,
        'Invalid params: tools/call "arguments" must be an object when provided.'
      );
      return;
    }

    const validated = validateToolArguments(toolDef.inputSchema, rawArgs);
    if (!validated.ok) {
      transport.sendToolError(id, validated.error);
      return;
    }
    const args = validated.args;

    if (toolDef.name === 'view_scad_file') {
      const file = args.file as { name?: string; resourceUri?: string } | undefined;
      transport.send({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: `Opened ${file?.name ?? 'OpenSCAD file'} in viewer.` }],
          structuredContent: {
            file: file ?? null,
          },
        },
      });
      return;
    }

    if (toolDef.name === 'render_scad') {
      const handledAction = await dispatchRenderScadAction({ transport, id }, args);
      if (handledAction) {
        return;
      }

      const handledDeferred = await handleDeferredMeshLookup(transport, id, args);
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
      });
      transport.send({ jsonrpc: '2.0', id, result: evalResult });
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
      });
      transport.send({ jsonrpc: '2.0', id, result: diffResult });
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
      });
      transport.send({ jsonrpc: '2.0', id, result: exportResult });
      return;
    }
  }

  async function handleRequest(req: JsonRpcRequest): Promise<void> {
    const { id, method, params } = req;

    if (method === 'notifications/cancelled') {
      const targetId = params?.requestId;
      if (typeof targetId === 'string' || typeof targetId === 'number') {
        getWasmPoolIfInitialized()?.cancelByRpcId(targetId);
      }
      return;
    }

    if (id === undefined || id === null) {
      return;
    }

    try {
      switch (method) {
        case 'initialize': {
          const clientCaps = params?.capabilities as
            | { extensions?: Record<string, unknown> }
            | undefined;
          clientSupportsUi = Boolean(clientCaps?.extensions?.['io.modelcontextprotocol/ui']);
          const protocolVersion = negotiateProtocolVersion(params?.protocolVersion);
          transport.send({
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion,
              serverInfo: SERVER_INFO,
              capabilities: {
                tools: { listChanged: false },
                resources: { subscribe: false, listChanged: false },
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
          transport.send({ jsonrpc: '2.0', id, result: {} });
          return;
        }

        case 'tools/list': {
          transport.send({ jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } });
          return;
        }

        case 'resources/list': {
          transport.send({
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
              ],
            },
          });
          return;
        }

        case 'resources/read': {
          const uri = params?.uri as string | undefined;
          if (uri !== VIEWER_RESOURCE_URI) {
            transport.sendError(id, -32002, `Unknown resource URI: ${String(uri)}`);
            return;
          }
          transport.send({
            jsonrpc: '2.0',
            id,
            result: {
              contents: [
                {
                  uri: VIEWER_RESOURCE_URI,
                  mimeType: 'text/html;profile=mcp-app',
                  text: resolveViewerHtml(),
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
          await handleToolsCall(id, params);
          return;
        }

        default: {
          transport.sendError(id, JSONRPC_METHOD_NOT_FOUND, `Method not found: ${method}`);
        }
      }
    } catch (err) {
      transport.sendError(id, -32000, err instanceof Error ? err.message : String(err));
    }
  }

  return {
    handleRequest,
    getClientSupportsUi: () => clientSupportsUi,
  };
}
