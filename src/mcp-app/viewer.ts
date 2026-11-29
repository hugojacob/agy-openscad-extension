import { parseOffMesh } from '../shared/offParser.ts';
import { applyCustomizerValuesToSource } from '../shared/openscadParser.ts';
import type { CameraPreset, CustomizerParameter, LogEntry } from '../shared/protocol.ts';
import { Renderer3D, type MeasurementState } from '../webview/renderer3d.ts';
import { Viewer2D } from '../webview/viewer2d.ts';

interface JsonRpcMessage {
  jsonrpc: '2.0';
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

interface RenderPayload {
  ok?: boolean;
  error?: string;
  mode?: '3d' | '2d';
  format?: 'off' | 'svg' | 'stl' | '3mf';
  displayName?: string;
  sourceCode?: string;
  parameters?: CustomizerParameter[];
  overrides?: Record<string, number | boolean | string | number[]>;
  logs?: LogEntry[];
  durationMs?: number;
  dataText?: string;
  dataBase64?: string;
  meshDeferred?: boolean;
}

// Lightweight MCP Apps (io.modelcontextprotocol/ui) postMessage JSON-RPC 2.0 client
let rpcId = 0;
const pendingRpc = new Map<
  number,
  { resolve: (val: Record<string, unknown>) => void; reject: (err: Error) => void }
>();

function rpcRequest(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const id = ++rpcId;
  return new Promise((resolve, reject) => {
    pendingRpc.set(id, { resolve, reject });
    window.parent.postMessage({ jsonrpc: '2.0', id, method, params }, '*');
  });
}

function rpcNotify(method: string, params: Record<string, unknown> = {}): void {
  window.parent.postMessage({ jsonrpc: '2.0', method, params }, '*');
}

// DOM Elements
const canvas3d = document.getElementById('canvas3d') as HTMLCanvasElement;
const viewer2dEl = document.getElementById('viewer2d') as HTMLDivElement;
const btnRender = document.getElementById('btn-render') as HTMLButtonElement;
const btnFit = document.getElementById('btn-fit') as HTMLButtonElement;
const btnProj = document.getElementById('btn-proj') as HTMLButtonElement;
const btnGrid = document.getElementById('btn-grid') as HTMLButtonElement;
const btnAxes = document.getElementById('btn-axes') as HTMLButtonElement;
const btnWireframe = document.getElementById('btn-wireframe') as HTMLButtonElement;
const btnMeasure = document.getElementById('btn-measure') as HTMLButtonElement;
const btnMeasureClear = document.getElementById('btn-measure-clear') as HTMLButtonElement;
const btnCustomizer = document.getElementById('btn-customizer') as HTMLButtonElement;
const btnConsole = document.getElementById('btn-console') as HTMLButtonElement;
const consoleBadge = document.getElementById('console-badge') as HTMLSpanElement;
const customizerDrawer = document.getElementById('customizer-drawer') as HTMLElement;
const customizerBody = document.getElementById('customizer-body') as HTMLDivElement;
const btnCustomizerReset = document.getElementById('btn-customizer-reset') as HTMLButtonElement;
const btnCustomizerSave = document.getElementById('btn-customizer-save') as HTMLButtonElement;
const consoleDrawer = document.getElementById('console-drawer') as HTMLElement;
const consoleBody = document.getElementById('console-body') as HTMLDivElement;
const btnConsoleClear = document.getElementById('btn-console-clear') as HTMLButtonElement;
const btnConsoleClose = document.getElementById('btn-console-close') as HTMLButtonElement;
const hudFile = document.getElementById('hud-file') as HTMLSpanElement;
const hudStats = document.getElementById('hud-stats') as HTMLSpanElement;
const hudMeasure = document.getElementById('hud-measure') as HTMLDivElement;
const measureText = document.getElementById('measure-text') as HTMLSpanElement;
const spinner = document.getElementById('spinner') as HTMLDivElement;
const spinnerText = document.getElementById('spinner-text') as HTMLSpanElement;
const emptyState = document.getElementById('empty-state') as HTMLDivElement;
const emptyTitle = document.getElementById('empty-title') as HTMLHeadingElement;
const emptyMessage = document.getElementById('empty-message') as HTMLParagraphElement;

let currentMode: '3d' | '2d' = '3d';
let currentSourceCode = '';
let currentDisplayName = 'model.scad';
let currentFileUri: string | null = null;
let canWriteFile = false;
let showGrid = true;
let showAxes = true;
let showWireframe = false;
let measureMode = false;
let customizerOverrides: Record<string, number | boolean | string | number[]> = {};
let customizerSchemaKey = '';
let customizerDebounce: ReturnType<typeof setTimeout> | undefined;

const renderer3d = new Renderer3D(canvas3d, handleMeasurementUpdate);
const viewer2d = new Viewer2D(viewer2dEl);

function handleMeasurementUpdate(state: MeasurementState): void {
  if (!measureMode) {
    hudMeasure.classList.add('hidden');
    return;
  }
  hudMeasure.classList.remove('hidden');
  if (!state.p1) {
    measureText.textContent = 'Click first point on mesh...';
  } else if (!state.p2 || state.distance === null) {
    const [x, y, z] = state.p1;
    measureText.textContent = `P1 (${x.toFixed(2)}, ${y.toFixed(2)}, ${z.toFixed(2)}) — click second point...`;
  } else {
    const dx = Math.abs(state.p2[0] - state.p1[0]);
    const dy = Math.abs(state.p2[1] - state.p1[1]);
    const dz = Math.abs(state.p2[2] - state.p1[2]);
    measureText.textContent =
      `Distance: ${state.distance.toFixed(2)} mm  ` +
      `(ΔX ${dx.toFixed(2)}, ΔY ${dy.toFixed(2)}, ΔZ ${dz.toFixed(2)})`;
  }
}

function setSpinner(visible: boolean, text = 'Rendering with OpenSCAD WASM...'): void {
  spinnerText.textContent = text;
  spinner.classList.toggle('hidden', !visible);
  btnRender.disabled = visible;
}

function showEmptyState(title: string, msg: string): void {
  emptyTitle.textContent = title;
  emptyMessage.textContent = msg;
  emptyState.classList.remove('hidden');
}

function hideEmptyState(): void {
  emptyState.classList.add('hidden');
}

function renderConsoleLogs(logs: LogEntry[], extraError?: string): void {
  consoleBody.innerHTML = '';
  const all = [...logs];
  if (extraError && !all.some((l) => l.message === extraError)) {
    all.push({ severity: 'error', message: extraError });
  }
  let issues = 0;
  for (const entry of all) {
    if (entry.severity === 'error' || entry.severity === 'warning') issues++;
    const row = document.createElement('div');
    row.className = `log-row log-${entry.severity}`;
    row.textContent = entry.message;
    consoleBody.appendChild(row);
  }
  consoleBadge.textContent = String(issues);
  consoleBadge.classList.toggle('hidden', issues === 0);
}

function renderCustomizerUI(parameters: CustomizerParameter[]): void {
  customizerBody.innerHTML = '';
  btnCustomizerSave.classList.toggle('hidden', !canWriteFile || !currentFileUri);

  if (parameters.length === 0) {
    const p = document.createElement('p');
    p.className = 'muted';
    p.textContent = 'No top-level Customizer parameters found in this .scad file.';
    customizerBody.appendChild(p);
    return;
  }

  const bySection = new Map<string, CustomizerParameter[]>();
  for (const param of parameters) {
    const arr = bySection.get(param.section) ?? [];
    arr.push(param);
    bySection.set(param.section, arr);
  }

  const scheduleRender = (): void => {
    if (customizerDebounce) clearTimeout(customizerDebounce);
    customizerDebounce = setTimeout(() => {
      customizerDebounce = undefined;
      void requestServerRender(true);
    }, 250);
  };

  for (const [section, list] of bySection.entries()) {
    const secEl = document.createElement('div');
    secEl.className = 'param-section';
    const title = document.createElement('div');
    title.className = 'param-section-title';
    title.textContent = section;
    secEl.appendChild(title);

    for (const param of list) {
      const val = Object.prototype.hasOwnProperty.call(customizerOverrides, param.name)
        ? customizerOverrides[param.name]
        : param.value;

      const field = document.createElement('div');
      field.className = 'param-field';
      const labelRow = document.createElement('div');
      labelRow.className = 'param-label-row';
      const label = document.createElement('label');
      label.textContent = param.name;
      labelRow.appendChild(label);
      field.appendChild(labelRow);

      if (param.type === 'boolean') {
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.checked = Boolean(val);
        input.addEventListener('change', () => {
          customizerOverrides[param.name] = input.checked;
          scheduleRender();
        });
        labelRow.appendChild(input);
      } else if (param.type === 'enum' && param.options) {
        const select = document.createElement('select');
        select.className = 'param-input';
        for (const opt of param.options) {
          const optEl = document.createElement('option');
          optEl.value = String(opt.value);
          optEl.textContent = opt.label;
          if (String(val) === String(opt.value)) optEl.selected = true;
          select.appendChild(optEl);
        }
        select.addEventListener('change', () => {
          const matched = param.options?.find((o) => String(o.value) === select.value);
          customizerOverrides[param.name] = matched ? matched.value : select.value;
          scheduleRender();
        });
        field.appendChild(select);
      } else if (param.type === 'number') {
        const numVal = Number(val);
        const valDisplay = document.createElement('span');
        valDisplay.className = 'param-value';
        valDisplay.textContent = String(numVal);
        labelRow.appendChild(valDisplay);

        if (param.min !== undefined && param.max !== undefined && param.max > param.min) {
          const slider = document.createElement('input');
          slider.type = 'range';
          slider.className = 'param-slider';
          slider.min = String(param.min);
          slider.max = String(param.max);
          slider.step = String(
            param.step && param.step > 0 ? param.step : (param.max - param.min) / 100
          );
          slider.value = String(numVal);
          slider.addEventListener('input', () => {
            const v = Number(slider.value);
            valDisplay.textContent = String(v);
            customizerOverrides[param.name] = v;
            scheduleRender();
          });
          field.appendChild(slider);
        } else {
          const input = document.createElement('input');
          input.type = 'number';
          input.className = 'param-input';
          input.value = String(numVal);
          input.addEventListener('change', () => {
            const v = Number(input.value);
            if (!Number.isNaN(v)) {
              valDisplay.textContent = String(v);
              customizerOverrides[param.name] = v;
              scheduleRender();
            }
          });
          field.appendChild(input);
        }
      } else {
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'param-input';
        input.value = String(val);
        input.addEventListener('change', () => {
          customizerOverrides[param.name] = input.value;
          scheduleRender();
        });
        field.appendChild(input);
      }

      secEl.appendChild(field);
    }

    customizerBody.appendChild(secEl);
  }
}

function applyRenderResult(payload: RenderPayload, preserveCamera: boolean): void {
  setSpinner(false);
  if (payload.displayName) {
    currentDisplayName = payload.displayName;
    hudFile.textContent = currentDisplayName;
  }
  if (typeof payload.sourceCode === 'string') {
    currentSourceCode = payload.sourceCode;
  }
  if (payload.parameters) {
    const key = JSON.stringify({ name: currentDisplayName, params: payload.parameters });
    if (key !== customizerSchemaKey) {
      customizerSchemaKey = key;
      renderCustomizerUI(payload.parameters);
    }
  }

  renderConsoleLogs(payload.logs ?? [], payload.error);

  if (!payload.ok) {
    hudStats.textContent = `Error (${Math.round(payload.durationMs ?? 0)} ms)`;
    showEmptyState('Render Failed', payload.error || 'OpenSCAD render failed.');
    return;
  }

  if (payload.meshDeferred && currentSourceCode) {
    void requestServerRender(preserveCamera);
    return;
  }

  hideEmptyState();
  if (payload.mode === '2d' && payload.dataText) {
    currentMode = '2d';
    canvas3d.classList.add('hidden');
    viewer2dEl.classList.remove('hidden');
    viewer2d.setSvg(payload.dataText, preserveCamera);
    hudStats.textContent = `2D SVG · ${Math.round(payload.durationMs ?? 0)} ms`;
  } else if (payload.dataText) {
    currentMode = '3d';
    viewer2dEl.classList.add('hidden');
    canvas3d.classList.remove('hidden');
    const mesh = parseOffMesh(payload.dataText);
    renderer3d.setMesh(mesh, preserveCamera);
    const [sx, sy, sz] = mesh.bounds.size;
    hudStats.textContent =
      `${sx.toFixed(1)} × ${sy.toFixed(1)} × ${sz.toFixed(1)} mm · ` +
      `${mesh.triangleCount.toLocaleString()} tris · ${Math.round(payload.durationMs ?? 0)} ms`;
  }
}

async function requestServerRender(preserveCamera: boolean): Promise<void> {
  if (!currentSourceCode) return;
  setSpinner(true, `Rendering ${currentDisplayName}...`);
  try {
    const res = await rpcRequest('tools/call', {
      name: 'render_scad',
      arguments: {
        code: currentSourceCode,
        displayName: currentDisplayName,
        overrides: customizerOverrides,
      },
    });
    const sc = res.structuredContent as RenderPayload | undefined;
    if (sc) {
      applyRenderResult(sc, preserveCamera);
    } else {
      setSpinner(false);
    }
  } catch (err) {
    setSpinner(false);
    showEmptyState('Render Error', err instanceof Error ? err.message : String(err));
  }
}

async function loadAntigravityFile(name: string, resourceUri: string): Promise<void> {
  currentFileUri = resourceUri;
  currentDisplayName = name;
  hudFile.textContent = name;
  setSpinner(true, `Loading ${name}...`);
  try {
    const res = await rpcRequest('resources/read', { uri: resourceUri });
    const contents = (res.contents as Array<{ text?: string; blob?: string }> | undefined) ?? [];
    const first = contents[0];
    if (first?.text !== undefined) {
      currentSourceCode = first.text;
    } else if (first?.blob) {
      const bin = atob(first.blob);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      currentSourceCode = new TextDecoder('utf-8').decode(bytes);
    } else {
      throw new Error('File content was empty.');
    }
    customizerOverrides = {};
    customizerSchemaKey = '';
    await requestServerRender(false);
  } catch (err) {
    setSpinner(false);
    showEmptyState('Failed to Open File', err instanceof Error ? err.message : String(err));
  }
}

// Toolbar bindings
btnRender.addEventListener('click', () => void requestServerRender(true));
document.querySelectorAll<HTMLButtonElement>('.preset').forEach((btn) => {
  btn.addEventListener('click', () => {
    const preset = btn.dataset.preset as CameraPreset | undefined;
    if (preset && currentMode === '3d') renderer3d.setCameraPreset(preset);
  });
});
btnFit.addEventListener('click', () => {
  if (currentMode === '2d') viewer2d.fitToView();
  else renderer3d.fitToModel();
});
btnProj.addEventListener('click', () => {
  const next = renderer3d.getProjection() === 'perspective' ? 'orthographic' : 'perspective';
  renderer3d.setProjection(next);
  btnProj.textContent = next === 'orthographic' ? 'Ortho' : 'Persp';
  btnProj.classList.toggle('active', next === 'orthographic');
});
btnGrid.addEventListener('click', () => {
  showGrid = !showGrid;
  btnGrid.classList.toggle('active', showGrid);
  renderer3d.setShowGrid(showGrid);
});
btnAxes.addEventListener('click', () => {
  showAxes = !showAxes;
  btnAxes.classList.toggle('active', showAxes);
  renderer3d.setShowAxes(showAxes);
});
btnWireframe.addEventListener('click', () => {
  showWireframe = !showWireframe;
  btnWireframe.classList.toggle('active', showWireframe);
  renderer3d.setShowWireframe(showWireframe);
});
btnMeasure.addEventListener('click', () => {
  measureMode = !measureMode;
  btnMeasure.classList.toggle('active', measureMode);
  renderer3d.setMeasureMode(measureMode);
  handleMeasurementUpdate({ p1: null, p2: null, distance: null });
});
btnMeasureClear.addEventListener('click', () => renderer3d.clearMeasurement());
btnCustomizer.addEventListener('click', () => {
  const hidden = customizerDrawer.classList.toggle('hidden');
  btnCustomizer.classList.toggle('active', !hidden);
  renderer3d.resize();
});
btnCustomizerReset.addEventListener('click', () => {
  if (customizerDebounce) {
    clearTimeout(customizerDebounce);
    customizerDebounce = undefined;
  }
  customizerOverrides = {};
  customizerSchemaKey = '';
  void requestServerRender(true);
});
btnCustomizerSave.addEventListener('click', async () => {
  if (!canWriteFile || !currentFileUri || Object.keys(customizerOverrides).length === 0) return;
  const updated = applyCustomizerValuesToSource(currentSourceCode, customizerOverrides);
  await rpcRequest('com.google.antigravity/resources/write', {
    uri: currentFileUri,
    text: updated,
  });
  currentSourceCode = updated;
  customizerOverrides = {};
  customizerSchemaKey = '';
  await requestServerRender(true);
});
btnConsole.addEventListener('click', () => {
  const hidden = consoleDrawer.classList.toggle('hidden');
  btnConsole.classList.toggle('active', !hidden);
  renderer3d.resize();
});
btnConsoleClear.addEventListener('click', () => {
  consoleBody.innerHTML = '';
  consoleBadge.classList.add('hidden');
});
btnConsoleClose.addEventListener('click', () => {
  consoleDrawer.classList.add('hidden');
  btnConsole.classList.remove('active');
  renderer3d.resize();
});

// Listen for MCP Apps host JSON-RPC messages
window.addEventListener('message', (event: MessageEvent<JsonRpcMessage>) => {
  const msg = event.data;
  if (!msg || msg.jsonrpc !== '2.0') return;

  if (msg.id !== undefined && pendingRpc.has(msg.id)) {
    const entry = pendingRpc.get(msg.id)!;
    pendingRpc.delete(msg.id);
    if (msg.error) entry.reject(new Error(msg.error.message));
    else entry.resolve(msg.result ?? {});
    return;
  }

  if (msg.method === 'ui/notifications/tool-input') {
    const args = (msg.params?.arguments ?? msg.params ?? {}) as Record<string, unknown>;
    const file = args.file as { name?: string; resourceUri?: string } | undefined;
    if (file?.resourceUri) {
      void loadAntigravityFile(file.name || 'model.scad', file.resourceUri);
    }
  } else if (msg.method === 'ui/notifications/tool-result') {
    const sc = (msg.params?.structuredContent ?? msg.params) as RenderPayload | undefined;
    if (sc && typeof sc.ok === 'boolean') {
      applyRenderResult(sc, false);
    }
  }
});

const resizeObserver = new ResizeObserver(() => renderer3d.resize());
resizeObserver.observe(document.getElementById('viewport-container')!);

// Perform MCP Apps UI handshake
void (async () => {
  try {
    const initResult = await rpcRequest('ui/initialize', {
      appInfo: { name: 'openscad-preview', version: '0.1.0' },
      appCapabilities: {},
      protocolVersion: '2026-01-26',
    });
    const hostCtx = (initResult.hostContext ?? {}) as Record<string, unknown>;
    const agyRes = hostCtx['com.google.antigravity/resources'] as { write?: boolean } | undefined;
    canWriteFile = Boolean(agyRes?.write);
    rpcNotify('ui/notifications/initialized', {});
    renderer3d.refreshThemeColors();
  } catch {
    // Allow standalone browser preview without MCP host
  }
})();
