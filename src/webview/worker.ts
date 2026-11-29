import {
  formatOpenScadValue,
  normalizeVirtualPath,
  parseOpenScadLogLine,
} from '../shared/openscadParser.ts';
import type {
  LogEntry,
  WorkerRequestMessage,
  WorkerResponseMessage,
  WorkspaceFilePayload,
} from '../shared/protocol.ts';

interface EmscriptenFS {
  mkdirTree(path: string): void;
  writeFile(path: string, data: string | Uint8Array): void;
  readFile(path: string, opts?: { encoding?: 'binary' | 'utf8' }): Uint8Array;
  chdir(path: string): void;
}

interface OpenScadModuleInstance {
  FS: EmscriptenFS;
  callMain(args: string[]): number | void;
}

type OpenScadFactory = (options: {
  noInitialRun?: boolean;
  locateFile?: (path: string) => string;
  instantiateWasm?: (
    imports: WebAssembly.Imports,
    successCallback: (instance: WebAssembly.Instance, module?: WebAssembly.Module) => void
  ) => Record<string, never>;
  print?: (text: string) => void;
  printErr?: (text: string) => void;
}) => Promise<OpenScadModuleInstance>;

let openscadFactory: OpenScadFactory | null = null;
let compiledWasmModule: WebAssembly.Module | null = null;
let initPromise: Promise<void> | null = null;
let messageQueue: Promise<void> = Promise.resolve();

interface WorkerScopeLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  addEventListener(
    type: 'message',
    listener: (ev: MessageEvent<WorkerRequestMessage>) => void
  ): void;
}

const workerScope = self as unknown as WorkerScopeLike;

function post(msg: WorkerResponseMessage, transfer: Transferable[] = []): void {
  workerScope.postMessage(msg, transfer);
}

function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function dirName(path: string): string {
  const idx = path.lastIndexOf('/');
  return idx <= 0 ? '' : path.slice(0, idx);
}

async function ensureInitialized(
  openscadJsText: string,
  openscadWasmBytes: ArrayBuffer
): Promise<void> {
  if (openscadFactory && compiledWasmModule) {
    return;
  }

  if (initPromise) {
    return initPromise;
  }

  initPromise = (async () => {
    try {
      // Compile the WASM binary once directly from the transferred ArrayBuffer (zero fetch() in Blob worker)
      compiledWasmModule = await WebAssembly.compile(openscadWasmBytes);

      // Load OpenSCAD ES6 module factory from Blob URL (built with -sEXPORT_ES6=1 -sMODULARIZE=1 -sEXPORT_NAME=OpenSCAD)
      const blobUrl = URL.createObjectURL(
        new Blob([openscadJsText], { type: 'application/javascript' })
      );
      let mod: { default?: OpenScadFactory; OpenSCAD?: OpenScadFactory };
      try {
        mod = await import(/* @vite-ignore */ blobUrl);
      } finally {
        URL.revokeObjectURL(blobUrl);
      }

      const factory = mod.default ?? mod.OpenSCAD;
      if (typeof factory !== 'function') {
        throw new Error('OpenSCAD module did not export a default factory function.');
      }
      openscadFactory = factory;
    } finally {
      initPromise = null;
    }
  })();

  return initPromise;
}

async function runOpenScadInvocation(
  files: WorkspaceFilePayload[],
  entryFile: string,
  args: string[],
  outputPath: string
): Promise<{ ok: boolean; data?: Uint8Array; logs: LogEntry[]; rawOutput: string[] }> {
  if (!openscadFactory || !compiledWasmModule) {
    throw new Error('OpenSCAD WASM worker is not initialized.');
  }

  const safeEntry = normalizeVirtualPath(entryFile);
  if (!safeEntry) {
    throw new Error(`Invalid entry file path: "${entryFile}"`);
  }

  const logs: LogEntry[] = [];
  const rawOutput: string[] = [];
  const handleLine = (text: string): void => {
    rawOutput.push(text);
    const parsed = parseOpenScadLogLine(text);
    if (parsed) {
      logs.push(parsed);
    }
  };

  const wasmModule = compiledWasmModule;
  let rejectWasmInit: ((err: unknown) => void) | undefined;
  const wasmInitFailure = new Promise<never>((_, reject) => {
    rejectWasmInit = reject;
  });
  wasmInitFailure.catch(() => {});

  const instancePromise = openscadFactory({
    noInitialRun: true,
    locateFile: (path: string) => path,
    instantiateWasm: (imports, successCallback) => {
      WebAssembly.instantiate(wasmModule, imports)
        .then((wasmInst) => {
          successCallback(wasmInst, wasmModule);
        })
        .catch((err) => {
          rejectWasmInit?.(err);
        });
      return {};
    },
    print: handleLine,
    printErr: handleLine,
  });

  const instance = await Promise.race([instancePromise, wasmInitFailure]);

  // Mount workspace files strictly under /work (rejecting path traversal)
  instance.FS.mkdirTree('/work');
  instance.FS.mkdirTree('/out');
  for (const file of files) {
    const safeRel = normalizeVirtualPath(file.path);
    if (!safeRel) {
      continue;
    }
    const fullPath = `/work/${safeRel}`;
    const parent = dirName(fullPath);
    if (parent) {
      instance.FS.mkdirTree(parent);
    }
    if (file.encoding === 'base64') {
      instance.FS.writeFile(fullPath, base64ToUint8Array(file.content));
    } else {
      instance.FS.writeFile(fullPath, file.content);
    }
  }

  instance.FS.chdir('/work');
  const fullArgs = [...args, '-o', outputPath, `/work/${safeEntry}`];

  let exitCode = 0;
  try {
    const ret = instance.callMain(fullArgs);
    exitCode = typeof ret === 'number' ? ret : 0;
  } catch (err) {
    // Emscripten with EXIT_RUNTIME=1 may throw ExitStatus on non-zero exit
    if (typeof err === 'object' && err !== null && 'status' in err) {
      exitCode = Number((err as { status: number }).status);
    } else {
      throw err;
    }
  }

  if (exitCode !== 0) {
    return { ok: false, logs, rawOutput };
  }

  try {
    const data = instance.FS.readFile(outputPath, { encoding: 'binary' });
    return { ok: true, data, logs, rawOutput };
  } catch {
    return { ok: false, logs, rawOutput };
  }
}

function buildCommonArgs(
  backend: 'manifold' | 'cgal',
  overrides: Record<string, number | boolean | string | number[]>,
  extraArgs: string[]
): string[] {
  const args: string[] = [`--backend=${backend}`];
  for (const [key, val] of Object.entries(overrides)) {
    args.push('-D', `${key}=${formatOpenScadValue(val)}`);
  }
  for (const arg of extraArgs) {
    if (arg && arg.trim()) {
      args.push(arg.trim());
    }
  }
  return args;
}

function isNot3DObjectError(rawOutput: string[]): boolean {
  return rawOutput.some((line) => /not a 3D object/i.test(line));
}

async function handleMessage(msg: WorkerRequestMessage): Promise<void> {
  if (msg.type === 'init') {
    try {
      await ensureInitialized(msg.openscadJsText, msg.openscadWasmBytes);
      post({ type: 'initialized' });
    } catch (err) {
      post({
        type: 'renderError',
        requestId: 0,
        error: err instanceof Error ? err.message : String(err),
        logs: [],
        durationMs: 0,
        isExport: false,
      });
    }
    return;
  }

  if (msg.type === 'render') {
    const start = performance.now();
    const isExport = msg.exportFormat !== undefined;
    const requestedFormat = msg.exportFormat ?? 'off';

    try {
      const baseArgs = buildCommonArgs(msg.backend, msg.overrides, msg.extraArgs);

      const formatToCli: Record<'off' | 'stl' | '3mf' | 'svg', { flag: string; ext: string }> = {
        off: { flag: 'off', ext: 'off' },
        stl: { flag: 'binstl', ext: 'stl' },
        '3mf': { flag: '3mf', ext: '3mf' },
        svg: { flag: 'svg', ext: 'svg' },
      };

      const target = formatToCli[requestedFormat];
      const outPath = `/out/model.${target.ext}`;
      const result = await runOpenScadInvocation(
        msg.files,
        msg.entryFile,
        [...baseArgs, `--export-format=${target.flag}`],
        outPath
      );

      if (result.ok && result.data) {
        const buffer = result.data.slice().buffer;
        post(
          {
            type: 'renderResult',
            requestId: msg.requestId,
            mode: requestedFormat === 'svg' ? '2d' : '3d',
            format: requestedFormat,
            data: buffer,
            logs: result.logs,
            durationMs: performance.now() - start,
            isExport,
          },
          [buffer]
        );
        return;
      }

      // Automatic 2D SVG fallback when previewing a 2D-only OpenSCAD model
      if (!isExport && requestedFormat === 'off' && isNot3DObjectError(result.rawOutput)) {
        const svgResult = await runOpenScadInvocation(
          msg.files,
          msg.entryFile,
          [...baseArgs, '--export-format=svg'],
          '/out/model.svg'
        );
        if (svgResult.ok && svgResult.data) {
          const buffer = svgResult.data.slice().buffer;
          post(
            {
              type: 'renderResult',
              requestId: msg.requestId,
              mode: '2d',
              format: 'svg',
              data: buffer,
              logs: svgResult.logs,
              durationMs: performance.now() - start,
              isExport: false,
            },
            [buffer]
          );
          return;
        }
        post({
          type: 'renderError',
          requestId: msg.requestId,
          error:
            svgResult.logs.find((l) => l.severity === 'error')?.message ??
            'Failed to render 2D SVG output.',
          logs: svgResult.logs,
          durationMs: performance.now() - start,
          isExport: false,
        });
        return;
      }

      const firstErr =
        result.logs.find((l) => l.severity === 'error')?.message ??
        result.rawOutput.find((l) => /error|warning/i.test(l)) ??
        'OpenSCAD exited without producing geometry.';

      post({
        type: 'renderError',
        requestId: msg.requestId,
        error: firstErr,
        logs: result.logs,
        durationMs: performance.now() - start,
        isExport,
      });
    } catch (err) {
      post({
        type: 'renderError',
        requestId: msg.requestId,
        error: err instanceof Error ? err.message : String(err),
        logs: [],
        durationMs: performance.now() - start,
        isExport,
      });
    }
  }
}

workerScope.addEventListener('message', (event: MessageEvent<WorkerRequestMessage>) => {
  messageQueue = messageQueue.then(() => handleMessage(event.data)).catch(() => {});
});
