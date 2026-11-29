import * as vscode from 'vscode';
import type { ExportFormat } from '../shared/protocol.ts';
import { OpenScadPreviewPanel, readRenderSettings } from './previewPanel.ts';

function isScadDocument(doc: vscode.TextDocument | undefined): doc is vscode.TextDocument {
  if (!doc) {
    return false;
  }
  return doc.languageId === 'openscad' || doc.uri.path.toLowerCase().endsWith('.scad');
}

function getActiveScadDocument(): vscode.TextDocument | undefined {
  const active = vscode.window.activeTextEditor?.document;
  if (isScadDocument(active)) {
    return active;
  }
  return vscode.workspace.textDocuments.find((d) => isScadDocument(d));
}

export function activate(context: vscode.ExtensionContext): void {
  const diagnostics = vscode.languages.createDiagnosticCollection('openscad');
  const outputChannel = vscode.window.createOutputChannel('OpenSCAD');
  context.subscriptions.push(diagnostics, outputChannel);

  let debounceTimer: ReturnType<typeof setTimeout> | undefined;

  const openPreview = (column: vscode.ViewColumn): void => {
    const doc = getActiveScadDocument();
    if (!doc) {
      void vscode.window.showWarningMessage('Open a .scad file first to preview it.');
      return;
    }
    OpenScadPreviewPanel.createOrShow(
      context.extensionUri,
      doc,
      column,
      diagnostics,
      outputChannel
    );
  };

  context.subscriptions.push(
    vscode.commands.registerCommand('openscad.openPreviewToSide', () => {
      openPreview(vscode.ViewColumn.Beside);
    }),
    vscode.commands.registerCommand('openscad.openPreview', () => {
      openPreview(vscode.ViewColumn.Active);
    }),
    vscode.commands.registerCommand('openscad.renderNow', () => {
      if (OpenScadPreviewPanel.currentPanel) {
        void OpenScadPreviewPanel.currentPanel.renderCurrentDocument(true);
      } else {
        openPreview(vscode.ViewColumn.Beside);
      }
    }),
    vscode.commands.registerCommand('openscad.toggleLock', () => {
      if (OpenScadPreviewPanel.currentPanel) {
        OpenScadPreviewPanel.currentPanel.toggleLock();
      } else {
        void vscode.window.showInformationMessage('Open an OpenSCAD preview first to toggle lock.');
      }
    }),
    vscode.commands.registerCommand('openscad.exportModel', async () => {
      if (!OpenScadPreviewPanel.currentPanel) {
        void vscode.window.showWarningMessage('Open an OpenSCAD preview before exporting.');
        return;
      }
      const picked = await vscode.window.showQuickPick(
        [
          { label: 'STL (Binary 3D Mesh)', format: 'stl' as ExportFormat },
          { label: 'OFF (3D Mesh with Colors)', format: 'off' as ExportFormat },
          { label: '3MF (3D Manufacturing Format)', format: '3mf' as ExportFormat },
          { label: 'SVG (2D Vector)', format: 'svg' as ExportFormat },
          { label: 'PNG (Viewport Snapshot)', format: 'png' as ExportFormat },
        ],
        { placeHolder: 'Select export format' }
      );
      if (picked) {
        OpenScadPreviewPanel.currentPanel.triggerExport(picked.format);
      }
    }),
    vscode.commands.registerCommand('openscad.diffWithHead', async () => {
      let panel = OpenScadPreviewPanel.currentPanel;
      if (!panel) {
        const doc = getActiveScadDocument();
        if (!doc) {
          void vscode.window.showWarningMessage('Open a .scad file first to diff it with Git HEAD.');
          return;
        }
        panel = OpenScadPreviewPanel.createOrShow(
          context.extensionUri,
          doc,
          vscode.ViewColumn.Beside,
          diagnostics,
          outputChannel
        );
      }
      await panel.renderDiffWithHead();
    })
  );

  // Follow active .scad editor when preview is open and unlocked
  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      const panel = OpenScadPreviewPanel.currentPanel;
      if (!panel || panel.isLocked()) {
        return;
      }
      if (editor && isScadDocument(editor.document)) {
        panel.setDocument(editor.document, false);
      }
    })
  );

  // Re-render on save of active file or any tracked dependency
  context.subscriptions.push(
    vscode.workspace.onDidSaveTextDocument((doc) => {
      const panel = OpenScadPreviewPanel.currentPanel;
      if (!panel) {
        return;
      }
      if (panel.tracksUri(doc.uri)) {
        if (debounceTimer) {
          clearTimeout(debounceTimer);
          debounceTimer = undefined;
        }
        void panel.renderCurrentDocument(true);
      }
    })
  );

  // Optional debounced render-on-type
  context.subscriptions.push(
    vscode.workspace.onDidChangeTextDocument((event) => {
      const panel = OpenScadPreviewPanel.currentPanel;
      if (!panel || event.contentChanges.length === 0) {
        return;
      }
      if (!panel.tracksUri(event.document.uri)) {
        return;
      }
      if (panel.consumeSuppressedDocChange()) {
        return;
      }
      const settings = readRenderSettings();
      if (!settings.renderOnType) {
        return;
      }
      if (debounceTimer) {
        clearTimeout(debounceTimer);
      }
      debounceTimer = setTimeout(() => {
        debounceTimer = undefined;
        void OpenScadPreviewPanel.currentPanel?.renderCurrentDocument(true);
      }, Math.max(100, settings.renderDebounceMs));
    })
  );

  // Sync configuration changes to active Webview
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('openscad')) {
        OpenScadPreviewPanel.currentPanel?.pushSettings();
      }
    })
  );

  context.subscriptions.push({
    dispose: () => {
      if (debounceTimer) {
        clearTimeout(debounceTimer);
      }
    },
  });
}

export function deactivate(): void {
  OpenScadPreviewPanel.currentPanel?.dispose();
}
