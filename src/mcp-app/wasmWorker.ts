// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parentPort, workerData } from 'node:worker_threads';
import { normalizeVirtualPath, parseOpenScadLogLine } from '../shared/openscadParser.ts';
import type { LogEntry } from '../shared/protocol.ts';
import {
  deduplicateMultiPassRawOutput,
  type WasmWorkerInitData,
  type WasmWorkerJob,
  type WasmWorkerJobResult,
} from './wasmWorkerTypes.ts';

interface WorkerEmscriptenFS {
  mkdirTree(path: string): void;
  writeFile(path: string, data: string | Uint8Array): void;
  readFile(path: string, opts?: { encoding?: 'binary' | 'utf8' }): Uint8Array;
  chdir(path: string): void;
}

interface WorkerOpenScadInstance {
  FS: WorkerEmscriptenFS;
  ENV?: Record<string, string>;
  callMain(args: string[]): number | void;
}

type WorkerOpenScadFactory = (options: {
  noInitialRun?: boolean;
  locateFile?: (path: string) => string;
  instantiateWasm?: (
    imports: WebAssembly.Imports,
    successCallback: (instance: WebAssembly.Instance, module?: WebAssembly.Module) => void
  ) => Record<string, never>;
  preRun?: Array<(mod: WorkerOpenScadInstance) => void>;
  print?: (text: string) => void;
  printErr?: (text: string) => void;
}) => Promise<WorkerOpenScadInstance>;

const initData = workerData as WasmWorkerInitData | undefined;
let cachedWorkerFactory: WorkerOpenScadFactory | null = null;
let factoryInitPromise: Promise<WorkerOpenScadFactory> | null = null;

function ensureWorkerFactory(): Promise<WorkerOpenScadFactory> {
  if (cachedWorkerFactory) {
    return Promise.resolve(cachedWorkerFactory);
  }
  if (factoryInitPromise) {
    return factoryInitPromise;
  }
  factoryInitPromise = (async () => {
    if (!initData?.jsPath || !initData?.compiledWasmModule) {
      throw new Error('WASM worker missing required workerData (jsPath / compiledWasmModule).');
    }
    const mod = (await import(pathToFileURL(initData.jsPath).href)) as {
      default?: WorkerOpenScadFactory;
      OpenSCAD?: WorkerOpenScadFactory;
    };
    const factory = mod.default ?? mod.OpenSCAD;
    if (typeof factory !== 'function') {
      throw new Error('openscad.js did not export a default OpenSCAD factory function.');
    }
    cachedWorkerFactory = factory;
    return factory;
  })();
  return factoryInitPromise;
}

function mountVirtualFiles(
  fsApi: WorkerEmscriptenFS,
  rootPrefix: string,
  files: WasmWorkerJob['files']
): void {
  for (const file of files) {
    const safeRel = normalizeVirtualPath(file.path);
    if (!safeRel) continue;
    const full = `${rootPrefix}/${safeRel}`;
    const lastSlash = full.lastIndexOf('/');
    if (lastSlash > 0) {
      fsApi.mkdirTree(full.slice(0, lastSlash));
    }
    if (file.encoding === 'base64') {
      fsApi.writeFile(full, Uint8Array.from(Buffer.from(file.content, 'base64')));
    } else {
      fsApi.writeFile(full, file.content);
    }
  }
}

async function executeWorkerJob(job: WasmWorkerJob): Promise<WasmWorkerJobResult> {
  const rawCollected: string[] = [];
  const handleLine = (text: string): void => {
    rawCollected.push(text);
  };

  try {
    if (!initData) {
      throw new Error('WASM worker not initialized.');
    }
    const factory = await ensureWorkerFactory();
    const safeEntry = normalizeVirtualPath(job.entryFile);
    if (!safeEntry) {
      throw new Error(`Invalid entry file path: "${job.entryFile}"`);
    }

    const wasmModule = initData.compiledWasmModule;
    let rejectInit: ((err: unknown) => void) | undefined;
    const initFailure = new Promise<never>((_, reject) => {
      rejectInit = reject;
    });
    initFailure.catch(() => {});

    const hasProjectFonts = Boolean(job.projectFonts && job.projectFonts.length > 0);
    const envToInject: Record<string, string> = {};
    if (initData.fonts.length > 0 || hasProjectFonts) {
      envToInject.FONTCONFIG_FILE = '/fonts/fonts.conf';
    }
    if (job.libraryFiles && job.libraryFiles.length > 0) {
      envToInject.OPENSCADPATH = '/libs';
    }
    if (job.preRunEnv) {
      for (const [k, v] of Object.entries(job.preRunEnv)) {
        if (k && typeof v === 'string') {
          envToInject[k] = v;
        }
      }
    }

    const instancePromise = factory({
      noInitialRun: true,
      locateFile: (p: string) =>
        p.endsWith('.wasm') ? initData.wasmPath : resolve(dirname(initData.jsPath), p),
      instantiateWasm: (imports, successCallback) => {
        WebAssembly.instantiate(wasmModule, imports)
          .then((inst) => successCallback(inst, wasmModule))
          .catch((err) => rejectInit?.(err));
        return {};
      },
      preRun: [
        (mod) => {
          if (mod?.ENV) {
            for (const [k, v] of Object.entries(envToInject)) {
              mod.ENV[k] = v;
            }
          }
        },
      ],
      print: handleLine,
      printErr: handleLine,
    });

    const instance = await Promise.race([instancePromise, initFailure]);
    instance.FS.mkdirTree('/work');
    instance.FS.mkdirTree('/out');

    // Ensure ENV entries are also present if preRun ran before ENV population
    if (instance.ENV) {
      for (const [k, v] of Object.entries(envToInject)) {
        instance.ENV[k] = v;
      }
    }

    // Mount Fontconfig + bundled DejaVu + project-local TTF/OTF fonts so text() renders cleanly in WASM
    if (initData.fonts.length > 0 || hasProjectFonts) {
      instance.FS.mkdirTree('/fonts');
      instance.FS.mkdirTree('/tmp/fc-cache');
      instance.FS.writeFile('/fonts/fonts.conf', initData.fontsConfXml);
      for (const font of initData.fonts) {
        instance.FS.writeFile(`/fonts/${font.name}`, font.bytes);
      }
      if (job.projectFonts && job.projectFonts.length > 0) {
        instance.FS.mkdirTree('/fonts/project');
        mountVirtualFiles(instance.FS, '/fonts/project', job.projectFonts);
      }
    }

    // Mount optional external library files under /libs
    if (job.libraryFiles && job.libraryFiles.length > 0) {
      instance.FS.mkdirTree('/libs');
      mountVirtualFiles(instance.FS, '/libs', job.libraryFiles);
    }

    // Mount workspace project files under /work
    mountVirtualFiles(instance.FS, '/work', job.files);

    // Ensure output parent directories exist
    const requestedOutputs =
      job.outputs.length > 0 ? job.outputs : [{ path: '/out/model.off', exportFormat: 'off' }];
    for (const out of requestedOutputs) {
      const lastSlash = out.path.lastIndexOf('/');
      if (lastSlash > 0) {
        instance.FS.mkdirTree(out.path.slice(0, lastSlash));
      }
    }

    instance.FS.chdir('/work');
    const fullArgs: string[] = [...job.args];
    const hasExplicitSummary = fullArgs.some(
      (a) => a === '--summary-file' || a.startsWith('--summary-file=')
    );
    if (job.includeSummary && !hasExplicitSummary) {
      fullArgs.push('--summary=all', '--summary-file=/out/summary.json');
    }

    const hasExplicitExportFormat = fullArgs.some((a) => a.startsWith('--export-format='));
    if (requestedOutputs.length === 1 && requestedOutputs[0].exportFormat && !hasExplicitExportFormat) {
      fullArgs.push(`--export-format=${requestedOutputs[0].exportFormat}`);
    }
    for (const out of requestedOutputs) {
      fullArgs.push('-o', out.path);
    }
    fullArgs.push(`/work/${safeEntry}`);

    let exitCode = 0;
    try {
      const ret = instance.callMain(fullArgs);
      exitCode = typeof ret === 'number' ? ret : 0;
    } catch (err) {
      if (typeof err === 'object' && err !== null && 'status' in err) {
        exitCode = Number((err as { status: number }).status);
      } else {
        throw err;
      }
    }

    const rawOutput = deduplicateMultiPassRawOutput(rawCollected, requestedOutputs.length);
    const logs: LogEntry[] = [];
    for (const line of rawOutput) {
      const parsed = parseOpenScadLogLine(line);
      if (parsed) {
        logs.push(parsed);
      }
    }

    let summaryJson: string | undefined;
    if (job.includeSummary) {
      try {
        const sumBytes = instance.FS.readFile('/out/summary.json', { encoding: 'binary' });
        summaryJson = Buffer.from(sumBytes).toString('utf8');
      } catch {
        // Summary file may not be produced on early syntax failure
      }
    }

    if (exitCode !== 0) {
      return {
        type: 'result',
        jobId: job.jobId,
        ok: false,
        exitCode,
        outputs: {},
        summaryJson,
        logs,
        rawOutput,
      };
    }

    const outputs: Record<string, Uint8Array> = {};
    let primaryData: Uint8Array | undefined;
    for (let i = 0; i < requestedOutputs.length; i++) {
      const outSpec = requestedOutputs[i];
      try {
        const rawBytes = instance.FS.readFile(outSpec.path, { encoding: 'binary' });
        // Copy out of Emscripten's linear memory heap into a compact standalone ArrayBuffer
        const standalone = Uint8Array.from(rawBytes);
        outputs[outSpec.path] = standalone;
        if (i === 0) {
          primaryData = standalone;
        }
      } catch {
        return {
          type: 'result',
          jobId: job.jobId,
          ok: false,
          exitCode,
          outputs,
          summaryJson,
          logs,
          rawOutput,
          error: `OpenSCAD did not write expected output: ${outSpec.path}`,
        };
      }
    }

    return {
      type: 'result',
      jobId: job.jobId,
      ok: Boolean(primaryData),
      exitCode,
      data: primaryData,
      outputs,
      summaryJson,
      logs,
      rawOutput,
    };
  } catch (err) {
    const rawOutput = deduplicateMultiPassRawOutput(rawCollected, job.outputs.length);
    const logs: LogEntry[] = [];
    for (const line of rawOutput) {
      const parsed = parseOpenScadLogLine(line);
      if (parsed) {
        logs.push(parsed);
      }
    }
    const errText = err instanceof Error ? err.message : String(err);
    return {
      type: 'result',
      jobId: job.jobId,
      ok: false,
      exitCode: 1,
      outputs: {},
      logs,
      rawOutput,
      error: errText,
    };
  }
}

if (parentPort) {
  const port = parentPort;
  void ensureWorkerFactory()
    .then(() => {
      port.postMessage({ type: 'ready' });
    })
    .catch((err) => {
      port.postMessage({
        type: 'init-error',
        error: err instanceof Error ? err.message : String(err),
      });
    });

  port.on('message', (job: WasmWorkerJob) => {
    void executeWorkerJob(job).then((result) => {
      const transferList: ArrayBuffer[] = [];
      const seenBuffers = new Set<ArrayBuffer>();
      for (const bytes of Object.values(result.outputs)) {
        const buf = bytes.buffer;
        if (buf instanceof ArrayBuffer && !seenBuffers.has(buf)) {
          seenBuffers.add(buf);
          transferList.push(buf);
        }
      }
      port.postMessage(result, transferList);
    });
  });
}
