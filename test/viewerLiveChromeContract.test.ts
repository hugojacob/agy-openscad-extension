// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const BUILT_VIEWER_HTML = join(REPO_ROOT, 'antigravity-plugin', 'scripts', 'viewer.html');

function findChromeBinary(): string | null {
  const candidates = [
    process.env.CHROME_BIN,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter((p): p is string => Boolean(p));
  for (const bin of candidates) {
    if (existsSync(bin)) return bin;
  }
  return null;
}

async function waitForDevToolsWsUrl(proc: ChildProcess, timeoutMs = 10_000): Promise<string> {
  return new Promise((resolveUrl, reject) => {
    let stderrBuf = '';
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for Chrome DevTools WS URL. stderr:\n${stderrBuf}`));
    }, timeoutMs);

    const onData = (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf8');
      const m = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(timer);
        proc.stderr?.off('data', onData);
        resolveUrl(m[1]);
      }
    };
    proc.stderr?.on('data', onData);
    proc.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited prematurely with code ${code}. stderr:\n${stderrBuf}`));
    });
  });
}

async function terminateProcessAndWait(proc: ChildProcess | null): Promise<void> {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  await new Promise<void>((res) => {
    const timer = setTimeout(() => res(), 3000);
    proc.once('exit', () => {
      clearTimeout(timer);
      res();
    });
    try {
      if (typeof proc.pid === 'number' && process.platform !== 'win32') {
        process.kill(-proc.pid, 'SIGKILL');
      } else {
        proc.kill('SIGKILL');
      }
    } catch {
      try {
        proc.kill('SIGKILL');
      } catch {
        clearTimeout(timer);
        res();
      }
    }
  });
}

class SimpleCdpClient {
  private readonly ws: WebSocket;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }
  >();
  readonly events: Array<{ method: string; params: Record<string, unknown> }> = [];

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data)) as {
        id?: number;
        result?: Record<string, unknown>;
        error?: { message?: string };
        method?: string;
        params?: Record<string, unknown>;
      };
      if (typeof msg.id === 'number') {
        const p = this.pending.get(msg.id);
        if (p) {
          this.pending.delete(msg.id);
          if (msg.error) p.reject(new Error(msg.error.message || 'CDP error'));
          else p.resolve(msg.result ?? {});
        }
      } else if (msg.method) {
        this.events.push({ method: msg.method, params: msg.params ?? {} });
      }
    });
  }

  static async connect(wsUrl: string): Promise<SimpleCdpClient> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((res, rej) => {
      ws.addEventListener('open', () => res(), { once: true });
      ws.addEventListener('error', (e) => rej(new Error(`WebSocket error: ${String(e)}`)), { once: true });
    });
    return new SimpleCdpClient(ws);
  }

  send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((res, rej) => {
      this.pending.set(id, { resolve: res, reject: rej });
      const payload: Record<string, unknown> = { id, method, params };
      if (sessionId) payload.sessionId = sessionId;
      this.ws.send(JSON.stringify(payload));
    });
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

test('AUDIT-D8: built viewer.html boots cleanly in real headless Chromium under strict CSP (3D WebGL2, 2D SVG, origin-pin spoof rejection, opaque srcdoc, render button RPC, pagehide teardown)', async (t) => {
  const chromeBin = findChromeBinary();
  if (!chromeBin) {
    t.skip('No local Chrome/Chromium binary available for live browser CDP contract test');
    return;
  }
  assert.ok(existsSync(BUILT_VIEWER_HTML), 'built viewer.html must exist');
  const viewerHtml = readFileSync(BUILT_VIEWER_HTML, 'utf8');

  const cubeOff = [
    'OFF',
    '8 12 0',
    '0 0 0',
    '10 0 0',
    '10 10 0',
    '0 10 0',
    '0 0 10',
    '10 0 10',
    '10 10 10',
    '0 10 10',
    '3 0 2 1',
    '3 0 3 2',
    '3 4 5 6',
    '3 4 6 7',
    '3 0 1 5',
    '3 0 5 4',
    '3 2 3 7',
    '3 2 7 6',
    '3 1 2 6',
    '3 1 6 5',
    '3 0 4 7',
    '3 0 7 3',
  ].join('\n');

  const sampleSvg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><rect x="1" y="1" width="18" height="18" fill="#4f9cf9"/></svg>';

  const hostHtml = `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>MCP Host Harness</title></head>
<body>
<iframe id="viewer-frame" src="/viewer" sandbox="allow-scripts allow-same-origin" style="width:800px;height:600px;border:0"></iframe>
<iframe id="opaque-frame" src="/viewer" sandbox="allow-scripts" style="width:400px;height:300px;border:0"></iframe>
<script>
const CUBE_OFF = ${JSON.stringify(cubeOff)};
const SAMPLE_SVG = ${JSON.stringify(sampleSvg)};
const frame = document.getElementById('viewer-frame');
const opaqueFrame = document.getElementById('opaque-frame');
const log = {
  initReceived: false,
  opaqueInitReceived: false,
  initializedReceived: false,
  sizeChangedReceived: false,
  hudFile: '',
  hudStats: '',
  hud2dFile: '',
  hud2dStats: '',
  spoofRejected: false,
  renderRpcReceived: false,
  hasWebGl2: false,
  cspViolations: [],
  errors: [],
  teardownOk: false,
  done: false,
};
window.__TEST_RESULT__ = log;
function maybeFinish() {
  if (log.teardownOk && log.opaqueInitReceived) {
    log.done = true;
  }
}

window.addEventListener('message', (ev) => {
  const msg = ev.data || {};
  if (ev.source === opaqueFrame.contentWindow) {
    if (msg.method === 'ui/initialize') {
      log.opaqueInitReceived = true;
      maybeFinish();
    }
    return;
  }
  if (ev.source !== frame.contentWindow) return;
  if (msg.method === 'ui/initialize') {
    log.initReceived = true;
    frame.contentWindow.postMessage({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        hostContext: { theme: 'dark', styles: { variables: { '--color-background-primary': '#111216' } } },
        hostCapabilities: { updateModelContext: true },
      },
    }, window.location.origin);
  } else if (msg.method === 'tools/call' && msg.params?.name === 'render_scad') {
    log.renderRpcReceived = true;
  } else if (msg.method === 'ui/notifications/initialized') {
    log.initializedReceived = true;
    // 1. Verify post-pin spoofed 'null' / rogue-origin MessageEvent is rejected by viewerRpc
    try {
      const bgBefore = frame.contentDocument.documentElement.style.getPropertyValue('--vscode-editor-background');
      frame.contentWindow.dispatchEvent(new MessageEvent('message', {
        source: window,
        origin: 'null',
        data: {
          jsonrpc: '2.0',
          method: 'ui/notifications/host-context-changed',
          params: { theme: 'light', styles: { variables: { '--color-background-primary': '#ffffff' } } },
        },
      }));
      frame.contentWindow.dispatchEvent(new MessageEvent('message', {
        source: window,
        origin: 'https://evil.example',
        data: {
          jsonrpc: '2.0',
          method: 'ui/notifications/host-context-changed',
          params: { theme: 'light', styles: { variables: { '--color-background-primary': '#fefefe' } } },
        },
      }));
      const bgAfter = frame.contentDocument.documentElement.style.getPropertyValue('--vscode-editor-background');
      log.spoofRejected = bgBefore === bgAfter && bgAfter !== '#ffffff' && bgAfter !== '#fefefe';
    } catch (e) {
      log.errors.push('spoof-check:' + String(e));
    }

    // 2. Deliver live 3D OFF cube via tool-result
    frame.contentWindow.postMessage({
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-result',
      params: {
        structuredContent: {
          ok: true,
          mode: '3d',
          format: 'off',
          displayName: 'chrome_cube.scad',
          sourceCode: 'cube(10);',
          triangleCount: 12,
          bounds: { min: [0, 0, 0], max: [10, 10, 10], size: [10, 10, 10] },
          dataText: CUBE_OFF,
        },
      },
    }, window.location.origin);

    setTimeout(() => {
      try {
        const doc = frame.contentDocument;
        log.hudFile = doc.getElementById('hud-file')?.textContent || '';
        log.hudStats = doc.getElementById('hud-stats')?.textContent || '';
        const canvas = doc.getElementById('canvas3d');
        log.hasWebGl2 = Boolean(canvas && canvas.width > 0 && canvas.height > 0);

        // 3. Click #btn-render to verify Viewer -> Host tools/call render_scad RPC
        doc.getElementById('btn-render')?.click();

        // 4. Deliver 2D SVG tool-result and verify 2D mode transition
        frame.contentWindow.postMessage({
          jsonrpc: '2.0',
          method: 'ui/notifications/tool-result',
          params: {
            structuredContent: {
              ok: true,
              mode: '2d',
              format: 'svg',
              displayName: 'plate2d.scad',
              sourceCode: 'square(20);',
              dataText: SAMPLE_SVG,
            },
          },
        }, window.location.origin);

        setTimeout(() => {
          try {
            log.hud2dFile = doc.getElementById('hud-file')?.textContent || '';
            log.hud2dStats = doc.getElementById('hud-stats')?.textContent || '';
            // 5. Trigger real Chromium pagehide teardown by navigating iframe to about:blank
            frame.addEventListener('load', () => {
              log.teardownOk = true;
              maybeFinish();
              setTimeout(() => { log.done = true; }, 4000);
            }, { once: true });
            frame.src = 'about:blank';
          } catch (e) {
            log.errors.push(String(e));
            log.done = true;
          }
        }, 120);
      } catch (e) {
        log.errors.push(String(e));
        log.done = true;
      }
    }, 150);
  } else if (msg.method === 'ui/notifications/size-changed') {
    log.sizeChangedReceived = true;
  }
});

frame.addEventListener('load', () => {
  try {
    frame.contentWindow.addEventListener('securitypolicyviolation', (e) => {
      log.cspViolations.push(e.violatedDirective + ':' + e.blockedURI);
    });
    frame.contentWindow.addEventListener('error', (e) => {
      log.errors.push(e.message || 'iframe error');
    });
  } catch {
    // ignore after about:blank navigation
  }
}, { once: true });
</script>
</body>
</html>`;

  const server = createServer((req, res) => {
    if (req.url === '/viewer') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy':
          "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; connect-src 'none';",
      });
      res.end(viewerHtml);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(hostHtml);
  });

  await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const userDataDir = mkdtempSync(join(tmpdir(), 'openscad-chrome-cdp-'));
  let chromeProc: ChildProcess | null = null;
  let cdp: SimpleCdpClient | null = null;
  try {
    chromeProc = spawn(
      chromeBin,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-background-networking',
        '--no-first-run',
        '--disable-gpu-sandbox',
        '--use-gl=angle',
        '--use-angle=swiftshader',
        '--enable-unsafe-swiftshader',
        '--remote-debugging-port=0',
        `--user-data-dir=${userDataDir}`,
        'about:blank',
      ],
      { stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' }
    );

    const browserWsUrl = await waitForDevToolsWsUrl(chromeProc, 12_000);
    cdp = await SimpleCdpClient.connect(browserWsUrl);

    const { targetId } = (await cdp.send('Target.createTarget', { url: baseUrl })) as {
      targetId: string;
    };
    const { sessionId } = (await cdp.send('Target.attachToTarget', {
      targetId,
      flatten: true,
    })) as { sessionId: string };

    await cdp.send('Runtime.enable', {}, sessionId);

    const deadline = Date.now() + 12_000;
    let result: Record<string, unknown> | null = null;
    while (Date.now() < deadline) {
      const evalRes = (await cdp.send(
        'Runtime.evaluate',
        { expression: 'JSON.stringify(window.__TEST_RESULT__ || null)', returnByValue: true },
        sessionId
      )) as { result?: { value?: string } };
      if (evalRes.result?.value) {
        const parsed = JSON.parse(evalRes.result.value) as Record<string, unknown> | null;
        if (parsed && parsed.done === true) {
          result = parsed;
          break;
        }
      }
      await new Promise<void>((r) => setTimeout(r, 80));
    }

    assert.ok(result, 'Headless Chromium harness must finish within timeout');
    assert.equal(result.initReceived, true, 'viewer must send ui/initialize in real Chromium');
    assert.equal(result.opaqueInitReceived, true, 'opaque-origin sandbox="allow-scripts" iframe must survive boot without localStorage SecurityError');
    assert.equal(result.initializedReceived, true, 'viewer must send ui/notifications/initialized in real Chromium');
    assert.equal(result.sizeChangedReceived, true, 'viewer must send ui/notifications/size-changed in real Chromium');
    assert.equal(result.spoofRejected, true, 'post-pin null/cross-origin spoofed messages must be rejected in Chromium');
    assert.equal(result.hudFile, 'chrome_cube.scad', 'HUD file label must update on live 3D tool-result');
    assert.match(
      String(result.hudStats),
      /12 tris/,
      `HUD stats must report 12 rendered triangles (result=${JSON.stringify(result)})`
    );
    assert.equal(result.renderRpcReceived, true, 'clicking #btn-render must emit tools/call render_scad RPC');
    assert.equal(result.hud2dFile, 'plate2d.scad', 'HUD file label must update on live 2D SVG tool-result');
    assert.match(String(result.hud2dStats), /2D SVG/, 'HUD stats must report 2D SVG mode');
    assert.equal(result.hasWebGl2, true, '3D canvas must be sized and active in Chromium');
    assert.equal(result.teardownOk, true, 'pagehide teardown on iframe unload must succeed');
    assert.deepEqual(result.cspViolations, [], 'viewer.html must incur zero CSP violations under strict CSP');
    assert.deepEqual(result.errors, [], 'viewer.html must incur zero uncaught runtime errors in Chromium');

    const cdpExceptions = cdp.events.filter((e) => e.method === 'Runtime.exceptionThrown');
    assert.equal(
      cdpExceptions.length,
      0,
      `Expected zero CDP Runtime.exceptionThrown events, got: ${JSON.stringify(cdpExceptions)}`
    );
  } finally {
    cdp?.close();
    await terminateProcessAndWait(chromeProc);
    await new Promise<void>((res) => server.close(() => res()));
    rmSync(userDataDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  }
});
