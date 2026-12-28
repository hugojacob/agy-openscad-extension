// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Writable } from 'node:stream';
import test from 'node:test';
import vm from 'node:vm';
import { IterationStore } from '../src/mcp-app/iterationStore.ts';
import { ServerLogger } from '../src/mcp-app/logger.ts';
import { createMcpServerHandler } from '../src/mcp-app/requestRouter.ts';
import { createServerContext } from '../src/mcp-app/serverContext.ts';
import { JsonRpcTransport } from '../src/mcp-app/transport.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const BUILT_VIEWER_HTML = join(REPO_ROOT, 'antigravity-plugin', 'scripts', 'viewer.html');

class CaptureWritable extends Writable {
  chunks: string[] = [];

  override _write(
    chunk: Buffer | string,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void
  ): void {
    this.chunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
    callback();
  }

  messages(): Array<Record<string, unknown>> {
    return this.chunks
      .join('')
      .split('\n')
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  }
}

function createFakeClassList(initial: string[] = []) {
  const set = new Set<string>(initial);
  return {
    add: (...cls: string[]) => cls.forEach((c) => set.add(c)),
    remove: (...cls: string[]) => cls.forEach((c) => set.delete(c)),
    toggle: (c: string, force?: boolean) => {
      if (force === undefined) {
        if (set.has(c)) {
          set.delete(c);
          return false;
        }
        set.add(c);
        return true;
      }
      if (force) set.add(c);
      else set.delete(c);
      return force;
    },
    contains: (c: string) => set.has(c),
  };
}

function createMockElement(tagName: string, id = ''): Record<string, unknown> {
  const listeners = new Map<string, Array<(e: unknown) => void>>();
  const attrs = new Map<string, string>();
  const children: Array<Record<string, unknown>> = [];
  const styleProps = new Map<string, string>();
  const styleObj: Record<string, unknown> = {
    setProperty: (k: string, v: string) => styleProps.set(k, v),
    getPropertyValue: (k: string) => styleProps.get(k) ?? '',
    removeProperty: (k: string) => styleProps.delete(k),
    _props: styleProps,
  };

  const el: Record<string, unknown> = {
    tagName: tagName.toUpperCase(),
    id,
    className: '',
    textContent: '',
    innerHTML: '',
    value: '',
    disabled: false,
    hidden: false,
    options: [],
    width: 640,
    height: 480,
    clientWidth: 640,
    clientHeight: 480,
    offsetWidth: 640,
    offsetHeight: 480,
    dataset: {},
    style: styleObj,
    classList: createFakeClassList(),
    children,
    addEventListener: (type: string, fn: (e: unknown) => void) => {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    removeEventListener: (type: string, fn: (e: unknown) => void) => {
      const list = listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent: (ev: { type: string }) => {
      for (const fn of listeners.get(ev.type) ?? []) fn(ev);
      return true;
    },
    setAttribute: (k: string, v: string) => attrs.set(k, String(v)),
    getAttribute: (k: string) => attrs.get(k) ?? null,
    removeAttribute: (k: string) => attrs.delete(k),
    hasAttribute: (k: string) => attrs.has(k),
    appendChild: (child: Record<string, unknown>) => {
      children.push(child);
      return child;
    },
    remove: () => {},
    replaceChildren: (...nodes: Array<Record<string, unknown>>) => {
      children.length = 0;
      children.push(...nodes);
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    closest: () => null,
    contains: () => false,
    focus: () => {},
    blur: () => {},
    setSelectionRange: () => {},
    scrollIntoView: () => {},
    getBoundingClientRect: () => ({
      left: 0,
      top: 0,
      right: 640,
      bottom: 480,
      width: 640,
      height: 480,
      x: 0,
      y: 0,
    }),
    getContext: (kind: string) => {
      if (kind === '2d') {
        return {
          clearRect: () => {},
          fillRect: () => {},
          drawImage: () => {},
          save: () => {},
          restore: () => {},
          beginPath: () => {},
          arc: () => {},
          clip: () => {},
          stroke: () => {},
          fill: () => {},
          moveTo: () => {},
          lineTo: () => {},
          strokeStyle: '',
          fillStyle: '',
          lineWidth: 1,
        };
      }
      if (kind === 'webgl2') {
        const glBase: Record<string, unknown> = {
          VERTEX_SHADER: 0x8b31,
          FRAGMENT_SHADER: 0x8b30,
          COMPILE_STATUS: 0x8b81,
          LINK_STATUS: 0x8b82,
          ARRAY_BUFFER: 0x8892,
          STATIC_DRAW: 0x88e4,
          DYNAMIC_DRAW: 0x88e8,
          FLOAT: 0x1406,
          TRIANGLES: 0x0004,
          LINES: 0x0001,
          LINE_STRIP: 0x0003,
          DEPTH_TEST: 0x0b71,
          BLEND: 0x0be2,
          SCISSOR_TEST: 0x0c11,
          CULL_FACE: 0x0b44,
          SRC_ALPHA: 0x0302,
          ONE_MINUS_SRC_ALPHA: 0x0303,
          COLOR_BUFFER_BIT: 0x4000,
          DEPTH_BUFFER_BIT: 0x0100,
          LEQUAL: 0x0203,
          createShader: () => ({}),
          createProgram: () => ({}),
          createBuffer: () => ({}),
          createVertexArray: () => ({}),
          getShaderParameter: () => true,
          getProgramParameter: () => true,
          getShaderInfoLog: () => '',
          getProgramInfoLog: () => '',
          getUniformLocation: () => ({}),
          getAttribLocation: () => 0,
          isContextLost: () => false,
          getExtension: () => null,
        };
        return new Proxy(glBase, {
          get(target, prop) {
            if (prop in target) return target[prop as string];
            return () => undefined;
          },
        });
      }
      return null;
    },
  };
  return el;
}

test('AUDIT-D8: built viewer.html executes end-to-end in node:vm wired to createMcpServerHandler (handshake, origin pin, tool-result, deferred fetch, pagehide dispose)', async () => {
  assert.ok(existsSync(BUILT_VIEWER_HTML), 'built viewer.html must exist before running iframe contract test');
  const html = readFileSync(BUILT_VIEWER_HTML, 'utf8');
  const scriptMatch = html.match(/<script>([\s\S]*)<\/script>/);
  assert.ok(scriptMatch, 'viewer.html must contain an inline <script> bundle');
  const viewerScript = scriptMatch[1];

  // Collect every id="..." from the built HTML markup
  const ids = new Map<string, Record<string, unknown>>();
  for (const m of html.matchAll(/<([a-z0-9]+)\b[^>]*\bid="([^"]+)"/gi)) {
    const tag = m[1];
    const id = m[2];
    if (!ids.has(id)) {
      ids.set(id, createMockElement(tag, id));
    }
  }

  // Track window/document listeners, ResizeObserver lifecycle, and posted messages
  const windowListeners = new Map<string, Set<(ev: unknown) => void>>();
  let resizeObserverDisconnected = false;
  const postedToParent: Array<{ msg: Record<string, unknown>; targetOrigin: string }> = [];

  const parentWindow = {
    postMessage: (msg: Record<string, unknown>, targetOrigin: string) => {
      postedToParent.push({ msg, targetOrigin });
    },
  };

  const docRoot = createMockElement('html', 'doc-root');
  const docBody = createMockElement('body', 'doc-body');

  const fakeDocument = {
    documentElement: docRoot,
    body: docBody,
    getElementById: (id: string) => ids.get(id) ?? null,
    createElement: (tag: string) => createMockElement(tag),
    createElementNS: (_ns: string, tag: string) => createMockElement(tag),
    createTextNode: (t: string) => ({ textContent: t }),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  class FakeResizeObserver {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {
      resizeObserverDisconnected = true;
    }
  }

  const fakeWindow: Record<string, unknown> = {
    parent: parentWindow,
    devicePixelRatio: 1,
    innerWidth: 1024,
    innerHeight: 768,
    document: fakeDocument,
    localStorage: {
      getItem: () => null,
      setItem: () => {},
    },
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    addEventListener: (type: string, fn: (ev: unknown) => void) => {
      let set = windowListeners.get(type);
      if (!set) {
        set = new Set();
        windowListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener: (type: string, fn: (ev: unknown) => void) => {
      windowListeners.get(type)?.delete(fn);
    },
    setTimeout,
    clearTimeout,
    URL: {
      createObjectURL: () => 'blob:fake',
      revokeObjectURL: () => {},
    },
    atob: (b64: string) => Buffer.from(b64, 'base64').toString('binary'),
    btoa: (bin: string) => Buffer.from(bin, 'binary').toString('base64'),
  };

  const dispatchWinEvent = (type: string, payload: Record<string, unknown>) => {
    for (const fn of [...(windowListeners.get(type) ?? [])]) {
      fn({ type, ...payload });
    }
  };

  const sandbox = {
    window: fakeWindow,
    self: fakeWindow,
    globalThis: fakeWindow,
    document: fakeDocument,
    navigator: { clipboard: { writeText: async () => {} } },
    ResizeObserver: FakeResizeObserver,
    Node: class FakeNode {},
    HTMLElement: class FakeHTMLElement {},
    SVGElement: class FakeSVGElement {},
    DOMParser: class FakeDOMParser {
      parseFromString() {
        return {
          documentElement: createMockElement('svg'),
          querySelector: () => null,
        };
      }
    },
    Blob,
    URL: fakeWindow.URL,
    atob: fakeWindow.atob,
    btoa: fakeWindow.btoa,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: fakeWindow.requestAnimationFrame,
    cancelAnimationFrame: fakeWindow.cancelAnimationFrame,
    performance: { now: () => Date.now() },
    console,
    Math,
    JSON,
    Map,
    Set,
    Array,
    Object,
    Promise,
    Number,
    String,
    Boolean,
    RegExp,
    Error,
    AbortController,
    AbortSignal,
    Float32Array,
    Uint32Array,
    Uint8Array,
    Int32Array,
  };

  vm.createContext(sandbox);
  vm.runInContext(viewerScript, sandbox, { filename: 'viewer.html' });

  // 1. Viewer must immediately send ui/initialize via window.parent.postMessage
  await new Promise<void>((r) => setImmediate(r));
  const initMsg = postedToParent.find((p) => p.msg.method === 'ui/initialize');
  assert.ok(initMsg, 'viewer.html must initiate ui/initialize handshake on boot');
  const initId = initMsg.msg.id;

  // 2. Spoofed source (not window.parent) must be rejected before pinning
  dispatchWinEvent('message', {
    source: { spoofed: true },
    origin: 'https://evil.example',
    data: {
      jsonrpc: '2.0',
      id: initId,
      result: { hostContext: { theme: 'light' }, hostCapabilities: {} },
    },
  });
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(
    postedToParent.some((p) => p.msg.method === 'ui/notifications/initialized'),
    false,
    'spoofed event.source must be ignored by viewerRpc'
  );

  // 3. Legitimate host response pins origin to https://host.antigravity.local and triggers initialized + size-changed
  const hostOrigin = 'https://host.antigravity.local';
  dispatchWinEvent('message', {
    source: parentWindow,
    origin: hostOrigin,
    data: {
      jsonrpc: '2.0',
      id: initId,
      result: {
        hostContext: { theme: 'dark', styles: { variables: { '--color-background-primary': '#101218' } } },
        hostCapabilities: { updateModelContext: true },
      },
    },
  });
  await new Promise<void>((r) => setImmediate(r));
  assert.ok(
    postedToParent.some((p) => p.msg.method === 'ui/notifications/initialized'),
    'viewer must send ui/notifications/initialized after legitimate ui/initialize response'
  );
  assert.ok(
    postedToParent.some((p) => p.msg.method === 'ui/notifications/size-changed'),
    'viewer must send ui/notifications/size-changed after handshake'
  );

  // 4. Spoofed cross-origin notification from parent window after pin must be rejected
  const styleProps = (docRoot.style as { _props: Map<string, string> })._props;
  const bgBeforeSpoof = styleProps.get('--vscode-editor-background');
  dispatchWinEvent('message', {
    source: parentWindow,
    origin: 'https://attacker.example',
    data: {
      jsonrpc: '2.0',
      method: 'ui/notifications/host-context-changed',
      params: { theme: 'light', styles: { variables: { '--color-background-primary': '#ffffff' } } },
    },
  });
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(
    styleProps.get('--vscode-editor-background'),
    bgBeforeSpoof,
    'cross-origin message after origin pin must be ignored'
  );

  // 5. Wire real createMcpServerHandler to verify live deferredMeshId round-trip!
  const tmpRoot = mkdtempSync(join(tmpdir(), 'openscad-vm-iframe-'));
  try {
    const ctx = createServerContext({
      iterationStore: new IterationStore({ rootDir: join(tmpRoot, 'iters') }),
      logger: new ServerLogger({ stderrMinLevel: null }),
    });
    const mcpOut = new CaptureWritable();
    const mcpTransport = new JsonRpcTransport({ output: mcpOut as unknown as Writable });
    const handler = createMcpServerHandler({
      transport: mcpTransport,
      serverContext: ctx,
      getViewerHtmlFn: () => html,
    });
    await handler.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {} },
    });
    await handler.handleRequest({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
      params: {},
    });

    const sampleOff = [
      'OFF',
      '4 4 0',
      '0 0 0',
      '10 0 0',
      '0 10 0',
      '0 0 10',
      '3 0 1 2',
      '3 0 1 3',
      '3 1 2 3',
      '3 2 0 3',
    ].join('\n');
    const deferredId = ctx.deferredAssets.put(
      {
        mode: '3d',
        format: 'off',
        dataText: sampleOff,
      },
      'mesh_vm_tetra_01'
    );

    // Deliver ui/notifications/tool-result with meshDeferred: true
    const countBeforeToolResult = postedToParent.length;
    dispatchWinEvent('message', {
      source: parentWindow,
      origin: hostOrigin,
      data: {
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-result',
        params: {
          structuredContent: {
            ok: true,
            mode: '3d',
            format: 'off',
            displayName: 'tetra.scad',
            sourceCode: 'polyhedron(...);',
            triangleCount: 4,
            bounds: { min: [0, 0, 0], max: [10, 10, 10], size: [10, 10, 10] },
            meshDeferred: true,
            deferredMeshId: deferredId,
          },
        },
      },
    });
    await new Promise<void>((r) => setImmediate(r));

    const fetchCall = postedToParent
      .slice(countBeforeToolResult)
      .find((p) => p.msg.method === 'tools/call');
    assert.ok(fetchCall, 'viewer must issue tools/call render_scad to fetch deferredMeshId');
    assert.equal(fetchCall.targetOrigin, hostOrigin, 'viewer must target pinned hostOrigin on postMessage');

    // Execute the exact tools/call request against the real MCP server handler and return the reply to the viewer
    await handler.handleRequest({
      jsonrpc: '2.0',
      id: 99,
      method: 'tools/call',
      params: fetchCall.msg.params as Record<string, unknown>,
    });
    const serverReply = mcpOut.messages().find((m) => m.id === 99);
    assert.ok(serverReply?.result, 'real MCP server handler must serve deferredMeshId');

    dispatchWinEvent('message', {
      source: parentWindow,
      origin: hostOrigin,
      data: {
        jsonrpc: '2.0',
        id: fetchCall.msg.id,
        result: serverReply.result,
      },
    });
    await new Promise<void>((r) => setImmediate(r));

    assert.equal(ids.get('hud-file')?.textContent, 'tetra.scad', 'HUD must reflect rendered model displayName');
    assert.match(String(ids.get('hud-stats')?.textContent ?? ''), /4 tris/, 'HUD stats must reflect deferred OFF mesh triangle count');

    // Verify resources/read ui://openscad/viewer.html advertises exact empty CSP allowlists
    await handler.handleRequest({
      jsonrpc: '2.0',
      id: 100,
      method: 'resources/read',
      params: { uri: 'ui://openscad/viewer.html' },
    });
    const viewerRes = mcpOut.messages().find((m) => m.id === 100)?.result as {
      contents?: Array<{
        _meta?: {
          ui?: {
            csp?: {
              connectDomains?: string[];
              resourceDomains?: string[];
              frameDomains?: string[];
              baseUriDomains?: string[];
            };
          };
        };
      }>;
    };
    const csp = viewerRes?.contents?.[0]?._meta?.ui?.csp;
    assert.deepEqual(csp, { connectDomains: [], resourceDomains: [] });

    mcpTransport.dispose();
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }

  // 6. Firing pagehide (and duplicate unload) runs idempotent disposeViewer cleanly
  assert.ok((windowListeners.get('message')?.size ?? 0) > 0, 'message listener must be registered before pagehide');
  dispatchWinEvent('pagehide', {});
  assert.equal(resizeObserverDisconnected, true, 'pagehide must disconnect ResizeObserver');
  assert.equal(
    windowListeners.get('message')?.size ?? 0,
    0,
    'pagehide must remove window message listener via viewerRpc.dispose()'
  );
  // Second unload call must remain idempotent and never throw
  assert.doesNotThrow(() => dispatchWinEvent('unload', {}));

  // 7. Standalone __OPENSCAD_PRELOADED_PAYLOAD__ boot renders without sending ui/initialize
  const standalonePosted: unknown[] = [];
  const standaloneIds = new Map<string, Record<string, unknown>>();
  for (const m of html.matchAll(/<([a-z0-9]+)\b[^>]*\bid="([^"]+)"/gi)) {
    if (!standaloneIds.has(m[2])) standaloneIds.set(m[2], createMockElement(m[1], m[2]));
  }
  const standaloneDoc = {
    ...fakeDocument,
    documentElement: createMockElement('html', 'sa-root'),
    body: createMockElement('body', 'sa-body'),
    getElementById: (id: string) => standaloneIds.get(id) ?? null,
  };
  const standaloneWin: Record<string, unknown> = {
    ...fakeWindow,
    parent: { postMessage: (msg: unknown) => standalonePosted.push(msg) },
    document: standaloneDoc,
    addEventListener: () => {},
    removeEventListener: () => {},
    __OPENSCAD_PRELOADED_PAYLOAD__: {
      ok: true,
      mode: '3d',
      format: 'off',
      displayName: 'standalone_tetra.scad',
      sourceCode: 'polyhedron(...);',
      triangleCount: 4,
      bounds: { min: [0, 0, 0], max: [10, 10, 10], size: [10, 10, 10] },
      dataText: [
        'OFF',
        '4 4 0',
        '0 0 0',
        '10 0 0',
        '0 10 0',
        '0 0 10',
        '3 0 1 2',
        '3 0 1 3',
        '3 1 2 3',
        '3 2 0 3',
      ].join('\n'),
    },
  };
  const standaloneSandbox = {
    ...sandbox,
    window: standaloneWin,
    self: standaloneWin,
    globalThis: standaloneWin,
    document: standaloneDoc,
  };
  vm.createContext(standaloneSandbox);
  vm.runInContext(viewerScript, standaloneSandbox, { filename: 'viewer-standalone.html' });
  assert.equal(standalonePosted.length, 0, 'standalone preload mode must not emit ui/initialize postMessage');
  assert.equal(standaloneIds.get('hud-file')?.textContent, 'standalone_tetra.scad');
  assert.match(String(standaloneIds.get('hud-stats')?.textContent ?? ''), /4 tris/);
});
