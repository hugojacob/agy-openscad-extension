export type RenderBackend = 'manifold' | 'cgal';
export type ProjectionMode = 'perspective' | 'orthographic';
export type ExportFormat = 'stl' | 'off' | '3mf' | 'svg' | 'png';
export type CameraPreset = 'iso' | 'top' | 'bottom' | 'front' | 'back' | 'left' | 'right';
export type LogSeverity = 'echo' | 'warning' | 'error' | 'info';
export type DiffDisplayMode = 'overlay' | 'current' | 'head';

export interface WorkspaceFilePayload {
  /** POSIX path relative to the virtual /work root (e.g. "main.scad", "lib/utils.scad") */
  path: string;
  /** UTF-8 string for text files or base64 for binary assets (STL/PNG/DXF/etc.) */
  content: string;
  encoding: 'utf8' | 'base64';
}

export interface LogEntry {
  severity: LogSeverity;
  message: string;
  file?: string;
  line?: number;
}

export interface BoundingBox {
  min: [number, number, number];
  max: [number, number, number];
  size: [number, number, number];
  center: [number, number, number];
  radius: number;
}

export type CustomizerParamType = 'number' | 'boolean' | 'string' | 'enum' | 'vector';

export interface CustomizerEnumOption {
  value: string | number;
  label: string;
}

export interface CustomizerParameter {
  name: string;
  section: string;
  description: string;
  type: CustomizerParamType;
  value: number | boolean | string | number[];
  line: number;
  min?: number;
  max?: number;
  step?: number;
  options?: CustomizerEnumOption[];
}

export interface RenderSettings {
  backend: RenderBackend;
  renderOnType: boolean;
  renderDebounceMs: number;
  showGrid: boolean;
  showAxes: boolean;
  defaultProjection: ProjectionMode;
  extraArgs: string[];
}

export interface RenderRequestPayload {
  requestId: number;
  entryFile: string;
  displayName: string;
  documentUri: string;
  files: WorkspaceFilePayload[];
  parameters: CustomizerParameter[];
  overrides: Record<string, number | boolean | string | number[]>;
  settings: RenderSettings;
  preserveCamera: boolean;
}

// Messages from Extension Host -> Webview
export type ExtensionToWebviewMessage =
  | {
      type: 'render';
      payload: RenderRequestPayload;
    }
  | {
      type: 'settings';
      settings: RenderSettings;
    }
  | {
      type: 'lockState';
      locked: boolean;
    }
  | {
      type: 'triggerExport';
      format: ExportFormat;
    }
  | {
      type: 'cancelRender';
    }
  | {
      type: 'customizerSaved';
      documentUri: string;
    }
  | {
      type: 'wasmAssets';
      ok: true;
      jsText: string;
      wasmBase64: string;
    }
  | {
      type: 'wasmAssets';
      ok: false;
      error: string;
    }
  | {
      type: 'renderDiff';
      currentPayload: RenderRequestPayload;
      headPayload: RenderRequestPayload;
      headRef: string;
    }
  | {
      type: 'clearDiff';
    };

// Messages from Webview -> Extension Host
export type WebviewToExtensionMessage =
  | {
      type: 'ready';
    }
  | {
      type: 'loadWasmAssets';
    }
  | {
      type: 'requestRender';
      documentUri?: string;
      overrides?: Record<string, number | boolean | string | number[]>;
    }
  | {
      type: 'requestDiff';
    }
  | {
      type: 'toggleLock';
    }
  | {
      type: 'toggleRenderOnType';
      enabled: boolean;
    }
  | {
      type: 'renderComplete';
      requestId: number;
      documentUri: string;
      logs: LogEntry[];
      durationMs: number;
      mode: '3d' | '2d' | 'error';
      errorMessage?: string;
    }
  | {
      type: 'revealLine';
      documentUri: string;
      file?: string;
      line: number;
    }
  | {
      type: 'saveExport';
      format: ExportFormat;
      suggestedName: string;
      dataBase64: string;
    }
  | {
      type: 'saveCustomizerValues';
      documentUri: string;
      values: Record<string, number | boolean | string | number[]>;
    };

// Messages between Webview UI <-> OpenSCAD WASM Worker
export interface WorkerInitMessage {
  type: 'init';
  openscadJsText: string;
  openscadWasmBytes: ArrayBuffer;
}

export interface WorkerRenderMessage {
  type: 'render';
  requestId: number;
  entryFile: string;
  files: WorkspaceFilePayload[];
  backend: RenderBackend;
  overrides: Record<string, number | boolean | string | number[]>;
  extraArgs: string[];
  exportFormat?: 'off' | 'stl' | '3mf' | 'svg';
}

export type WorkerRequestMessage = WorkerInitMessage | WorkerRenderMessage;

export type WorkerResponseMessage =
  | {
      type: 'initialized';
    }
  | {
      type: 'renderResult';
      requestId: number;
      mode: '3d' | '2d';
      format: 'off' | 'stl' | '3mf' | 'svg';
      data: ArrayBuffer;
      logs: LogEntry[];
      durationMs: number;
      isExport: boolean;
    }
  | {
      type: 'renderError';
      requestId: number;
      error: string;
      logs: LogEntry[];
      durationMs: number;
      isExport: boolean;
    };
