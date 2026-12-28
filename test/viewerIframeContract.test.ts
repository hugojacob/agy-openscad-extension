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
    append: (...nodes: Array<Record<string, unknown>>) => {
      children.push(...nodes);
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

test('HIST-9 & HIST-11: built viewer.html handles read-only view_scad_file migration notice, no orphan inline fork on Render, migration banner cleanup, and isError guards on clear/migrate', async () => {
  assert.ok(existsSync(BUILT_VIEWER_HTML), 'built viewer.html must exist');
  const html = readFileSync(BUILT_VIEWER_HTML, 'utf8');
  const scriptMatch = html.match(/<script>([\s\S]*)<\/script>/);
  assert.ok(scriptMatch);
  const viewerScript = scriptMatch[1];

  const ids = new Map<string, Record<string, unknown>>();
  for (const m of html.matchAll(/<([a-z0-9]+)\b[^>]*\bid="([^"]+)"/gi)) {
    if (!ids.has(m[2])) ids.set(m[2], createMockElement(m[1], m[2]));
  }
  // Attach mock spinner child for migration banner static-notice toggle verification
  const histBannerSpinner = createMockElement('span', 'hist-mig-spin');
  const histBanner = ids.get('history-migration-banner');
  if (histBanner) {
    histBanner.querySelector = (sel: string) =>
      sel === '.history-migration-spinner' ? histBannerSpinner : null;
  }

  const windowListeners = new Map<string, Set<(ev: unknown) => void>>();
  const postedToParent: Array<{ msg: Record<string, unknown>; targetOrigin: string }> = [];
  const parentWindow = {
    postMessage: (msg: Record<string, unknown>, targetOrigin: string) => {
      postedToParent.push({ msg, targetOrigin });
    },
  };
  const fakeDoc = {
    documentElement: createMockElement('html', 'root'),
    body: createMockElement('body', 'body'),
    getElementById: (id: string) => ids.get(id) ?? null,
    createElement: (tag: string) => createMockElement(tag),
    createElementNS: (_ns: string, tag: string) => createMockElement(tag),
    createTextNode: (t: string) => ({ textContent: t }),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const fakeWin: Record<string, unknown> = {
    parent: parentWindow,
    devicePixelRatio: 1,
    innerWidth: 1024,
    innerHeight: 768,
    document: fakeDoc,
    localStorage: { getItem: () => null, setItem: () => {} },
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
    URL: { createObjectURL: () => 'blob:fake', revokeObjectURL: () => {} },
    atob: (b64: string) => Buffer.from(b64, 'base64').toString('binary'),
    btoa: (bin: string) => Buffer.from(bin, 'binary').toString('base64'),
  };
  const dispatchWinEvent = (type: string, payload: Record<string, unknown>) => {
    for (const fn of [...(windowListeners.get(type) ?? [])]) {
      fn({ type, ...payload });
    }
  };
  const sandbox = {
    window: fakeWin,
    self: fakeWin,
    globalThis: fakeWin,
    document: fakeDoc,
    navigator: { clipboard: { writeText: async () => {} } },
    ResizeObserver: class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    },
    Node: class {},
    HTMLElement: class {},
    SVGElement: class {},
    DOMParser: class {
      parseFromString() {
        return { documentElement: createMockElement('svg'), querySelector: () => null };
      }
    },
    Blob,
    URL: fakeWin.URL,
    atob: fakeWin.atob,
    btoa: fakeWin.btoa,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: fakeWin.requestAnimationFrame,
    cancelAnimationFrame: fakeWin.cancelAnimationFrame,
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
    TextDecoder,
    TextEncoder,
  };

  vm.createContext(sandbox);
  vm.runInContext(viewerScript, sandbox, { filename: 'viewer-history-contract.html' });
  try {
    await new Promise<void>((r) => setImmediate(r));

    const hostOrigin = 'https://host.antigravity.local';
    const initMsg = postedToParent.find((p) => p.msg.method === 'ui/initialize');
    assert.ok(initMsg);
    dispatchWinEvent('message', {
      source: parentWindow,
      origin: hostOrigin,
      data: {
        jsonrpc: '2.0',
        id: initMsg.msg.id,
        result: { hostContext: { theme: 'dark' }, hostCapabilities: {} },
      },
    });
    await new Promise<void>((r) => setImmediate(r));

    // 1. Open file via view_scad_file tool-input
    dispatchWinEvent('message', {
      source: parentWindow,
      origin: hostOrigin,
      data: {
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-input',
        params: {
          arguments: {
            file: {
              name: 'gear.scad',
              resourceUri: 'antigravity-file://ws/gear.scad',
            },
          },
        },
      },
    });
    await new Promise<void>((r) => setImmediate(r));

    const readReq = postedToParent.find((p) => p.msg.method === 'resources/read');
    assert.ok(readReq, 'view_scad_file must request resources/read');
    dispatchWinEvent('message', {
      source: parentWindow,
      origin: hostOrigin,
      data: {
        jsonrpc: '2.0',
        id: readReq.msg.id,
        result: { contents: [{ text: 'teeth = 12;\ncube(teeth);\n' }] },
      },
    });
    await new Promise<void>((r) => setImmediate(r));

    const listReq = postedToParent.find(
      (p) =>
        p.msg.method === 'tools/call' &&
        (p.msg.params as { arguments?: { action?: string } })?.arguments?.action === 'list_iterations'
    );
    assert.ok(listReq, 'view_scad_file must hydrate history via list_iterations');

    const modelKey = 'a'.repeat(64);
    dispatchWinEvent('message', {
      source: parentWindow,
      origin: hostOrigin,
      data: {
        jsonrpc: '2.0',
        id: listReq.msg.id,
        result: {
          isError: false,
          structuredContent: {
            ok: true,
            modelKey,
            hasGitHead: false,
            isInline: false,
            canMutateHistory: false,
            needsParameterMigration: true,
            legacyMigrationCount: 2,
            iterations: [
              {
                id: 'iter_0001_aaaaaaaa',
                index: 1,
                label: 'v1',
                timestamp: 1700000001000,
                trigger: 'llm',
                status: 'ok',
                mode: '3d',
                depsSha256: 'sha1',
                displayName: 'gear.scad',
                hasCachedMesh: true,
              },
            ],
            persistedPins: [],
          },
        },
      },
    });
    await new Promise<void>((r) => setImmediate(r));

    // Must NOT fire migrate_history_metadata in read-only view_scad_file; must show static non-spinning notice
    const migrateCalls = postedToParent.filter(
      (p) =>
        p.msg.method === 'tools/call' &&
        (p.msg.params as { arguments?: { action?: string } })?.arguments?.action ===
          'migrate_history_metadata'
    );
    assert.equal(migrateCalls.length, 0, 'read-only view_scad_file must NOT fire migrate_history_metadata');
    assert.equal(
      (histBanner?.classList as { contains: (c: string) => boolean }).contains('hidden'),
      false,
      'static migration notice banner should be visible'
    );
    assert.equal(
      (histBannerSpinner.classList as { contains: (c: string) => boolean }).contains('hidden'),
      true,
      'spinner inside static read-only notice must be hidden'
    );
    assert.equal(
      (ids.get('btn-timeline-clear')?.classList as { contains: (c: string) => boolean }).contains('hidden'),
      true,
      'Clear button must stay hidden in read-only view_scad_file workspace view'
    );

    // 2. Clicking Render in read-only view_scad_file with workspace history must omit recordTrigger (no orphan inline fork!)
    const countBeforeRenderClick = postedToParent.length;
    (ids.get('btn-render')?.dispatchEvent as (e: { type: string }) => void)({ type: 'click' });
    await new Promise<void>((r) => setImmediate(r));
    const renderCall = postedToParent
      .slice(countBeforeRenderClick)
      .find((p) => p.msg.method === 'tools/call');
    assert.ok(renderCall, 'clicking Render must call render_scad');
    const renderArgs = (renderCall.msg.params as { arguments?: Record<string, unknown> })?.arguments;
    assert.equal(
      renderArgs?.recordTrigger,
      undefined,
      'Render in read-only view_scad_file must omit recordTrigger to avoid forking an orphan inline modelKey'
    );

    // 3. Opening a different file clears the migration banner cleanly
    dispatchWinEvent('message', {
      source: parentWindow,
      origin: hostOrigin,
      data: {
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-input',
        params: {
          arguments: {
            file: {
              name: 'other.scad',
              resourceUri: 'antigravity-file://ws/other.scad',
            },
          },
        },
      },
    });
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(
      (histBanner?.classList as { contains: (c: string) => boolean }).contains('hidden'),
      true,
      'opening a new file must clear any previous migration banner'
    );

    // 4. Authorized tool-result with needsParameterMigration fires migrate_history_metadata once,
    //    and clear_iterations returning isError: true MUST NOT wipe the timeline UI!
    const authModelKey = 'b'.repeat(64);
    const countBeforeAuthTool = postedToParent.length;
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
            displayName: 'auth.scad',
            projectId: 'proj_auth_1',
            modelKey: authModelKey,
            sourceCode: 'w = 10;\ncube(w);\n',
            dataText: 'OFF\n4 4 0\n0 0 0\n10 0 0\n0 10 0\n0 0 10\n3 0 1 2\n3 0 1 3\n3 1 2 3\n3 2 0 3\n',
            timeline: {
              modelKey: authModelKey,
              hasGitHead: false,
              isInline: false,
              needsParameterMigration: true,
              legacyMigrationCount: 1,
              iterations: [
                {
                  id: 'iter_0001_11111111',
                  index: 1,
                  label: 'v1',
                  timestamp: 1700000010000,
                  trigger: 'llm',
                  status: 'ok',
                  mode: '3d',
                  depsSha256: 'sha_auth_1',
                  displayName: 'auth.scad',
                  hasCachedMesh: true,
                },
              ],
            },
          },
        },
      },
    });
    await new Promise<void>((r) => setImmediate(r));

    const authMigrateCall = postedToParent
      .slice(countBeforeAuthTool)
      .find(
        (p) =>
          p.msg.method === 'tools/call' &&
          (p.msg.params as { arguments?: { action?: string } })?.arguments?.action ===
            'migrate_history_metadata'
      );
    assert.ok(authMigrateCall, 'authorized tool-result must fire migrate_history_metadata');
    // Reply with isError: true — banner must hide cleanly and console must record error
    dispatchWinEvent('message', {
      source: parentWindow,
      origin: hostOrigin,
      data: {
        jsonrpc: '2.0',
        id: authMigrateCall.msg.id,
        result: {
          isError: true,
          content: [{ type: 'text', text: 'Simulated migration error' }],
        },
      },
    });
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(
      (histBanner?.classList as { contains: (c: string) => boolean }).contains('hidden'),
      true,
      'migration banner must hide after migrate_history_metadata completes with isError'
    );

    // Workspace models (isInline: false) MUST keep #btn-timeline-clear hidden even when authorized
    assert.equal(
      (ids.get('btn-timeline-clear')?.classList as { contains: (c: string) => boolean }).contains('hidden'),
      true,
      'Clear button must remain hidden on workspace histories (isInline: false)'
    );

    // 5. Model switch proj_A -> proj_B with needsParameterMigration MUST send proj_B (NOT stale proj_A!)
    const modelBKey = 'c'.repeat(64);
    const countBeforeSwitchB = postedToParent.length;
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
            displayName: 'modelB.scad',
            projectId: 'proj_auth_B',
            modelKey: modelBKey,
            sourceCode: 'r = 8;\nsphere(r);\n',
            dataText: 'OFF\n4 4 0\n0 0 0\n10 0 0\n0 10 0\n0 0 10\n3 0 1 2\n3 0 1 3\n3 1 2 3\n3 2 0 3\n',
            timeline: {
              modelKey: modelBKey,
              hasGitHead: false,
              isInline: false,
              needsParameterMigration: true,
              legacyMigrationCount: 1,
              iterations: [
                {
                  id: 'iter_0001_22222222',
                  index: 1,
                  label: 'v1',
                  timestamp: 1700000020000,
                  trigger: 'llm',
                  status: 'ok',
                  mode: '3d',
                  depsSha256: 'sha_b_1',
                  displayName: 'modelB.scad',
                  hasCachedMesh: true,
                },
                {
                  id: 'iter_0002_33333333',
                  index: 2,
                  label: 'v2',
                  timestamp: 1700000030000,
                  trigger: 'llm',
                  status: 'ok',
                  mode: '3d',
                  depsSha256: 'sha_b_2',
                  displayName: 'modelB.scad',
                  hasCachedMesh: true,
                },
              ],
            },
          },
        },
      },
    });
    await new Promise<void>((r) => setImmediate(r));
    const migCallB = postedToParent
      .slice(countBeforeSwitchB)
      .find(
        (p) =>
          p.msg.method === 'tools/call' &&
          (p.msg.params as { arguments?: { action?: string } })?.arguments?.action ===
            'migrate_history_metadata'
      );
    assert.ok(migCallB, 'switching to modelB with needsParameterMigration must fire migrate_history_metadata');
    const migArgsB = (migCallB.msg.params as { arguments?: Record<string, unknown> })?.arguments;
    assert.equal(migArgsB?.projectId, 'proj_auth_B', 'migrate_history_metadata must use NEW model projectId');
    assert.equal(migArgsB?.displayName, 'modelB.scad', 'migrate_history_metadata must use NEW model displayName');
    dispatchWinEvent('message', {
      source: parentWindow,
      origin: hostOrigin,
      data: {
        jsonrpc: '2.0',
        id: migCallB.msg.id,
        result: {
          isError: false,
          structuredContent: {
            ok: true,
            modelKey: modelBKey,
            hasGitHead: false,
            isInline: false,
            canMutateHistory: true,
            migratedCount: 2,
            missingCount: 0,
            iterations: [
              {
                id: 'iter_0001_22222222',
                index: 1,
                label: 'v1',
                timestamp: 1700000020000,
                trigger: 'llm',
                status: 'ok',
                mode: '3d',
                depsSha256: 'sha_b_1',
                displayName: 'modelB.scad',
                hasCachedMesh: true,
                parameterState: { r: 6 },
              },
              {
                id: 'iter_0002_33333333',
                index: 2,
                label: 'v2',
                timestamp: 1700000030000,
                trigger: 'llm',
                status: 'ok',
                mode: '3d',
                depsSha256: 'sha_b_2',
                displayName: 'modelB.scad',
                hasCachedMesh: true,
                parameterState: { r: 8 },
              },
            ],
          },
        },
      },
    });
    await new Promise<void>((r) => setImmediate(r));

    // 6. Restore banner unlock (R3-BLOCKER #1): select v1, click Restore, reply restore_iteration + follow-up render_scad,
    //    and verify #history-checkout-banner hides AND #btn-timeline-restore re-enables!
    const ticksEl = ids.get('timeline-ticks') as { children?: Array<Record<string, unknown>> } | undefined;
    const v1Tick = ticksEl?.children?.find(
      (c) => (c.dataset as { iterationId?: string } | undefined)?.iterationId === 'iter_0001_22222222'
    );
    assert.ok(v1Tick, 'timeline must render tick for v1');
    const countBeforeSelectV1 = postedToParent.length;
    (v1Tick.dispatchEvent as (e: { type: string }) => void)({ type: 'click' });
    await new Promise<void>((r) => setImmediate(r));
    const getIterV1Call = postedToParent
      .slice(countBeforeSelectV1)
      .find(
        (p) =>
          p.msg.method === 'tools/call' &&
          (p.msg.params as { arguments?: { action?: string } })?.arguments?.action === 'get_iteration'
      );
    if (getIterV1Call) {
      dispatchWinEvent('message', {
        source: parentWindow,
        origin: hostOrigin,
        data: {
          jsonrpc: '2.0',
          id: getIterV1Call.msg.id,
          result: {
            isError: false,
            structuredContent: {
              ok: true,
              mode: '3d',
              format: 'off',
              displayName: 'modelB.scad',
              modelKey: modelBKey,
              iterationId: 'iter_0001_22222222',
              sourceCode: 'r = 6;\nsphere(r);\n',
              dataText: 'OFF\n4 4 0\n0 0 0\n10 0 0\n0 10 0\n0 0 10\n3 0 1 2\n3 0 1 3\n3 1 2 3\n3 2 0 3\n',
            },
          },
        },
      });
      await new Promise<void>((r) => setImmediate(r));
    }

    const countBeforeRestore = postedToParent.length;
    (ids.get('btn-timeline-restore')?.dispatchEvent as (e: { type: string }) => void)({ type: 'click' });
    await new Promise<void>((r) => setImmediate(r));
    const restoreCall = postedToParent
      .slice(countBeforeRestore)
      .find(
        (p) =>
          p.msg.method === 'tools/call' &&
          (p.msg.params as { arguments?: { action?: string } })?.arguments?.action ===
            'restore_iteration'
      );
    assert.ok(restoreCall, 'clicking Restore on v1 must call restore_iteration');
    assert.equal(ids.get('btn-timeline-restore')?.disabled, true, 'restore button must lock during checkout');

    const countBeforeFollowup = postedToParent.length;
    dispatchWinEvent('message', {
      source: parentWindow,
      origin: hostOrigin,
      data: {
        jsonrpc: '2.0',
        id: restoreCall.msg.id,
        result: {
          isError: false,
          structuredContent: {
            ok: true,
            restored: true,
            sourceCode: 'r = 6;\nsphere(r);\n',
            restoredFileCount: 1,
            message: 'Checked out modelB.scad to v1.',
          },
        },
      },
    });
    await new Promise<void>((r) => setImmediate(r));

    const followupRenderCall = postedToParent
      .slice(countBeforeFollowup)
      .find((p) => p.msg.method === 'tools/call');
    assert.ok(followupRenderCall, 'successful restore_iteration must trigger follow-up render_scad');
    dispatchWinEvent('message', {
      source: parentWindow,
      origin: hostOrigin,
      data: {
        jsonrpc: '2.0',
        id: followupRenderCall.msg.id,
        result: {
          isError: false,
          structuredContent: {
            ok: true,
            mode: '3d',
            format: 'off',
            displayName: 'modelB.scad',
            modelKey: modelBKey,
            projectId: 'proj_auth_B',
            sourceCode: 'r = 6;\nsphere(r);\n',
            dataText: 'OFF\n4 4 0\n0 0 0\n10 0 0\n0 10 0\n0 0 10\n3 0 1 2\n3 0 1 3\n3 1 2 3\n3 2 0 3\n',
          },
        },
      },
    });
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(
      ids.get('btn-timeline-restore')?.disabled,
      false,
      'restore button MUST unlock after follow-up render completes'
    );
    assert.equal(
      (ids.get('history-checkout-banner')?.classList as { contains: (c: string) => boolean }).contains('hidden'),
      true,
      'checkout progress banner MUST hide after follow-up render completes'
    );

    // 7. Inline mutable model (isInline: true) shows Clear button, and isError: true preserves timeline!
    const inlineModelKey = 'd'.repeat(64);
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
            displayName: 'snippet.scad',
            modelKey: inlineModelKey,
            sourceCode: 'cube(5);\n',
            dataText: 'OFF\n4 4 0\n0 0 0\n10 0 0\n0 10 0\n0 0 10\n3 0 1 2\n3 0 1 3\n3 1 2 3\n3 2 0 3\n',
            timeline: {
              modelKey: inlineModelKey,
              hasGitHead: false,
              isInline: true,
              iterations: [
                {
                  id: 'iter_0001_inline11',
                  index: 1,
                  label: 'v1',
                  timestamp: 1700000040000,
                  trigger: 'llm',
                  status: 'ok',
                  mode: '3d',
                  depsSha256: 'sha_inline_1',
                  displayName: 'snippet.scad',
                  hasCachedMesh: true,
                },
              ],
            },
          },
        },
      },
    });
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(
      (ids.get('btn-timeline-clear')?.classList as { contains: (c: string) => boolean }).contains('hidden'),
      false,
      'Clear button must be visible for inline mutable timelines (isInline: true)'
    );

    const countBeforeClear = postedToParent.length;
    (ids.get('btn-timeline-clear')?.dispatchEvent as (e: { type: string }) => void)({ type: 'click' });
    await new Promise<void>((r) => setImmediate(r));
    const clearCall = postedToParent
      .slice(countBeforeClear)
      .find(
        (p) =>
          p.msg.method === 'tools/call' &&
          (p.msg.params as { arguments?: { action?: string } })?.arguments?.action ===
            'clear_iterations'
      );
    assert.ok(clearCall, 'clicking Clear on inline timeline must call clear_iterations');
    dispatchWinEvent('message', {
      source: parentWindow,
      origin: hostOrigin,
      data: {
        jsonrpc: '2.0',
        id: clearCall.msg.id,
        result: {
          isError: true,
          content: [{ type: 'text', text: 'Simulated clear rejection' }],
        },
      },
    });
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(
      ids.get('history-count-badge')?.textContent,
      '1',
      'failed clear_iterations (isError: true) must NOT wipe timeline iterations in viewer UI'
    );

    // 8. Local-render console note preserves existing warning diagnostics & #console-badge count
    dispatchWinEvent('message', {
      source: parentWindow,
      origin: hostOrigin,
      data: {
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-input',
        params: {
          arguments: {
            file: { name: 'warn.scad', resourceUri: 'antigravity-file://ws/warn.scad' },
          },
        },
      },
    });
    await new Promise<void>((r) => setImmediate(r));
    const warnRead = [...postedToParent].reverse().find((p) => p.msg.method === 'resources/read');
    assert.ok(warnRead);
    dispatchWinEvent('message', {
      source: parentWindow,
      origin: hostOrigin,
      data: {
        jsonrpc: '2.0',
        id: warnRead.msg.id,
        result: { contents: [{ text: 'cube(4);\n' }] },
      },
    });
    await new Promise<void>((r) => setImmediate(r));
    const warnList = [...postedToParent]
      .reverse()
      .find(
        (p) =>
          p.msg.method === 'tools/call' &&
          (p.msg.params as { arguments?: { action?: string } })?.arguments?.action === 'list_iterations'
      );
    assert.ok(warnList);
    dispatchWinEvent('message', {
      source: parentWindow,
      origin: hostOrigin,
      data: {
        jsonrpc: '2.0',
        id: warnList.msg.id,
        result: {
          isError: false,
          structuredContent: {
            ok: true,
            modelKey: 'e'.repeat(64),
            hasGitHead: false,
            isInline: false,
            canMutateHistory: false,
            iterations: [
              {
                id: 'iter_0001_warn1111',
                index: 1,
                label: 'v1',
                timestamp: 1700000050000,
                trigger: 'llm',
                status: 'ok',
                mode: '3d',
                depsSha256: 'sha_warn_1',
                displayName: 'warn.scad',
                hasCachedMesh: true,
              },
            ],
            persistedPins: [],
          },
        },
      },
    });
    await new Promise<void>((r) => setImmediate(r));
    const countBeforeWarnRender = postedToParent.length;
    (ids.get('btn-render')?.dispatchEvent as (e: { type: string }) => void)({ type: 'click' });
    await new Promise<void>((r) => setImmediate(r));
    const warnRenderCall = postedToParent
      .slice(countBeforeWarnRender)
      .find((p) => p.msg.method === 'tools/call');
    assert.ok(warnRenderCall);
    dispatchWinEvent('message', {
      source: parentWindow,
      origin: hostOrigin,
      data: {
        jsonrpc: '2.0',
        id: warnRenderCall.msg.id,
        result: {
          isError: false,
          structuredContent: {
            ok: true,
            mode: '3d',
            format: 'off',
            displayName: 'warn.scad',
            sourceCode: 'cube(4);\n',
            logs: [{ severity: 'warning', message: 'WARNING: deprecated module' }],
            dataText: 'OFF\n4 4 0\n0 0 0\n10 0 0\n0 10 0\n0 0 10\n3 0 1 2\n3 0 1 3\n3 1 2 3\n3 2 0 3\n',
          },
        },
      },
    });
    await new Promise<void>((r) => setImmediate(r));
    const consoleChildren = (ids.get('console-body') as { children?: Array<{ textContent?: string }> } | undefined)?.children ?? [];
    assert.ok(
      consoleChildren.some((c) => String(c.textContent).includes('deprecated module')),
      'appendConsoleLog must preserve existing compiler warnings'
    );
    assert.ok(
      consoleChildren.some((c) => String(c.textContent).includes('Rendered locally without modifying workspace history')),
      'local-render info note must be appended to console'
    );
    assert.equal(
      ids.get('console-badge')?.textContent,
      '1',
      'console badge warning count must be preserved when appending info notice'
    );

    // 9. Render-before-hydrate reconciliation + fileOpenHydrateToken race:
    //    Open fileA, resolve its render BEFORE list_iterations returns, then verify HUD reconciles
    //    to fileA (v2) when list_iterations resolves; also open fileB before a stale fileA list_iterations
    //    arrives and verify stale response is ignored.
    const countBeforeRace = postedToParent.length;
    dispatchWinEvent('message', {
      source: parentWindow,
      origin: hostOrigin,
      data: {
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-input',
        params: {
          arguments: {
            file: { name: 'raceA.scad', resourceUri: 'antigravity-file://ws/raceA.scad' },
          },
        },
      },
    });
    await new Promise<void>((r) => setImmediate(r));
    const raceReadA = postedToParent.slice(countBeforeRace).find((p) => p.msg.method === 'resources/read');
    assert.ok(raceReadA);
    const countAfterReadA = postedToParent.length;
    dispatchWinEvent('message', {
      source: parentWindow,
      origin: hostOrigin,
      data: {
        jsonrpc: '2.0',
        id: raceReadA.msg.id,
        result: { contents: [{ text: 'cube(7);\n' }] },
      },
    });
    await new Promise<void>((r) => setImmediate(r));
    const afterReadACalls = postedToParent.slice(countAfterReadA).filter((p) => p.msg.method === 'tools/call');
    const raceRenderA = afterReadACalls.find(
      (p) => (p.msg.params as { arguments?: { action?: string } })?.arguments?.action !== 'list_iterations'
    );
    const raceListA = afterReadACalls.find(
      (p) => (p.msg.params as { arguments?: { action?: string } })?.arguments?.action === 'list_iterations'
    );
    assert.ok(raceRenderA && raceListA, 'file open must dispatch both render and list_iterations');

    // Deliver render result FIRST (before list_iterations resolves!)
    dispatchWinEvent('message', {
      source: parentWindow,
      origin: hostOrigin,
      data: {
        jsonrpc: '2.0',
        id: raceRenderA.msg.id,
        result: {
          isError: false,
          structuredContent: {
            ok: true,
            mode: '3d',
            format: 'off',
            displayName: 'raceA.scad',
            sourceCode: 'cube(7);\n',
            dataText: 'OFF\n4 4 0\n0 0 0\n10 0 0\n0 10 0\n0 0 10\n3 0 1 2\n3 0 1 3\n3 1 2 3\n3 2 0 3\n',
          },
        },
      },
    });
    await new Promise<void>((r) => setImmediate(r));

    // Now deliver list_iterations for raceA -> HUD must reconcile to "raceA.scad (v2)"
    dispatchWinEvent('message', {
      source: parentWindow,
      origin: hostOrigin,
      data: {
        jsonrpc: '2.0',
        id: raceListA.msg.id,
        result: {
          isError: false,
          structuredContent: {
            ok: true,
            modelKey: '1'.repeat(64),
            hasGitHead: false,
            isInline: false,
            canMutateHistory: false,
            iterations: [
              {
                id: 'iter_0001_aaaa0001',
                index: 1,
                label: 'v1',
                timestamp: 1700000060000,
                trigger: 'llm',
                status: 'ok',
                mode: '3d',
                depsSha256: 'sha_race_1',
                displayName: 'raceA.scad',
                hasCachedMesh: true,
              },
              {
                id: 'iter_0002_bbbb0002',
                index: 2,
                label: 'v2',
                timestamp: 1700000070000,
                trigger: 'llm',
                status: 'ok',
                mode: '3d',
                depsSha256: 'sha_race_2',
                displayName: 'raceA.scad',
                hasCachedMesh: true,
              },
            ],
            persistedPins: [],
          },
        },
      },
    });
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(
      ids.get('hud-file')?.textContent,
      'raceA.scad (v2)',
      'render-before-hydrate reconciliation must stamp latest version label onto HUD'
    );

    // Same-URI reload race: trigger two opens of raceA, deliver stale first list_iterations AFTER second open
    const countBeforeReload = postedToParent.length;
    dispatchWinEvent('message', {
      source: parentWindow,
      origin: hostOrigin,
      data: {
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-input',
        params: {
          arguments: {
            file: { name: 'raceA.scad', resourceUri: 'antigravity-file://ws/raceA.scad' },
          },
        },
      },
    });
    await new Promise<void>((r) => setImmediate(r));
    const reloadRead1 = postedToParent.slice(countBeforeReload).find((p) => p.msg.method === 'resources/read');
    assert.ok(reloadRead1);
    const countBeforeList1 = postedToParent.length;
    dispatchWinEvent('message', {
      source: parentWindow,
      origin: hostOrigin,
      data: {
        jsonrpc: '2.0',
        id: reloadRead1.msg.id,
        result: { contents: [{ text: 'cube(7);\n' }] },
      },
    });
    await new Promise<void>((r) => setImmediate(r));
    const staleList1 = postedToParent
      .slice(countBeforeList1)
      .find(
        (p) =>
          p.msg.method === 'tools/call' &&
          (p.msg.params as { arguments?: { action?: string } })?.arguments?.action === 'list_iterations'
      );
    assert.ok(staleList1);

    // Trigger second open of same URI before staleList1 responds
    const countBeforeReload2 = postedToParent.length;
    dispatchWinEvent('message', {
      source: parentWindow,
      origin: hostOrigin,
      data: {
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-input',
        params: {
          arguments: {
            file: { name: 'raceA.scad', resourceUri: 'antigravity-file://ws/raceA.scad' },
          },
        },
      },
    });
    await new Promise<void>((r) => setImmediate(r));
    const reloadRead2 = postedToParent.slice(countBeforeReload2).find((p) => p.msg.method === 'resources/read');
    assert.ok(reloadRead2);
    dispatchWinEvent('message', {
      source: parentWindow,
      origin: hostOrigin,
      data: {
        jsonrpc: '2.0',
        id: reloadRead2.msg.id,
        result: { contents: [{ text: 'cube(9);\n' }] },
      },
    });
    await new Promise<void>((r) => setImmediate(r));

    // Deliver staleList1 with 3 fake versions — MUST be dropped by fileOpenHydrateToken!
    dispatchWinEvent('message', {
      source: parentWindow,
      origin: hostOrigin,
      data: {
        jsonrpc: '2.0',
        id: staleList1.msg.id,
        result: {
          isError: false,
          structuredContent: {
            ok: true,
            modelKey: '2'.repeat(64),
            hasGitHead: false,
            isInline: false,
            canMutateHistory: false,
            iterations: [
              { id: 'iter_0001_cccccccc', index: 1, label: 'v1', timestamp: 1700000080000, trigger: 'llm', status: 'ok', mode: '3d', depsSha256: 's1', displayName: 'raceA.scad', hasCachedMesh: true },
              { id: 'iter_0002_dddddddd', index: 2, label: 'v2', timestamp: 1700000081000, trigger: 'llm', status: 'ok', mode: '3d', depsSha256: 's2', displayName: 'raceA.scad', hasCachedMesh: true },
              { id: 'iter_0003_eeeeeeee', index: 3, label: 'v3', timestamp: 1700000082000, trigger: 'llm', status: 'ok', mode: '3d', depsSha256: 's3', displayName: 'raceA.scad', hasCachedMesh: true },
            ],
            persistedPins: [],
          },
        },
      },
    });
    await new Promise<void>((r) => setImmediate(r));
    assert.notEqual(
      ids.get('history-count-badge')?.textContent,
      '3',
      'stale list_iterations response must be dropped by fileOpenHydrateToken'
    );
  } finally {
    dispatchWinEvent('pagehide', {});
  }
});


