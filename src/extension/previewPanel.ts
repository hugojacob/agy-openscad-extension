import * as vscode from 'vscode';
import {
  applyCustomizerValuesToSource,
  parseCustomizerParameters,
} from '../shared/openscadParser.ts';
import type {
  ExportFormat,
  ExtensionToWebviewMessage,
  LogEntry,
  RenderBackend,
  RenderSettings,
  WebviewToExtensionMessage,
} from '../shared/protocol.ts';
import { resolveWorkspaceDependencies } from './dependencyResolver.ts';
import { readFileAtGitRef } from './gitDiffProvider.ts';

function getNonce(): string {
  const bytes = new Uint8Array(24);
  globalThis.crypto.getRandomValues(bytes);
  let hex = '';
  for (const b of bytes) {
    hex += b.toString(16).padStart(2, '0');
  }
  return hex;
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function getFileName(uri: vscode.Uri): string {
  const idx = uri.path.lastIndexOf('/');
  return idx >= 0 ? uri.path.slice(idx + 1) : uri.path;
}

export function readRenderSettings(): RenderSettings {
  const cfg = vscode.workspace.getConfiguration('openscad');
  return {
    backend: (cfg.get<RenderBackend>('backend', 'manifold') || 'manifold') as RenderBackend,
    renderOnType: cfg.get<boolean>('renderOnType', false),
    renderDebounceMs: cfg.get<number>('renderDebounceMs', 500),
    showGrid: cfg.get<boolean>('showGrid', true),
    showAxes: cfg.get<boolean>('showAxes', true),
    defaultProjection: cfg.get<'perspective' | 'orthographic'>('defaultProjection', 'perspective'),
    extraArgs: cfg.get<string[]>('extraArgs', []),
  };
}

export class OpenScadPreviewPanel {
  public static currentPanel: OpenScadPreviewPanel | undefined;

  private readonly panel: vscode.WebviewPanel;
  private readonly extensionUri: vscode.Uri;
  private readonly diagnostics: vscode.DiagnosticCollection;
  private readonly outputChannel: vscode.OutputChannel;
  private readonly disposables: vscode.Disposable[] = [];

  private currentDocument: vscode.TextDocument;
  private locked = false;
  private webviewReady = false;
  private pendingDiffOnReady = false;
  private isDisposed = false;
  private suppressNextDocChange = false;
  private requestCounter = 0;
  private trackedDependencyUris = new Set<string>();
  private uriByVirtualPath = new Map<string, vscode.Uri>();
  private customizerOverridesByDoc = new Map<
    string,
    Record<string, number | boolean | string | number[]>
  >();

  public static createOrShow(
    extensionUri: vscode.Uri,
    document: vscode.TextDocument,
    viewColumn: vscode.ViewColumn,
    diagnostics: vscode.DiagnosticCollection,
    outputChannel: vscode.OutputChannel
  ): OpenScadPreviewPanel {
    if (OpenScadPreviewPanel.currentPanel) {
      OpenScadPreviewPanel.currentPanel.panel.reveal(viewColumn, true);
      OpenScadPreviewPanel.currentPanel.setDocument(document, true);
      return OpenScadPreviewPanel.currentPanel;
    }

    const panel = vscode.window.createWebviewPanel(
      'openscadPreview',
      `Preview: ${getFileName(document.uri)}`,
      { viewColumn, preserveFocus: true },
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'dist')],
      }
    );

    OpenScadPreviewPanel.currentPanel = new OpenScadPreviewPanel(
      panel,
      extensionUri,
      document,
      diagnostics,
      outputChannel
    );
    return OpenScadPreviewPanel.currentPanel;
  }

  private constructor(
    panel: vscode.WebviewPanel,
    extensionUri: vscode.Uri,
    document: vscode.TextDocument,
    diagnostics: vscode.DiagnosticCollection,
    outputChannel: vscode.OutputChannel
  ) {
    this.panel = panel;
    this.extensionUri = extensionUri;
    this.currentDocument = document;
    this.diagnostics = diagnostics;
    this.outputChannel = outputChannel;

    this.panel.webview.html = this.buildHtml(this.panel.webview);

    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);
    this.panel.webview.onDidReceiveMessage(
      (msg: WebviewToExtensionMessage) => {
        void this.handleWebviewMessage(msg).catch((err) => {
          this.outputChannel.appendLine(
            `ERROR handling webview message: ${err instanceof Error ? err.message : String(err)}`
          );
        });
      },
      null,
      this.disposables
    );
  }

  public isLocked(): boolean {
    return this.locked;
  }

  public consumeSuppressedDocChange(): boolean {
    if (this.suppressNextDocChange) {
      this.suppressNextDocChange = false;
      return true;
    }
    return false;
  }

  public toggleLock(): void {
    this.locked = !this.locked;
    this.updateTitle();
    this.postMessage({ type: 'lockState', locked: this.locked });
  }

  public getCurrentDocumentUri(): string {
    return this.currentDocument.uri.toString();
  }

  public tracksUri(uri: vscode.Uri): boolean {
    const key = uri.toString();
    return key === this.currentDocument.uri.toString() || this.trackedDependencyUris.has(key);
  }

  public setDocument(document: vscode.TextDocument, force = false): void {
    if (this.locked && !force) {
      return;
    }
    const isSameDoc = this.currentDocument.uri.toString() === document.uri.toString();
    this.currentDocument = document;
    this.updateTitle();
    void this.renderCurrentDocument(isSameDoc);
  }

  public pushSettings(): void {
    this.postMessage({ type: 'settings', settings: readRenderSettings() });
  }

  public triggerExport(format: ExportFormat): void {
    this.postMessage({ type: 'triggerExport', format });
  }

  public async renderCurrentDocument(preserveCamera = true): Promise<void> {
    if (!this.webviewReady || this.isDisposed) {
      return;
    }

    // Allocate requestId and snapshot expected document URI BEFORE any await to prevent races
    const requestId = ++this.requestCounter;
    const expectedDocUri = this.currentDocument.uri.toString();

    let docToRender = vscode.workspace.textDocuments.find(
      (d) => d.uri.toString() === expectedDocUri
    );
    if (!docToRender) {
      try {
        docToRender = await vscode.workspace.openTextDocument(this.currentDocument.uri);
      } catch {
        docToRender = this.currentDocument;
      }
    }
    if (this.isDisposed || requestId !== this.requestCounter) {
      return;
    }
    this.currentDocument = docToRender;

    const bundle = await resolveWorkspaceDependencies(docToRender);
    if (
      this.isDisposed ||
      requestId !== this.requestCounter ||
      this.currentDocument.uri.toString() !== expectedDocUri
    ) {
      return;
    }

    this.trackedDependencyUris = bundle.dependencyUris;
    this.uriByVirtualPath = bundle.uriByVirtualPath;

    const parameters = parseCustomizerParameters(docToRender.getText());
    const overrides = this.customizerOverridesByDoc.get(expectedDocUri) ?? {};

    this.postMessage({
      type: 'render',
      payload: {
        requestId,
        entryFile: bundle.entryFile,
        displayName: getFileName(docToRender.uri),
        documentUri: expectedDocUri,
        files: bundle.files,
        parameters,
        overrides,
        settings: readRenderSettings(),
        preserveCamera,
      },
    });
  }

  public async renderDiffWithHead(ref = 'HEAD'): Promise<void> {
    if (this.isDisposed) {
      return;
    }
    if (!this.webviewReady) {
      this.pendingDiffOnReady = true;
      return;
    }

    const expectedDocUri = this.currentDocument.uri.toString();
    let docToRender = vscode.workspace.textDocuments.find(
      (d) => d.uri.toString() === expectedDocUri
    );
    if (!docToRender) {
      try {
        docToRender = await vscode.workspace.openTextDocument(this.currentDocument.uri);
      } catch {
        docToRender = this.currentDocument;
      }
    }
    if (this.isDisposed) {
      return;
    }
    this.currentDocument = docToRender;

    const headRes = await readFileAtGitRef(docToRender.uri, ref);
    if (this.isDisposed) {
      return;
    }
    if (!headRes.ok) {
      void vscode.window.showInformationMessage(`OpenSCAD Diff: ${headRes.reason}`);
      return;
    }

    const requestId = ++this.requestCounter;
    const headRequestId = ++this.requestCounter;
    const bundle = await resolveWorkspaceDependencies(docToRender);
    if (
      this.isDisposed ||
      headRequestId !== this.requestCounter ||
      this.currentDocument.uri.toString() !== expectedDocUri
    ) {
      return;
    }

    this.trackedDependencyUris = bundle.dependencyUris;
    this.uriByVirtualPath = bundle.uriByVirtualPath;

    const settings = readRenderSettings();
    const displayName = getFileName(docToRender.uri);
    const parameters = parseCustomizerParameters(docToRender.getText());
    const overrides = this.customizerOverridesByDoc.get(expectedDocUri) ?? {};

    const headFiles = bundle.files.map((f) =>
      f.path === bundle.entryFile ? { ...f, content: headRes.content, encoding: 'utf8' as const } : f
    );

    this.postMessage({
      type: 'renderDiff',
      headRef: headRes.ref,
      currentPayload: {
        requestId,
        entryFile: bundle.entryFile,
        displayName,
        documentUri: expectedDocUri,
        files: bundle.files,
        parameters,
        overrides,
        settings,
        preserveCamera: false,
      },
      headPayload: {
        requestId: headRequestId,
        entryFile: bundle.entryFile,
        displayName: `${displayName} (${headRes.ref})`,
        documentUri: expectedDocUri,
        files: headFiles,
        parameters: [],
        overrides,
        settings,
        preserveCamera: false,
      },
    });
  }

  private updateTitle(): void {
    if (this.isDisposed) {
      return;
    }
    const prefix = this.locked ? '[Locked] ' : '';
    this.panel.title = `${prefix}Preview: ${getFileName(this.currentDocument.uri)}`;
  }

  private postMessage(msg: ExtensionToWebviewMessage): void {
    if (this.isDisposed) {
      return;
    }
    void this.panel.webview.postMessage(msg);
  }

  private async handleWebviewMessage(msg: WebviewToExtensionMessage): Promise<void> {
    if (this.isDisposed) {
      return;
    }
    switch (msg.type) {
      case 'ready': {
        this.webviewReady = true;
        this.postMessage({ type: 'lockState', locked: this.locked });
        this.pushSettings();
        if (this.pendingDiffOnReady) {
          this.pendingDiffOnReady = false;
          await this.renderDiffWithHead();
        } else {
          await this.renderCurrentDocument(false);
        }
        break;
      }

      case 'loadWasmAssets': {
        await this.sendWasmAssetsFromHost();
        break;
      }

      case 'requestRender': {
        const currentUriStr = this.currentDocument.uri.toString();
        if (
          msg.overrides !== undefined &&
          (!msg.documentUri || msg.documentUri === currentUriStr)
        ) {
          this.customizerOverridesByDoc.set(currentUriStr, msg.overrides);
        }
        await this.renderCurrentDocument(true);
        break;
      }

      case 'requestDiff': {
        await this.renderDiffWithHead();
        break;
      }

      case 'toggleLock': {
        this.toggleLock();
        break;
      }

      case 'toggleRenderOnType': {
        const cfg = vscode.workspace.getConfiguration('openscad');
        const target = vscode.workspace.workspaceFolders?.length
          ? vscode.ConfigurationTarget.Workspace
          : vscode.ConfigurationTarget.Global;
        try {
          await cfg.update('renderOnType', msg.enabled, target);
        } catch {
          await cfg.update('renderOnType', msg.enabled, vscode.ConfigurationTarget.Global);
        }
        break;
      }

      case 'renderComplete': {
        this.publishDiagnosticsAndLogs(
          msg.documentUri,
          msg.logs,
          msg.durationMs,
          msg.mode,
          msg.errorMessage
        );
        break;
      }

      case 'revealLine': {
        await this.revealSourceLine(msg.documentUri, msg.file, msg.line);
        break;
      }

      case 'saveExport': {
        await this.saveExportedFile(msg.format, msg.suggestedName, msg.dataBase64);
        break;
      }

      case 'saveCustomizerValues': {
        await this.writeCustomizerValuesToDocument(msg.documentUri, msg.values);
        break;
      }
    }
  }

  private publishDiagnosticsAndLogs(
    documentUri: string,
    logs: LogEntry[],
    durationMs: number,
    mode: '3d' | '2d' | 'error',
    errorMessage?: string
  ): void {
    const parsedDocUri = vscode.Uri.parse(documentUri);
    this.outputChannel.appendLine(
      `--- Render [${mode.toUpperCase()}] (${Math.round(durationMs)} ms) ${getFileName(parsedDocUri)} ---`
    );
    for (const entry of logs) {
      this.outputChannel.appendLine(entry.message);
    }
    if (errorMessage) {
      this.outputChannel.appendLine(`ERROR: ${errorMessage}`);
    }

    this.diagnostics.clear();
    const diagByUri = new Map<string, { uri: vscode.Uri; list: vscode.Diagnostic[] }>();
    const openDocsByUri = new Map<string, vscode.TextDocument>();
    for (const d of vscode.workspace.textDocuments) {
      openDocsByUri.set(d.uri.toString(), d);
    }

    for (const entry of logs) {
      if (entry.severity !== 'error' && entry.severity !== 'warning') {
        continue;
      }
      const targetUri = (entry.file && this.uriByVirtualPath.get(entry.file)) || parsedDocUri;
      const lineIdx = Math.max(0, (entry.line ?? 1) - 1);
      const openDoc = openDocsByUri.get(targetUri.toString());
      const endChar =
        openDoc && lineIdx < openDoc.lineCount ? openDoc.lineAt(lineIdx).text.length : 200;
      const range = new vscode.Range(lineIdx, 0, lineIdx, Math.max(1, endChar));
      const severity =
        entry.severity === 'error'
          ? vscode.DiagnosticSeverity.Error
          : vscode.DiagnosticSeverity.Warning;
      const diag = new vscode.Diagnostic(range, entry.message, severity);
      diag.source = 'OpenSCAD';

      const key = targetUri.toString();
      let bucket = diagByUri.get(key);
      if (!bucket) {
        bucket = { uri: targetUri, list: [] };
        diagByUri.set(key, bucket);
      }
      bucket.list.push(diag);
    }

    for (const bucket of diagByUri.values()) {
      this.diagnostics.set(bucket.uri, bucket.list);
    }
  }

  private async revealSourceLine(
    documentUri: string,
    file: string | undefined,
    line: number
  ): Promise<void> {
    const targetUri = (file && this.uriByVirtualPath.get(file)) || vscode.Uri.parse(documentUri);
    try {
      const existingEditor = vscode.window.visibleTextEditors.find(
        (e) => e.document.uri.toString() === targetUri.toString()
      );
      const doc = existingEditor?.document ?? (await vscode.workspace.openTextDocument(targetUri));
      const editor = await vscode.window.showTextDocument(doc, {
        viewColumn: existingEditor?.viewColumn ?? vscode.ViewColumn.One,
        preserveFocus: false,
      });
      const lineIdx = Math.max(0, Math.min(line - 1, doc.lineCount - 1));
      const pos = new vscode.Position(lineIdx, 0);
      editor.selection = new vscode.Selection(pos, pos);
      editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
    } catch {
      // Ignore if file cannot be opened
    }
  }

  private async saveExportedFile(
    format: ExportFormat,
    suggestedName: string,
    dataBase64: string
  ): Promise<void> {
    let defaultUri: vscode.Uri | undefined;
    if (this.currentDocument.uri.scheme !== 'untitled') {
      const defaultDir = vscode.Uri.joinPath(this.currentDocument.uri, '..');
      defaultUri = vscode.Uri.joinPath(defaultDir, suggestedName);
    } else if (vscode.workspace.workspaceFolders?.[0]) {
      defaultUri = vscode.Uri.joinPath(vscode.workspace.workspaceFolders[0].uri, suggestedName);
    }

    const filterMap: Record<ExportFormat, Record<string, string[]>> = {
      stl: { 'STL 3D Model': ['stl'] },
      off: { 'OFF 3D Mesh': ['off'] },
      '3mf': { '3MF 3D Model': ['3mf'] },
      svg: { 'SVG 2D Vector': ['svg'] },
      png: { 'PNG Image': ['png'] },
    };

    const targetUri = await vscode.window.showSaveDialog({
      defaultUri,
      filters: filterMap[format],
      saveLabel: `Export ${format.toUpperCase()}`,
    });
    if (!targetUri) {
      return;
    }

    const bytes = base64ToBytes(dataBase64);
    await vscode.workspace.fs.writeFile(targetUri, bytes);
    void vscode.window.showInformationMessage(`Exported ${getFileName(targetUri)}`);
  }

  private async sendWasmAssetsFromHost(): Promise<void> {
    const wasmDir = vscode.Uri.joinPath(this.extensionUri, 'dist', 'wasm');
    const jsUri = vscode.Uri.joinPath(wasmDir, 'openscad.js');
    const wasmUri = vscode.Uri.joinPath(wasmDir, 'openscad.wasm');
    try {
      const [jsBytes, wasmBytes] = await Promise.all([
        vscode.workspace.fs.readFile(jsUri),
        vscode.workspace.fs.readFile(wasmUri),
      ]);
      const jsText = new TextDecoder('utf-8').decode(jsBytes);
      const wasmBase64 = bytesToBase64(wasmBytes);
      this.postMessage({
        type: 'wasmAssets',
        ok: true,
        jsText,
        wasmBase64,
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this.postMessage({
        type: 'wasmAssets',
        ok: false,
        error:
          `OpenSCAD WebAssembly assets not found in dist/wasm/ (${detail}). ` +
          `Run "npm run fetch-wasm" to download OpenSCAD-2026.11-RC1-WebAssembly-web.zip into dist/wasm/ and rebuild.`,
      });
    }
  }

  private async writeCustomizerValuesToDocument(
    documentUri: string,
    values: Record<string, number | boolean | string | number[]>
  ): Promise<void> {
    const uri = vscode.Uri.parse(documentUri);
    const doc = await vscode.workspace.openTextDocument(uri);
    const original = doc.getText();
    const updated = applyCustomizerValuesToSource(original, values);
    if (updated === original) {
      if (this.customizerOverridesByDoc.delete(documentUri)) {
        this.postMessage({ type: 'customizerSaved', documentUri });
      }
      return;
    }

    const edit = new vscode.WorkspaceEdit();
    const fullRange = new vscode.Range(doc.positionAt(0), doc.positionAt(original.length));
    edit.replace(uri, fullRange, updated);
    this.suppressNextDocChange = true;
    const applied = await vscode.workspace.applyEdit(edit);
    if (applied) {
      this.customizerOverridesByDoc.delete(documentUri);
      this.postMessage({ type: 'customizerSaved', documentUri });
      void vscode.window.showInformationMessage('Saved Customizer parameters to .scad file.');
      await this.renderCurrentDocument(true);
    } else {
      this.suppressNextDocChange = false;
    }
  }

  private buildHtml(webview: vscode.Webview): string {
    const nonce = getNonce();
    const distUri = vscode.Uri.joinPath(this.extensionUri, 'dist');
    const appScriptUri = webview.asWebviewUri(vscode.Uri.joinPath(distUri, 'webview', 'app.js'));
    const workerScriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(distUri, 'webview', 'worker.js')
    );
    const stylesUri = webview.asWebviewUri(
      vscode.Uri.joinPath(distUri, 'webview', 'styles.css')
    );
    const openscadJsUri = webview.asWebviewUri(
      vscode.Uri.joinPath(distUri, 'wasm', 'openscad.js')
    );
    const openscadWasmUri = webview.asWebviewUri(
      vscode.Uri.joinPath(distUri, 'wasm', 'openscad.wasm')
    );

    const csp = [
      `default-src 'none'`,
      `img-src ${webview.cspSource} data: blob:`,
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `script-src ${webview.cspSource} 'nonce-${nonce}' blob: 'wasm-unsafe-eval'`,
      `worker-src ${webview.cspSource} blob:`,
      `connect-src ${webview.cspSource} blob: data:`,
    ].join('; ');

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>OpenSCAD Preview</title>
  <link rel="stylesheet" href="${stylesUri}" />
</head>
<body>
  <div id="app"
    data-worker-url="${workerScriptUri}"
    data-openscad-js-url="${openscadJsUri}"
    data-openscad-wasm-url="${openscadWasmUri}">

    <header id="toolbar" class="toolbar">
      <div class="toolbar-group">
        <button id="btn-render" class="btn primary" title="Re-render (F5)">&#9654; Render</button>
        <button id="btn-cancel" class="btn danger hidden" title="Cancel active render">&#9632; Cancel</button>
        <button id="btn-live" class="btn toggle" title="Toggle live render while typing">Live</button>
        <button id="btn-lock" class="btn toggle" title="Pin preview to current file">&#128275; Follow</button>
      </div>

      <div class="toolbar-sep"></div>

      <div class="toolbar-group" id="camera-controls">
        <button class="btn preset" data-preset="iso" title="Isometric view">Iso</button>
        <button class="btn preset" data-preset="top" title="Top (+Z)">Top</button>
        <button class="btn preset" data-preset="front" title="Front (-Y)">Front</button>
        <button class="btn preset" data-preset="right" title="Right (+X)">Right</button>
        <button class="btn preset" data-preset="left" title="Left (-X)">Left</button>
        <button class="btn preset" data-preset="back" title="Back (+Y)">Back</button>
        <button class="btn preset" data-preset="bottom" title="Bottom (-Z)">Bot</button>
        <button id="btn-fit" class="btn" title="Fit model in view">Fit</button>
        <button id="btn-proj" class="btn toggle" title="Toggle Perspective / Orthographic">Persp</button>
      </div>

      <div class="toolbar-sep"></div>

      <div class="toolbar-group">
        <button id="btn-grid" class="btn toggle active" title="Toggle mm ground grid">Grid</button>
        <button id="btn-axes" class="btn toggle active" title="Toggle XYZ axes">Axes</button>
        <button id="btn-wireframe" class="btn toggle" title="Toggle wireframe edges overlay">Edges</button>
        <button id="btn-measure" class="btn toggle" title="Click two points on mesh to measure distance">&#128207; Measure</button>
        <button id="btn-diff" class="btn toggle" title="Visual 3D diff against Git HEAD">&#9680; Diff HEAD</button>
      </div>

      <div class="toolbar-sep"></div>

      <div class="toolbar-group">
        <select id="export-select" class="select" title="Export rendered model">
          <option value="">Export...</option>
          <option value="stl">Export STL</option>
          <option value="off">Export OFF</option>
          <option value="3mf">Export 3MF</option>
          <option value="svg">Export SVG (2D)</option>
          <option value="png">Export PNG Snapshot</option>
        </select>
        <button id="btn-customizer" class="btn toggle" title="Toggle Customizer parameters">Params</button>
        <button id="btn-console" class="btn toggle" title="Toggle OpenSCAD console">Console <span id="console-badge" class="badge hidden">0</span></button>
      </div>
    </header>

    <main id="workspace" class="workspace">
      <div id="viewport-container" class="viewport-container">
        <canvas id="canvas3d"></canvas>
        <div id="viewer2d" class="viewer2d hidden"></div>

        <div id="hud-info" class="hud hud-top-left">
          <span id="hud-file" class="hud-title">No file</span>
          <span id="hud-stats" class="hud-meta">Ready</span>
        </div>

        <div id="hud-measure" class="hud hud-top-right hidden">
          <span id="measure-text">Click first point on mesh...</span>
          <button id="btn-measure-clear" class="btn-mini" title="Clear measurement">&times;</button>
        </div>

        <div id="hud-diff" class="hud hud-bottom-left diff-bar hidden">
          <span class="diff-legend"><span class="diff-swatch diff-swatch-added"></span>Working</span>
          <span class="diff-legend"><span class="diff-swatch diff-swatch-removed"></span><span id="diff-ref-label">HEAD</span></span>
          <div class="diff-modes">
            <button id="btn-diff-overlay" class="btn-mini diff-mode-btn active" data-diff-mode="overlay">Overlay</button>
            <button id="btn-diff-current" class="btn-mini diff-mode-btn" data-diff-mode="current">After</button>
            <button id="btn-diff-head" class="btn-mini diff-mode-btn" data-diff-mode="head">Before</button>
          </div>
          <button id="btn-diff-close" class="btn-mini" title="Exit diff mode">&times;</button>
        </div>

        <div id="spinner" class="spinner-overlay hidden">
          <div class="spinner"></div>
          <span id="spinner-text">Rendering with OpenSCAD WASM...</span>
        </div>

        <div id="empty-state" class="empty-state hidden">
          <div class="empty-card">
            <h3 id="empty-title">OpenSCAD Preview</h3>
            <p id="empty-message">Save or click Render to preview your model.</p>
          </div>
        </div>
      </div>

      <aside id="customizer-drawer" class="side-drawer hidden">
        <div class="drawer-header">
          <span>Customizer</span>
          <div class="drawer-actions">
            <button id="btn-customizer-reset" class="btn-mini" title="Reset overrides">Reset</button>
            <button id="btn-customizer-save" class="btn-mini primary" title="Write values back to .scad file">Save to file</button>
          </div>
        </div>
        <div id="customizer-body" class="drawer-body"></div>
      </aside>
    </main>

    <section id="console-drawer" class="console-drawer hidden">
      <div class="drawer-header">
        <span>OpenSCAD Console</span>
        <div class="drawer-actions">
          <button id="btn-console-clear" class="btn-mini">Clear</button>
          <button id="btn-console-close" class="btn-mini">&times;</button>
        </div>
      </div>
      <div id="console-body" class="console-body"></div>
    </section>
  </div>

  <script nonce="${nonce}" src="${appScriptUri}"></script>
</body>
</html>`;
  }

  public dispose(): void {
    if (this.isDisposed) {
      return;
    }
    this.isDisposed = true;
    OpenScadPreviewPanel.currentPanel = undefined;
    this.panel.dispose();
    while (this.disposables.length > 0) {
      this.disposables.pop()?.dispose();
    }
  }
}
