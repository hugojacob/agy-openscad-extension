import {
  computeDiffStats,
  formatDiffHudStats,
  type DiffStats,
} from '../shared/geometryDiff.ts';
import { parseOffMesh, type ParsedMesh } from '../shared/offParser.ts';
import type {
  CameraPreset,
  CustomizerParameter,
  DiffDisplayMode,
  ExportFormat,
  ExtensionToWebviewMessage,
  LogEntry,
  RenderRequestPayload,
  RenderSettings,
  WebviewToExtensionMessage,
  WorkerRequestMessage,
  WorkerResponseMessage,
} from '../shared/protocol.ts';
import { Renderer3D, type MeasurementState } from './renderer3d.ts';
import { Viewer2D } from './viewer2d.ts';

declare function acquireVsCodeApi(): {
  postMessage(message: WebviewToExtensionMessage): void;
  getState(): unknown;
  setState(state: unknown): void;
};

const vscode = acquireVsCodeApi();

const appEl = document.getElementById('app')!;
const workerUrl = appEl.dataset.workerUrl ?? '';
const openscadJsUrl = appEl.dataset.openscadJsUrl ?? '';
const openscadWasmUrl = appEl.dataset.openscadWasmUrl ?? '';

// DOM elements
const canvas3d = document.getElementById('canvas3d') as HTMLCanvasElement;
const viewer2dEl = document.getElementById('viewer2d') as HTMLDivElement;
const btnRender = document.getElementById('btn-render') as HTMLButtonElement;
const btnCancel = document.getElementById('btn-cancel') as HTMLButtonElement;
const btnLive = document.getElementById('btn-live') as HTMLButtonElement;
const btnLock = document.getElementById('btn-lock') as HTMLButtonElement;
const btnFit = document.getElementById('btn-fit') as HTMLButtonElement;
const btnProj = document.getElementById('btn-proj') as HTMLButtonElement;
const btnGrid = document.getElementById('btn-grid') as HTMLButtonElement;
const btnAxes = document.getElementById('btn-axes') as HTMLButtonElement;
const btnWireframe = document.getElementById('btn-wireframe') as HTMLButtonElement;
const btnMeasure = document.getElementById('btn-measure') as HTMLButtonElement;
const btnMeasureClear = document.getElementById('btn-measure-clear') as HTMLButtonElement;
const btnDiff = document.getElementById('btn-diff') as HTMLButtonElement;
const hudDiff = document.getElementById('hud-diff') as HTMLDivElement;
const diffRefLabel = document.getElementById('diff-ref-label') as HTMLSpanElement;
const btnDiffClose = document.getElementById('btn-diff-close') as HTMLButtonElement;
const exportSelect = document.getElementById('export-select') as HTMLSelectElement;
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

interface ActiveDiffJob {
  currentPayload: RenderRequestPayload;
  headPayload: RenderRequestPayload;
  headRef: string;
  stage: 'current' | 'head';
  currentMesh?: ParsedMesh;
  currentLogs: LogEntry[];
  totalDurationMs: number;
}

// State
let currentRenderPayload: RenderRequestPayload | null = null;
let currentMode: '3d' | '2d' = '3d';
let isRendering = false;
let activeRequestId = 0;
let activeDiffJob: ActiveDiffJob | null = null;
let activeDiffStats: DiffStats | null = null;
let activeDiffRef = 'HEAD';
let activeDiffMode: DiffDisplayMode = 'overlay';
let renderOnType = false;
let showGrid = true;
let showAxes = true;
let showWireframe = false;
let measureMode = false;
let customizerOverrides: Record<string, number | boolean | string | number[]> = {};
let customizerSchemaKey = '';
let customizerDebounce: ReturnType<typeof setTimeout> | undefined;

// Worker state (deduplicated spawn + deadlock-proof recovery)
let worker: Worker | null = null;
let workerBlobUrl: string | null = null;
let workerReady = false;
let spawnPromise: Promise<void> | null = null;
let spawnGeneration = 0;
let pendingWorkerMessage: WorkerRequestMessage | null = null;

// Cached OpenSCAD WASM assets (loaded on main thread or via Extension Host fallback so Blob Workers never hit Service Worker 408s)
let cachedOpenScadJsText: string | null = null;
let cachedOpenScadWasmBytes: ArrayBuffer | null = null;
let wasmAssetsPromise: Promise<{ jsText: string; wasmBytes: ArrayBuffer }> | null = null;
let hostWasmResolver:
  | {
      resolve: (val: { jsText: string; wasmBytes: ArrayBuffer }) => void;
      reject: (err: Error) => void;
    }
  | null = null;

const renderer3d = new Renderer3D(canvas3d, handleMeasurementUpdate);
const viewer2d = new Viewer2D(viewer2dEl);

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

function loadWasmAssetsFromHost(): Promise<{ jsText: string; wasmBytes: ArrayBuffer }> {
  return new Promise((resolve, reject) => {
    hostWasmResolver = { resolve, reject };
    vscode.postMessage({ type: 'loadWasmAssets' });
  });
}

function loadWasmAssetsOnce(): Promise<{ jsText: string; wasmBytes: ArrayBuffer }> {
  if (cachedOpenScadJsText && cachedOpenScadWasmBytes) {
    return Promise.resolve({
      jsText: cachedOpenScadJsText,
      wasmBytes: cachedOpenScadWasmBytes,
    });
  }
  if (wasmAssetsPromise) {
    return wasmAssetsPromise;
  }

  wasmAssetsPromise = (async () => {
    try {
      // 1. Try direct main-thread fetch (controlled by VS Code Webview Service Worker)
      const [jsResp, wasmResp] = await Promise.all([
        fetch(openscadJsUrl),
        fetch(openscadWasmUrl),
      ]);
      if (jsResp.ok && wasmResp.ok) {
        const [jsText, wasmBytes] = await Promise.all([jsResp.text(), wasmResp.arrayBuffer()]);
        cachedOpenScadJsText = jsText;
        cachedOpenScadWasmBytes = wasmBytes;
        return { jsText, wasmBytes };
      }
    } catch {
      // Fall through to Extension Host fs fallback
    }

    // 2. Fallback: read dist/wasm/* directly via Extension Host vscode.workspace.fs (bypasses Service Worker 408 timeouts)
    const fromHost = await loadWasmAssetsFromHost();
    cachedOpenScadJsText = fromHost.jsText;
    cachedOpenScadWasmBytes = fromHost.wasmBytes;
    return fromHost;
  })().finally(() => {
    wasmAssetsPromise = null;
  });

  return wasmAssetsPromise;
}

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
  isRendering = visible;
  spinnerText.textContent = text;
  spinner.classList.toggle('hidden', !visible);
  btnCancel.classList.toggle('hidden', !visible);
  btnRender.disabled = visible;
}

function showEmptyState(title: string, message: string): void {
  emptyTitle.textContent = title;
  emptyMessage.textContent = message;
  emptyState.classList.remove('hidden');
}

function hideEmptyState(): void {
  emptyState.classList.add('hidden');
}

function terminateWorker(): void {
  spawnGeneration++;
  if (worker) {
    worker.terminate();
    worker = null;
  }
  workerReady = false;
  spawnPromise = null;
}

function spawnWorker(): Promise<void> {
  if (worker && workerReady) {
    return Promise.resolve();
  }
  if (spawnPromise) {
    return spawnPromise;
  }

  const gen = ++spawnGeneration;
  spawnPromise = (async () => {
    try {
      const [assets] = await Promise.all([
        loadWasmAssetsOnce(),
        (async () => {
          if (!workerBlobUrl) {
            const resp = await fetch(workerUrl);
            if (!resp.ok) {
              throw new Error(`Failed to fetch worker script (${resp.status})`);
            }
            const code = await resp.text();
            if (gen !== spawnGeneration) {
              return;
            }
            workerBlobUrl = URL.createObjectURL(
              new Blob([code], { type: 'application/javascript' })
            );
          }
        })(),
      ]);

      if (gen !== spawnGeneration || !workerBlobUrl) {
        return;
      }

      const nextWorker = new Worker(workerBlobUrl, { type: 'module' });
      worker = nextWorker;
      workerReady = false;

      nextWorker.addEventListener('message', (event: MessageEvent<WorkerResponseMessage>) => {
        if (worker !== nextWorker) {
          return;
        }
        handleWorkerResponse(event.data);
      });
      nextWorker.addEventListener('error', (err) => {
        if (worker !== nextWorker) {
          return;
        }
        terminateWorker();
        pendingWorkerMessage = null;
        setSpinner(false);
        showEmptyState('Worker Error', err.message || 'OpenSCAD WASM worker crashed.');
      });

      const wasmCopy = assets.wasmBytes.slice(0);
      const initMsg: WorkerRequestMessage = {
        type: 'init',
        openscadJsText: assets.jsText,
        openscadWasmBytes: wasmCopy,
      };
      nextWorker.postMessage(initMsg, [wasmCopy]);
    } catch (err) {
      if (gen !== spawnGeneration) {
        return;
      }
      terminateWorker();
      pendingWorkerMessage = null;
      setSpinner(false);
      showEmptyState(
        'OpenSCAD WASM Load Failed',
        err instanceof Error ? err.message : String(err)
      );
    }
  })();

  return spawnPromise;
}

function postToWorker(msg: WorkerRequestMessage): void {
  if (worker && workerReady) {
    worker.postMessage(msg);
  } else {
    pendingWorkerMessage = msg;
    void spawnWorker();
  }
}

function setDiffUiMode(mode: DiffDisplayMode): void {
  activeDiffMode = mode;
  document.querySelectorAll<HTMLButtonElement>('.diff-mode-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.diffMode === mode);
  });
  renderer3d.setDiffDisplayMode(mode);
  if (activeDiffStats) {
    hudStats.textContent = formatDiffHudStats(activeDiffStats, mode, activeDiffRef);
  }
}

function exitDiffMode(restoreNormal = true): void {
  activeDiffJob = null;
  activeDiffStats = null;
  hudDiff.classList.add('hidden');
  btnDiff.classList.remove('active');
  if (restoreNormal) {
    renderer3d.clearDiffMode();
    if (currentRenderPayload) {
      hudFile.textContent = currentRenderPayload.displayName;
    }
  }
}

function cancelActiveRender(statusMessage?: string): void {
  activeDiffJob = null;
  activeRequestId++;
  pendingWorkerMessage = null;
  terminateWorker();
  setSpinner(false);
  if (statusMessage) {
    hudStats.textContent = statusMessage;
  }
  void spawnWorker();
}

function startDiffRender(
  currentPayload: RenderRequestPayload,
  headPayload: RenderRequestPayload,
  headRef: string
): void {
  if (isRendering) {
    pendingWorkerMessage = null;
    terminateWorker();
  }

  currentRenderPayload = currentPayload;
  activeDiffRef = headRef;
  activeDiffJob = {
    currentPayload,
    headPayload,
    headRef,
    stage: 'current',
    currentLogs: [],
    totalDurationMs: 0,
  };
  activeRequestId = currentPayload.requestId;
  hudFile.textContent = `${currentPayload.displayName} (Diff vs ${headRef})`;
  setSpinner(true, `Diff 1/2: Rendering Working ${currentPayload.displayName}...`);

  postToWorker({
    type: 'render',
    requestId: currentPayload.requestId,
    entryFile: currentPayload.entryFile,
    files: currentPayload.files,
    backend: currentPayload.settings.backend,
    overrides: currentPayload.overrides,
    extraArgs: currentPayload.settings.extraArgs,
  });
}

function startRender(
  payload: RenderRequestPayload,
  exportFormat?: 'off' | 'stl' | '3mf' | 'svg'
): void {
  if (isRendering) {
    // Cancel previous in-flight WASM job immediately by terminating and respawning worker
    pendingWorkerMessage = null;
    terminateWorker();
  }
  if (!exportFormat) {
    exitDiffMode(false);
  }

  const prevDocUri = currentRenderPayload?.documentUri;
  currentRenderPayload = payload;
  activeRequestId = payload.requestId;
  hudFile.textContent = payload.displayName;

  if (!exportFormat) {
    const nextSchemaKey = JSON.stringify({
      doc: payload.documentUri,
      params: payload.parameters,
    });
    const isNewDoc = prevDocUri !== payload.documentUri;
    const hadLocalOverrides = Object.keys(customizerOverrides).length > 0;
    const serverClearedOverrides =
      hadLocalOverrides && Object.keys(payload.overrides).length === 0 && !customizerDebounce;

    if (isNewDoc) {
      if (customizerDebounce) {
        clearTimeout(customizerDebounce);
        customizerDebounce = undefined;
      }
      customizerOverrides = { ...payload.overrides };
    } else if (customizerDebounce) {
      customizerOverrides = { ...payload.overrides, ...customizerOverrides };
    } else {
      customizerOverrides = { ...payload.overrides };
    }

    if (isNewDoc || serverClearedOverrides || customizerSchemaKey !== nextSchemaKey) {
      customizerSchemaKey = nextSchemaKey;
      renderCustomizerUI(payload.parameters, customizerOverrides);
    }
  }

  const label = exportFormat
    ? `Exporting ${exportFormat.toUpperCase()}...`
    : `Rendering ${payload.displayName} (${payload.settings.backend})...`;
  setSpinner(true, label);

  postToWorker({
    type: 'render',
    requestId: payload.requestId,
    entryFile: payload.entryFile,
    files: payload.files,
    backend: payload.settings.backend,
    overrides: customizerOverrides,
    extraArgs: payload.settings.extraArgs,
    exportFormat,
  });
}

function handleWorkerResponse(msg: WorkerResponseMessage): void {
  if (msg.type === 'initialized') {
    workerReady = true;
    spawnPromise = null;
    if (pendingWorkerMessage) {
      const next = pendingWorkerMessage;
      pendingWorkerMessage = null;
      worker?.postMessage(next);
    }
    return;
  }

  // Initialization failure (requestId === 0): reset worker so future renders can retry cleanly
  if (msg.type === 'renderError' && msg.requestId === 0) {
    activeDiffJob = null;
    terminateWorker();
    pendingWorkerMessage = null;
    setSpinner(false);
    renderConsoleLogs(msg.logs, msg.error);
    hudStats.textContent = 'WASM init error';
    showEmptyState('OpenSCAD WASM Error', msg.error);
    return;
  }

  if (msg.requestId !== activeRequestId) {
    return;
  }

  // Handle two-stage Visual Geometry Diff job
  if (activeDiffJob) {
    const job = activeDiffJob;
    if (msg.type === 'renderError') {
      activeDiffJob = null;
      setSpinner(false);
      renderConsoleLogs([...job.currentLogs, ...msg.logs], msg.error);
      hudStats.textContent = `Diff error (${Math.round(job.totalDurationMs + msg.durationMs)} ms)`;
      showEmptyState(
        job.stage === 'current' ? 'Working Tree Render Failed' : `Git ${job.headRef} Render Failed`,
        msg.error
      );
      return;
    }

    if (msg.type === 'renderResult') {
      job.totalDurationMs += msg.durationMs;
      if (msg.mode !== '3d' || msg.format !== 'off') {
        activeDiffJob = null;
        setSpinner(false);
        showEmptyState(
          '3D Diff Unavailable',
          'Visual geometry diff overlay requires 3D solid geometry (2D SVG models are not supported in 3D diff mode).'
        );
        return;
      }

      const offText = new TextDecoder('utf-8').decode(msg.data);
      if (job.stage === 'current') {
        try {
          job.currentMesh = parseOffMesh(offText);
          job.currentLogs = msg.logs;
        } catch (err) {
          activeDiffJob = null;
          setSpinner(false);
          showEmptyState('Mesh Parse Error', err instanceof Error ? err.message : String(err));
          return;
        }
        job.stage = 'head';
        activeRequestId = job.headPayload.requestId;
        setSpinner(true, `Diff 2/2: Rendering Git ${job.headRef}...`);
        postToWorker({
          type: 'render',
          requestId: job.headPayload.requestId,
          entryFile: job.headPayload.entryFile,
          files: job.headPayload.files,
          backend: job.headPayload.settings.backend,
          overrides: job.headPayload.overrides,
          extraArgs: job.headPayload.settings.extraArgs,
        });
        return;
      }

      // Stage 2 ('head') complete — render diff overlay!
      activeDiffJob = null;
      setSpinner(false);
      hideEmptyState();
      renderConsoleLogs([...job.currentLogs, ...msg.logs]);
      try {
        const headMesh = parseOffMesh(offText);
        const currentMesh = job.currentMesh!;
        currentMode = '3d';
        viewer2dEl.classList.add('hidden');
        canvas3d.classList.remove('hidden');
        activeDiffStats = computeDiffStats(currentMesh, headMesh);
        activeDiffRef = job.headRef;
        activeDiffMode = 'overlay';
        diffRefLabel.textContent = job.headRef;
        renderer3d.resize();
        renderer3d.setDiffMeshes(currentMesh, headMesh, false, 'overlay');
        hudDiff.classList.remove('hidden');
        btnDiff.classList.add('active');
        setDiffUiMode('overlay');
      } catch (err) {
        showEmptyState('Mesh Parse Error', err instanceof Error ? err.message : String(err));
      }
      return;
    }
  }

  setSpinner(false);

  if (msg.type === 'renderError') {
    renderConsoleLogs(msg.logs, msg.error);
    if (msg.isExport) {
      hudStats.textContent = `Export failed (${Math.round(msg.durationMs)} ms)`;
      consoleDrawer.classList.remove('hidden');
      btnConsole.classList.add('active');
      renderer3d.resize();
    } else {
      hudStats.textContent = `Error (${Math.round(msg.durationMs)} ms)`;
      showEmptyState('Render Failed', msg.error);
      if (currentRenderPayload) {
        vscode.postMessage({
          type: 'renderComplete',
          requestId: msg.requestId,
          documentUri: currentRenderPayload.documentUri,
          logs: msg.logs,
          durationMs: msg.durationMs,
          mode: 'error',
          errorMessage: msg.error,
        });
      }
    }
    return;
  }

  if (msg.type === 'renderResult') {
    if (msg.isExport) {
      const baseName = (currentRenderPayload?.displayName ?? 'model').replace(/\.scad$/i, '');
      vscode.postMessage({
        type: 'saveExport',
        format: msg.format,
        suggestedName: `${baseName}.${msg.format}`,
        dataBase64: arrayBufferToBase64(msg.data),
      });
      return;
    }

    hideEmptyState();
    renderConsoleLogs(msg.logs);

    let reportMode: '3d' | '2d' | 'error' = msg.mode;
    let parseErrorMsg: string | undefined;

    if (msg.mode === '2d' && msg.format === 'svg') {
      currentMode = '2d';
      canvas3d.classList.add('hidden');
      viewer2dEl.classList.remove('hidden');
      const svgText = new TextDecoder('utf-8').decode(msg.data);
      try {
        viewer2d.setSvg(svgText, currentRenderPayload?.preserveCamera ?? false);
        hudStats.textContent = `2D SVG · ${Math.round(msg.durationMs)} ms`;
      } catch (err) {
        parseErrorMsg = err instanceof Error ? err.message : String(err);
        reportMode = 'error';
        hudStats.textContent = `SVG Error (${Math.round(msg.durationMs)} ms)`;
        showEmptyState('SVG Parse Error', parseErrorMsg);
      }
    } else {
      currentMode = '3d';
      viewer2dEl.classList.add('hidden');
      canvas3d.classList.remove('hidden');
      const offText = new TextDecoder('utf-8').decode(msg.data);
      try {
        const mesh = parseOffMesh(offText);
        renderer3d.setMesh(mesh, currentRenderPayload?.preserveCamera ?? false);
        const [sx, sy, sz] = mesh.bounds.size;
        hudStats.textContent =
          `${sx.toFixed(1)} × ${sy.toFixed(1)} × ${sz.toFixed(1)} mm · ` +
          `${mesh.triangleCount.toLocaleString()} tris · ${Math.round(msg.durationMs)} ms`;
      } catch (err) {
        parseErrorMsg = err instanceof Error ? err.message : String(err);
        reportMode = 'error';
        hudStats.textContent = `Mesh Error (${Math.round(msg.durationMs)} ms)`;
        showEmptyState('Mesh Parse Error', parseErrorMsg);
      }
    }

    if (currentRenderPayload) {
      vscode.postMessage({
        type: 'renderComplete',
        requestId: msg.requestId,
        documentUri: currentRenderPayload.documentUri,
        logs: msg.logs,
        durationMs: msg.durationMs,
        mode: reportMode,
        errorMessage: parseErrorMsg,
      });
    }
  }
}

function renderConsoleLogs(logs: LogEntry[], extraError?: string): void {
  consoleBody.innerHTML = '';
  const all: LogEntry[] = [...logs];
  if (extraError && !all.some((l) => l.message === extraError)) {
    all.push({ severity: 'error', message: extraError });
  }

  let issueCount = 0;
  for (const entry of all) {
    if (entry.severity === 'error' || entry.severity === 'warning') {
      issueCount++;
    }
    const row = document.createElement('div');
    row.className = `log-row log-${entry.severity}`;

    const textSpan = document.createElement('span');
    textSpan.textContent = entry.message;
    row.appendChild(textSpan);

    if (entry.line !== undefined && currentRenderPayload) {
      const link = document.createElement('button');
      link.className = 'log-link';
      link.textContent = `${entry.file ? `${entry.file}:` : 'line '}${entry.line}`;
      const docUri = currentRenderPayload.documentUri;
      const targetFile = entry.file;
      const targetLine = entry.line;
      link.addEventListener('click', () => {
        vscode.postMessage({
          type: 'revealLine',
          documentUri: docUri,
          file: targetFile,
          line: targetLine,
        });
      });
      row.appendChild(link);
    }

    consoleBody.appendChild(row);
  }

  if (issueCount > 0) {
    consoleBadge.textContent = String(issueCount);
    consoleBadge.classList.remove('hidden');
  } else {
    consoleBadge.classList.add('hidden');
  }

  if (all.some((l) => l.severity === 'error')) {
    consoleDrawer.classList.remove('hidden');
    btnConsole.classList.add('active');
    renderer3d.resize();
  }
}

function renderCustomizerUI(
  parameters: CustomizerParameter[],
  overrides: Record<string, number | boolean | string | number[]>
): void {
  customizerBody.innerHTML = '';

  if (parameters.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'muted';
    empty.textContent =
      'No top-level Customizer parameters found. Declare variables at the top of your .scad file (e.g. width = 40; // [10:1:100]).';
    customizerBody.appendChild(empty);
    return;
  }

  const bySection = new Map<string, CustomizerParameter[]>();
  for (const p of parameters) {
    const list = bySection.get(p.section) ?? [];
    list.push(p);
    bySection.set(p.section, list);
  }

  const scheduleOverrideRender = (): void => {
    const targetDocUri = currentRenderPayload?.documentUri;
    if (customizerDebounce) {
      clearTimeout(customizerDebounce);
    }
    customizerDebounce = setTimeout(() => {
      customizerDebounce = undefined;
      vscode.postMessage({
        type: 'requestRender',
        documentUri: targetDocUri,
        overrides: { ...customizerOverrides },
      });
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
      const currentVal = Object.prototype.hasOwnProperty.call(overrides, param.name)
        ? overrides[param.name]
        : param.value;

      const field = document.createElement('div');
      field.className = 'param-field';

      const labelRow = document.createElement('div');
      labelRow.className = 'param-label-row';
      const label = document.createElement('label');
      label.textContent = param.name;
      if (param.description) {
        label.title = param.description;
      }
      labelRow.appendChild(label);
      field.appendChild(labelRow);

      if (param.type === 'boolean') {
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.checked = Boolean(currentVal);
        input.addEventListener('change', () => {
          customizerOverrides[param.name] = input.checked;
          scheduleOverrideRender();
        });
        labelRow.appendChild(input);
      } else if (param.type === 'enum' && param.options) {
        const select = document.createElement('select');
        select.className = 'param-input';
        for (const opt of param.options) {
          const optionEl = document.createElement('option');
          optionEl.value = String(opt.value);
          optionEl.textContent = opt.label;
          if (String(currentVal) === String(opt.value)) {
            optionEl.selected = true;
          }
          select.appendChild(optionEl);
        }
        select.addEventListener('change', () => {
          const matched = param.options?.find((o) => String(o.value) === select.value);
          customizerOverrides[param.name] = matched ? matched.value : select.value;
          scheduleOverrideRender();
        });
        field.appendChild(select);
      } else if (param.type === 'number') {
        const numVal = Number(currentVal);
        const valDisplay = document.createElement('span');
        valDisplay.className = 'param-value';
        valDisplay.textContent = String(numVal);
        labelRow.appendChild(valDisplay);

        if (param.min !== undefined && param.max !== undefined && param.max > param.min) {
          const step =
            param.step !== undefined && param.step > 0
              ? param.step
              : (param.max - param.min) / 100;
          const slider = document.createElement('input');
          slider.type = 'range';
          slider.className = 'param-slider';
          slider.min = String(param.min);
          slider.max = String(param.max);
          slider.step = String(step);
          slider.value = String(numVal);
          slider.addEventListener('input', () => {
            const v = Number(slider.value);
            valDisplay.textContent = String(v);
            customizerOverrides[param.name] = v;
            scheduleOverrideRender();
          });
          field.appendChild(slider);
        } else {
          const numInput = document.createElement('input');
          numInput.type = 'number';
          numInput.className = 'param-input';
          if (param.step !== undefined && param.step > 0) numInput.step = String(param.step);
          numInput.value = String(numVal);
          numInput.addEventListener('change', () => {
            const v = Number(numInput.value);
            if (!Number.isNaN(v)) {
              valDisplay.textContent = String(v);
              customizerOverrides[param.name] = v;
              scheduleOverrideRender();
            }
          });
          field.appendChild(numInput);
        }
      } else if (param.type === 'vector' && Array.isArray(currentVal)) {
        const vecRow = document.createElement('div');
        vecRow.className = 'param-vector-row';
        const vec = [...currentVal];
        vec.forEach((v, idx) => {
          const input = document.createElement('input');
          input.type = 'number';
          input.className = 'param-input';
          input.value = String(v);
          if (param.step !== undefined && param.step > 0) input.step = String(param.step);
          input.addEventListener('change', () => {
            const parsed = Number(input.value);
            if (!Number.isNaN(parsed)) {
              vec[idx] = parsed;
              customizerOverrides[param.name] = [...vec];
              scheduleOverrideRender();
            }
          });
          vecRow.appendChild(input);
        });
        field.appendChild(vecRow);
      } else {
        const strInput = document.createElement('input');
        strInput.type = 'text';
        strInput.className = 'param-input';
        strInput.value = String(currentVal);
        strInput.addEventListener('change', () => {
          customizerOverrides[param.name] = strInput.value;
          scheduleOverrideRender();
        });
        field.appendChild(strInput);
      }

      secEl.appendChild(field);
    }

    customizerBody.appendChild(secEl);
  }
}

function applySettings(settings: RenderSettings): void {
  renderOnType = settings.renderOnType;
  btnLive.classList.toggle('active', renderOnType);

  showGrid = settings.showGrid;
  btnGrid.classList.toggle('active', showGrid);
  renderer3d.setShowGrid(showGrid);

  showAxes = settings.showAxes;
  btnAxes.classList.toggle('active', showAxes);
  renderer3d.setShowAxes(showAxes);

  renderer3d.setProjection(settings.defaultProjection);
  btnProj.textContent = settings.defaultProjection === 'orthographic' ? 'Ortho' : 'Persp';
  btnProj.classList.toggle('active', settings.defaultProjection === 'orthographic');
}

async function triggerExport(format: ExportFormat): Promise<void> {
  if (!currentRenderPayload) {
    return;
  }
  if (format === 'png') {
    const baseName = currentRenderPayload.displayName.replace(/\.scad$/i, '');
    try {
      const dataBase64 =
        currentMode === '2d'
          ? await viewer2d.capturePngBase64()
          : renderer3d.capturePngBase64();
      vscode.postMessage({
        type: 'saveExport',
        format: 'png',
        suggestedName: `${baseName}.png`,
        dataBase64,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      renderConsoleLogs([], `PNG export failed: ${msg}`);
    }
    return;
  }
  startRender(currentRenderPayload, format);
}

// Toolbar event bindings
btnRender.addEventListener('click', () => {
  vscode.postMessage({
    type: 'requestRender',
    documentUri: currentRenderPayload?.documentUri,
    overrides: { ...customizerOverrides },
  });
});

btnCancel.addEventListener('click', () => {
  cancelActiveRender('Render cancelled');
});

btnLive.addEventListener('click', () => {
  renderOnType = !renderOnType;
  btnLive.classList.toggle('active', renderOnType);
  vscode.postMessage({ type: 'toggleRenderOnType', enabled: renderOnType });
});

btnLock.addEventListener('click', () => {
  vscode.postMessage({ type: 'toggleLock' });
});

document.querySelectorAll<HTMLButtonElement>('.preset').forEach((btn) => {
  btn.addEventListener('click', () => {
    const preset = btn.dataset.preset as CameraPreset | undefined;
    if (preset && currentMode === '3d') {
      renderer3d.setCameraPreset(preset);
    }
  });
});

btnFit.addEventListener('click', () => {
  if (currentMode === '2d') {
    viewer2d.fitToView();
  } else {
    renderer3d.fitToModel();
  }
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

btnMeasureClear.addEventListener('click', () => {
  renderer3d.clearMeasurement();
});

btnDiff.addEventListener('click', () => {
  if (renderer3d.isDiffMode() || activeDiffJob) {
    exitDiffMode(true);
  } else {
    vscode.postMessage({ type: 'requestDiff' });
  }
});

btnDiffClose.addEventListener('click', () => {
  exitDiffMode(true);
});

document.querySelectorAll<HTMLButtonElement>('.diff-mode-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const mode = btn.dataset.diffMode as DiffDisplayMode | undefined;
    if (mode === 'overlay' || mode === 'current' || mode === 'head') {
      setDiffUiMode(mode);
    }
  });
});

exportSelect.addEventListener('change', () => {
  const fmt = exportSelect.value as ExportFormat | '';
  exportSelect.value = '';
  if (fmt) {
    void triggerExport(fmt);
  }
});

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
  if (currentRenderPayload) {
    renderCustomizerUI(currentRenderPayload.parameters, customizerOverrides);
  }
  vscode.postMessage({
    type: 'requestRender',
    documentUri: currentRenderPayload?.documentUri,
    overrides: {},
  });
});

btnCustomizerSave.addEventListener('click', () => {
  if (customizerDebounce) {
    clearTimeout(customizerDebounce);
    customizerDebounce = undefined;
  }
  if (!currentRenderPayload || Object.keys(customizerOverrides).length === 0) {
    return;
  }
  vscode.postMessage({
    type: 'saveCustomizerValues',
    documentUri: currentRenderPayload.documentUri,
    values: { ...customizerOverrides },
  });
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

// Messages from Extension Host
window.addEventListener('message', (event: MessageEvent<ExtensionToWebviewMessage>) => {
  const msg = event.data;
  switch (msg.type) {
    case 'render':
      startRender(msg.payload);
      break;
    case 'renderDiff':
      startDiffRender(msg.currentPayload, msg.headPayload, msg.headRef);
      break;
    case 'clearDiff':
      exitDiffMode(true);
      break;
    case 'settings':
      applySettings(msg.settings);
      break;
    case 'lockState':
      btnLock.classList.toggle('active', msg.locked);
      btnLock.innerHTML = msg.locked ? '&#128274; Locked' : '&#128275; Follow';
      break;
    case 'triggerExport':
      void triggerExport(msg.format);
      break;
    case 'cancelRender':
      cancelActiveRender();
      break;
    case 'customizerSaved':
      if (currentRenderPayload?.documentUri === msg.documentUri) {
        if (customizerDebounce) {
          clearTimeout(customizerDebounce);
          customizerDebounce = undefined;
        }
        customizerOverrides = {};
        customizerSchemaKey = '';
      }
      break;
    case 'wasmAssets':
      if (hostWasmResolver) {
        const resolver = hostWasmResolver;
        hostWasmResolver = null;
        if (msg.ok) {
          resolver.resolve({
            jsText: msg.jsText,
            wasmBytes: base64ToArrayBuffer(msg.wasmBase64),
          });
        } else {
          resolver.reject(new Error(msg.error));
        }
      }
      break;
  }
});

// Responsive resize & VS Code theme sync
const resizeObserver = new ResizeObserver(() => renderer3d.resize());
resizeObserver.observe(document.getElementById('viewport-container')!);

const themeObserver = new MutationObserver(() => renderer3d.refreshThemeColors());
themeObserver.observe(document.body, { attributes: true, attributeFilter: ['class', 'style'] });

window.addEventListener('unload', () => {
  terminateWorker();
  if (workerBlobUrl) {
    URL.revokeObjectURL(workerBlobUrl);
    workerBlobUrl = null;
  }
  resizeObserver.disconnect();
  themeObserver.disconnect();
  renderer3d.dispose();
});

// Boot worker and notify Extension Host that Webview is ready
void spawnWorker();
vscode.postMessage({ type: 'ready' });
