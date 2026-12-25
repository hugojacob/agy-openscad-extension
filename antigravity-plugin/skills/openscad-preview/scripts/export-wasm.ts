#!/usr/bin/env node
// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

/**
 * Standalone OpenSCAD 2026.11 WebAssembly CLI exporter.
 *
 * Fallback script for agents when Antigravity's MCP sandbox restricts direct
 * workspace writes from `export_openscad`. Runs natively on Node.js >= 22 via
 * built-in TypeScript type stripping (`node scripts/export-wasm.ts ...`) with
 * zero third-party runtime dependencies and uses the plugin's bundled
 * OpenSCAD WASM binary directly (no local OpenSCAD installation required).
 */

import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

type CliExportFormat =
  | 'stl'
  | 'binstl'
  | 'asciistl'
  | '3mf'
  | 'obj'
  | 'off'
  | 'svg'
  | 'dxf'
  | 'csg';

interface CliFormatMeta {
  readonly ext: string;
  readonly flag: string;
  readonly label: string;
  readonly is2dOnly?: boolean;
}

interface EmscriptenFs {
  mkdirTree(path: string): void;
  writeFile(path: string, data: string | Uint8Array): void;
  readFile(path: string, opts?: { encoding?: string }): Uint8Array;
  chdir(path: string): void;
}

interface EmscriptenModule {
  FS: EmscriptenFs;
  ENV?: Record<string, string>;
  callMain(args: string[]): number;
}

type OpenScadFactory = (options: {
  noInitialRun?: boolean;
  locateFile?: (path: string) => string;
  instantiateWasm?: (
    imports: WebAssembly.Imports,
    successCallback: (instance: WebAssembly.Instance, module: WebAssembly.Module) => void
  ) => Record<string, never>;
  preRun?: Array<(mod: EmscriptenModule) => void>;
  print?: (text: string) => void;
  printErr?: (text: string) => void;
}) => Promise<EmscriptenModule>;

interface ParsedCliOptions {
  inputPath: string;
  outputPath?: string;
  versionLabel?: string;
  format?: CliExportFormat;
  backend: 'manifold' | 'cgal';
  defines: string[];
  exportOpts: string[];
  overwrite: boolean;
  wasmDir?: string;
  json: boolean;
  help: boolean;
}

interface MountedFile {
  relPath: string;
  content: string | Uint8Array;
}

const FORMAT_META: Record<CliExportFormat, CliFormatMeta> = {
  stl: { ext: '.stl', flag: 'binstl', label: 'Binary STL' },
  binstl: { ext: '.stl', flag: 'binstl', label: 'Binary STL' },
  asciistl: { ext: '.stl', flag: 'asciistl', label: 'ASCII STL' },
  '3mf': { ext: '.3mf', flag: '3mf', label: '3MF' },
  obj: { ext: '.obj', flag: 'obj', label: 'OBJ' },
  off: { ext: '.off', flag: 'off', label: 'OFF' },
  svg: { ext: '.svg', flag: 'svg', label: 'SVG', is2dOnly: true },
  dxf: { ext: '.dxf', flag: 'dxf', label: 'DXF', is2dOnly: true },
  csg: { ext: '.csg', flag: 'csg', label: 'CSG' },
};

const EXT_TO_FORMAT: Record<string, CliExportFormat> = {
  '.stl': 'stl',
  '.3mf': '3mf',
  '.obj': 'obj',
  '.off': 'off',
  '.svg': 'svg',
  '.dxf': 'dxf',
  '.csg': 'csg',
};

const TEXT_EXTS = new Set(['.scad', '.txt', '.dat', '.svg', '.dxf', '.off', '.csv']);

const FONTS_CONF_XML = `<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "fonts.dtd">
<fontconfig>
  <dir>/fonts</dir>
  <cachedir>/tmp/fc-cache</cachedir>
  <alias>
    <family>sans-serif</family>
    <prefer><family>DejaVu Sans</family><family>Arial</family><family>Helvetica</family></prefer>
  </alias>
  <alias>
    <family>serif</family>
    <prefer><family>DejaVu Serif</family></prefer>
  </alias>
  <alias>
    <family>monospace</family>
    <prefer><family>DejaVu Sans Mono</family></prefer>
  </alias>
</fontconfig>
`;

function normalizeVersionLabel(raw?: string): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return 'v1';
  if (trimmed.toLowerCase() === 'git_head' || trimmed.toUpperCase() === 'HEAD') {
    return 'HEAD';
  }
  if (/^\d+$/.test(trimmed)) {
    return `v${trimmed}`;
  }
  if (/^[vV]\d+$/.test(trimmed)) {
    return `v${trimmed.slice(1)}`;
  }
  const cleaned = trimmed.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '');
  return cleaned || 'v1';
}

function printUsage(): void {
  process.stdout.write(
    [
      'Usage: node export-wasm.ts <input.scad> [options]',
      '',
      'Export an OpenSCAD model using the bundled OpenSCAD WebAssembly engine',
      '(no local OpenSCAD installation required).',
      '',
      'Options:',
      '  -o, --output <path>       Destination file path (default: <inputStem>_<version>[_<view>].<ext>)',
      '  --version <label>         Version suffix for default filename (e.g. v1, v2, 3; default: v1)',
      '  -f, --format <fmt>        stl (default), binstl, asciistl, 3mf, obj, off, svg, dxf, csg',
      '  --backend <name>          manifold (default) or cgal',
      '  -D <key=value>            OpenSCAD variable override (repeatable)',
      '  -O <key=value>            OpenSCAD export option (repeatable)',
      '  --overwrite               Replace existing file (default: append _YYYYMMDD_hhmmss if file exists)',
      '  --wasm-dir <dir>          Directory containing openscad.js and openscad.wasm',
      '  --json                    Print structured JSON output',
      '  -h, --help                Show this help message',
      '',
    ].join('\n')
  );
}

function parseFormat(raw: string): CliExportFormat {
  const norm = raw.trim().toLowerCase().replace(/^\./, '');
  if (Object.prototype.hasOwnProperty.call(FORMAT_META, norm)) {
    return norm as CliExportFormat;
  }
  throw new Error(
    `Unsupported format "${raw}". Supported formats: ${Object.keys(FORMAT_META).join(', ')}.`
  );
}

function parseArgs(argv: string[]): ParsedCliOptions {
  const opts: ParsedCliOptions = {
    inputPath: '',
    backend: 'manifold',
    defines: [],
    exportOpts: [],
    overwrite: false,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
      return opts;
    }
    if (arg === '--overwrite') {
      opts.overwrite = true;
      continue;
    }
    if (arg === '--json') {
      opts.json = true;
      continue;
    }
    if (arg === '-o' || arg === '--output') {
      const val = argv[++i];
      if (!val) throw new Error(`Missing value after ${arg}`);
      opts.outputPath = val;
      continue;
    }
    if (arg.startsWith('--output=')) {
      opts.outputPath = arg.slice('--output='.length);
      continue;
    }
    if (arg === '--version') {
      const val = argv[++i];
      if (!val) throw new Error('Missing value after --version');
      opts.versionLabel = val;
      continue;
    }
    if (arg.startsWith('--version=')) {
      opts.versionLabel = arg.slice('--version='.length);
      continue;
    }
    if (arg === '-f' || arg === '--format') {
      const val = argv[++i];
      if (!val) throw new Error(`Missing value after ${arg}`);
      opts.format = parseFormat(val);
      continue;
    }
    if (arg.startsWith('--format=')) {
      opts.format = parseFormat(arg.slice('--format='.length));
      continue;
    }
    if (arg === '--backend') {
      const val = argv[++i];
      if (val !== 'manifold' && val !== 'cgal') {
        throw new Error(`Invalid backend "${val ?? ''}". Use "manifold" or "cgal".`);
      }
      opts.backend = val;
      continue;
    }
    if (arg.startsWith('--backend=')) {
      const val = arg.slice('--backend='.length);
      if (val !== 'manifold' && val !== 'cgal') {
        throw new Error(`Invalid backend "${val}". Use "manifold" or "cgal".`);
      }
      opts.backend = val;
      continue;
    }
    if (arg === '-D') {
      const val = argv[++i];
      if (!val) throw new Error('Missing value after -D');
      opts.defines.push(val);
      continue;
    }
    if (arg.startsWith('-D') && arg.length > 2) {
      opts.defines.push(arg.slice(2));
      continue;
    }
    if (arg === '-O') {
      const val = argv[++i];
      if (!val) throw new Error('Missing value after -O');
      opts.exportOpts.push(val);
      continue;
    }
    if (arg.startsWith('-O') && arg.length > 2) {
      opts.exportOpts.push(arg.slice(2));
      continue;
    }
    if (arg === '--wasm-dir') {
      const val = argv[++i];
      if (!val) throw new Error('Missing value after --wasm-dir');
      opts.wasmDir = val;
      continue;
    }
    if (arg.startsWith('--wasm-dir=')) {
      opts.wasmDir = arg.slice('--wasm-dir='.length);
      continue;
    }
    if (arg.startsWith('-')) {
      throw new Error(`Unknown option: "${arg}"`);
    }
    if (!opts.inputPath) {
      opts.inputPath = arg;
    } else {
      throw new Error(`Unexpected extra positional argument: "${arg}"`);
    }
  }

  return opts;
}

function getScriptDir(): string {
  return dirname(fileURLToPath(import.meta.url));
}

function resolveWasmDir(explicitDir?: string): string {
  const scriptDir = getScriptDir();
  const pluginRoot = resolve(scriptDir, '..', '..', '..');
  const repoRoot = resolve(pluginRoot, '..');
  const candidates = [
    explicitDir ? resolve(explicitDir) : undefined,
    process.env.OPENSCAD_WASM_DIR ? resolve(process.env.OPENSCAD_WASM_DIR) : undefined,
    process.env.PLUGIN_ROOT ? join(resolve(process.env.PLUGIN_ROOT), 'wasm') : undefined,
    join(pluginRoot, 'wasm'),
    join(repoRoot, 'dist', 'wasm'),
  ].filter((p): p is string => Boolean(p));

  for (const dir of candidates) {
    if (existsSync(join(dir, 'openscad.js')) && existsSync(join(dir, 'openscad.wasm'))) {
      return dir;
    }
  }
  throw new Error(
    `Could not locate openscad.js + openscad.wasm. Checked: ${candidates.join(', ')}`
  );
}

function loadFonts(): Array<{ name: string; bytes: Uint8Array }> {
  const scriptDir = getScriptDir();
  const pluginRoot = resolve(scriptDir, '..', '..', '..');
  const candidateDirs = [
    process.env.PLUGIN_ROOT ? join(resolve(process.env.PLUGIN_ROOT), 'fonts') : '',
    join(pluginRoot, 'fonts'),
    '/usr/share/fonts/truetype/dejavu',
  ].filter(Boolean);

  const preferred = new Set([
    'DejaVuSans.ttf',
    'DejaVuSans-Bold.ttf',
    'DejaVuSerif.ttf',
    'DejaVuSansMono.ttf',
  ]);
  const found: Array<{ name: string; bytes: Uint8Array }> = [];
  const seen = new Set<string>();

  for (const dir of candidateDirs) {
    if (!existsSync(dir)) continue;
    try {
      for (const entry of readdirSync(dir)) {
        const lower = entry.toLowerCase();
        if (!lower.endsWith('.ttf') && !lower.endsWith('.otf')) continue;
        const isBundled = dir.endsWith(`${join('', 'fonts')}`);
        if (!isBundled && !preferred.has(entry)) continue;
        if (seen.has(entry)) continue;
        const full = join(dir, entry);
        if (!statSync(full).isFile()) continue;
        seen.add(entry);
        found.push({ name: entry, bytes: new Uint8Array(readFileSync(full)) });
      }
    } catch {
      // Ignore unreadable font directory
    }
    if (found.length > 0) break;
  }
  return found;
}

function extractRelativeDeps(source: string): string[] {
  const deps: string[] = [];
  const seen = new Set<string>();
  const patterns = [
    /\b(?:include|use)\s*<\s*([^>\r\n]+?)\s*>/g,
    /\b(?:import|surface)\s*\(\s*(?:file\s*=\s*)?"([^"\r\n]+)"/g,
  ];
  for (const re of patterns) {
    let match: RegExpExecArray | null;
    while ((match = re.exec(source)) !== null) {
      const p = match[1].trim();
      if (p && !seen.has(p)) {
        seen.add(p);
        deps.push(p);
      }
    }
  }
  return deps;
}

function collectProjectFiles(entryFilePath: string): {
  realEntry: string;
  entryRel: string;
  files: MountedFile[];
} {
  const absEntry = resolve(entryFilePath);
  if (!absEntry.toLowerCase().endsWith('.scad')) {
    throw new Error(`Input file must have a .scad extension: "${entryFilePath}"`);
  }
  if (!existsSync(absEntry) || !statSync(absEntry).isFile()) {
    throw new Error(`OpenSCAD input file not found: "${entryFilePath}"`);
  }

  const realEntry = realpathSync(absEntry);
  const realRoot = dirname(realEntry);
  const visited = new Set<string>();
  const queue: string[] = [realEntry];
  const files: MountedFile[] = [];

  while (queue.length > 0 && files.length < 200) {
    const curr = queue.shift()!;
    if (visited.has(curr) || !existsSync(curr)) continue;

    let realCurr: string;
    try {
      realCurr = realpathSync(curr);
    } catch {
      continue;
    }
    const relPath = relative(realRoot, realCurr).replace(/\\/g, '/');
    if (!relPath || relPath === '..' || relPath.startsWith('../') || isAbsolute(relPath)) {
      continue;
    }
    if (visited.has(realCurr)) continue;
    visited.add(realCurr);

    const ext = extname(relPath).toLowerCase();
    if (TEXT_EXTS.has(ext)) {
      const text = readFileSync(realCurr, 'utf8');
      files.push({ relPath, content: text });
      if (ext === '.scad') {
        for (const dep of extractRelativeDeps(text)) {
          const candidates = [resolve(dirname(realCurr), dep), resolve(realRoot, dep)];
          for (const cand of candidates) {
            if (existsSync(cand) && statSync(cand).isFile()) {
              queue.push(cand);
              break;
            }
          }
        }
      }
    } else {
      files.push({ relPath, content: new Uint8Array(readFileSync(realCurr)) });
    }
  }

  return {
    realEntry,
    entryRel: relative(realRoot, realEntry).replace(/\\/g, '/'),
    files,
  };
}

function formatExportTimestamp(date: Date): string {
  const pad2 = (n: number): string => String(n).padStart(2, '0');
  const yyyy = String(date.getFullYear()).padStart(4, '0');
  const mm = pad2(date.getMonth() + 1);
  const dd = pad2(date.getDate());
  const hh = pad2(date.getHours());
  const min = pad2(date.getMinutes());
  const ss = pad2(date.getSeconds());
  return `${yyyy}${mm}${dd}_${hh}${min}${ss}`;
}

function pickUniqueTimestampedPath(targetPath: string): string {
  const dir = dirname(targetPath);
  const ext = extname(targetPath);
  const stem = basename(targetPath, ext);
  const baseMs = Date.now();
  for (let offset = 0; offset < 1000; offset++) {
    const stamp = formatExportTimestamp(new Date(baseMs + offset * 1000));
    const candidate = join(dir, `${stem}_${stamp}${ext}`);
    try {
      lstatSync(candidate);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT') {
        return candidate;
      }
      throw err;
    }
  }
  throw new Error(`Could not allocate a unique timestamped export filename for "${targetPath}".`);
}

function resolveExistingTargetPath(targetPath: string, overwrite: boolean): string {
  try {
    const st = lstatSync(targetPath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlink: "${targetPath}"`);
    }
    if (!st.isFile()) {
      throw new Error(`Refusing to overwrite non-file path: "${targetPath}"`);
    }
    if (!overwrite) {
      return pickUniqueTimestampedPath(targetPath);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'ENOENT') throw err;
  }
  return targetPath;
}

function writeAtomic(targetPath: string, bytes: Uint8Array, overwrite: boolean): string {
  const finalTargetPath = resolveExistingTargetPath(targetPath, overwrite);

  const outDir = dirname(finalTargetPath);
  mkdirSync(outDir, { recursive: true });
  const tmpPath = join(
    outDir,
    `.openscad-wasm-export-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 10)}.tmp`
  );
  try {
    writeFileSync(tmpPath, bytes);
    try {
      renameSync(tmpPath, finalTargetPath);
    } catch (renameErr) {
      const code = (renameErr as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'EPERM' || code === 'EBUSY' || code === 'EEXIST') {
        copyFileSync(tmpPath, finalTargetPath);
        unlinkSync(tmpPath);
      } else {
        throw renameErr;
      }
    }
    return finalTargetPath;
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // Best-effort temp cleanup
    }
    throw err;
  }
}

function sanitizeFilenameToken(raw?: string): string {
  return (raw ?? '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function extractCliViewName(source: string | undefined, defines: string[]): string | undefined {
  const keys = ['view', 'view_mode'];
  const defined = new Map<string, string>();
  for (const def of defines) {
    const eq = def.indexOf('=');
    if (eq <= 0) continue;
    const key = def.slice(0, eq).trim();
    if (!keys.includes(key)) continue;
    let val = def.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }
    const cleaned = sanitizeFilenameToken(val);
    if (cleaned) defined.set(key, cleaned);
  }
  for (const key of keys) {
    const val = defined.get(key);
    if (val) return val;
  }

  if (!source) return undefined;
  // Strip block and line comments while keeping string literals intact
  const stripped = source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/\/\/[^\r\n]*/g, '');
  let braceDepth = 0;
  const found = new Map<string, string>();
  for (const line of stripped.split(/\r?\n/)) {
    if (braceDepth === 0) {
      const m = line.match(/^\s*(view|view_mode)\s*=\s*"([^"\r\n]+)"\s*;/);
      if (m && m[1] && m[2] && !found.has(m[1])) {
        const cleaned = sanitizeFilenameToken(m[2]);
        if (cleaned) found.set(m[1], cleaned);
      }
    }
    for (let i = 0; i < line.length; i++) {
      if (line[i] === '{') braceDepth++;
      else if (line[i] === '}' && braceDepth > 0) braceDepth--;
    }
  }
  for (const key of keys) {
    const val = found.get(key);
    if (val) return val;
  }
  return undefined;
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

async function main(): Promise<void> {
  const startTime = Date.now();
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || !opts.inputPath) {
    printUsage();
    process.exit(opts.help ? 0 : 1);
  }

  const bundle = collectProjectFiles(opts.inputPath);
  const inferredFromOut = opts.outputPath
    ? EXT_TO_FORMAT[extname(opts.outputPath).toLowerCase()]
    : undefined;
  const format: CliExportFormat = opts.format ?? inferredFromOut ?? 'stl';
  const meta = FORMAT_META[format];

  const stem = basename(bundle.realEntry).replace(/\.scad$/i, '') || 'model';
  const versionLabel = normalizeVersionLabel(opts.versionLabel);
  const versionSuffix = stem.toLowerCase().endsWith(`_${versionLabel.toLowerCase()}`)
    ? ''
    : `_${versionLabel}`;
  const entryFileObj = bundle.files.find((f) => f.relPath === bundle.entryRel);
  const entrySource =
    entryFileObj && typeof entryFileObj.content === 'string' ? entryFileObj.content : undefined;
  const viewName = extractCliViewName(entrySource, opts.defines);
  const viewSuffix =
    viewName && !stem.toLowerCase().endsWith(`_${viewName.toLowerCase()}`) ? `_${viewName}` : '';
  const requestedTargetPath = opts.outputPath
    ? resolve(opts.outputPath)
    : join(dirname(bundle.realEntry), `${stem}${versionSuffix}${viewSuffix}${meta.ext}`);
  const outExt = extname(requestedTargetPath).toLowerCase();
  if (outExt !== meta.ext) {
    throw new Error(
      `Output extension "${outExt || '(none)'}" does not match format "${format}" (expected "${meta.ext}").`
    );
  }

  // Validate symlink/non-file safety and pre-resolve timestamp suffix before running WASM
  const targetPath = resolveExistingTargetPath(requestedTargetPath, opts.overwrite);

  const wasmDir = resolveWasmDir(opts.wasmDir);
  const jsPath = join(wasmDir, 'openscad.js');
  const wasmPath = join(wasmDir, 'openscad.wasm');
  const wasmBytes = readFileSync(wasmPath);
  const wasmModule = await WebAssembly.compile(wasmBytes);
  const mod = (await import(pathToFileURL(jsPath).href)) as { default: OpenScadFactory };
  const factory = mod.default;
  const fonts = loadFonts();

  const rawLogs: string[] = [];
  let rejectInit: ((err: unknown) => void) | undefined;
  const initFailure = new Promise<never>((_, reject) => {
    rejectInit = reject;
  });
  initFailure.catch(() => {});

  const instancePromise = factory({
    noInitialRun: true,
    locateFile: (p: string) => (p.endsWith('.wasm') ? wasmPath : resolve(wasmDir, p)),
    instantiateWasm: (imports, cb) => {
      WebAssembly.instantiate(wasmModule, imports)
        .then((inst) => cb(inst, wasmModule))
        .catch((err) => rejectInit?.(err));
      return {};
    },
    preRun: [
      (inst) => {
        if (inst.ENV && fonts.length > 0) {
          inst.ENV.FONTCONFIG_FILE = '/fonts/fonts.conf';
        }
      },
    ],
    print: (line) => rawLogs.push(line),
    printErr: (line) => rawLogs.push(line),
  });

  const instance = await Promise.race([instancePromise, initFailure]);
  instance.FS.mkdirTree('/work');
  instance.FS.mkdirTree('/out');

  if (fonts.length > 0) {
    instance.FS.mkdirTree('/fonts');
    instance.FS.mkdirTree('/tmp/fc-cache');
    instance.FS.writeFile('/fonts/fonts.conf', FONTS_CONF_XML);
    for (const font of fonts) {
      instance.FS.writeFile(`/fonts/${font.name}`, font.bytes);
    }
  }

  for (const f of bundle.files) {
    const full = `/work/${f.relPath}`;
    const lastSlash = full.lastIndexOf('/');
    if (lastSlash > 0) {
      instance.FS.mkdirTree(full.slice(0, lastSlash));
    }
    instance.FS.writeFile(full, f.content);
  }

  instance.FS.chdir('/work');
  const virtualOut = `/out/model${meta.ext}`;
  const cliArgs: string[] = [
    `--backend=${opts.backend}`,
    `--export-format=${meta.flag}`,
    '--summary=all',
    '--summary-file=/out/summary.json',
  ];
  for (const def of opts.defines) {
    cliArgs.push('-D', def);
  }
  for (const opt of opts.exportOpts) {
    cliArgs.push('-O', opt);
  }
  cliArgs.push('-o', virtualOut, `/work/${bundle.entryRel}`);

  let exitCode = 0;
  try {
    const ret = instance.callMain(cliArgs);
    exitCode = typeof ret === 'number' ? ret : 0;
  } catch (err) {
    if (typeof err === 'object' && err !== null && 'status' in err) {
      exitCode = Number((err as { status: number }).status);
    } else {
      throw err;
    }
  }

  const warnings = rawLogs.filter((l) => /^WARNING:/i.test(l.trim()));
  const errors = rawLogs.filter((l) => /^ERROR:/i.test(l.trim()));

  if (exitCode !== 0) {
    const reason = errors[0] || rawLogs[rawLogs.length - 1] || `Exit code ${exitCode}`;
    throw new Error(`OpenSCAD WASM export failed: ${reason}`);
  }

  const outBytes = Uint8Array.from(instance.FS.readFile(virtualOut, { encoding: 'binary' }));
  if (outBytes.byteLength === 0) {
    throw new Error(`OpenSCAD WASM produced an empty 0-byte ${meta.label} output.`);
  }

  let sizeVec: number[] | null = null;
  let facets: number | null = null;
  let contours: number | null = null;
  let dimensions: number | null = null;
  try {
    const sumRaw = Buffer.from(
      instance.FS.readFile('/out/summary.json', { encoding: 'binary' })
    ).toString('utf8');
    const parsed = JSON.parse(sumRaw) as {
      geometry?: {
        dimensions?: unknown;
        facets?: unknown;
        contours?: unknown;
        bounding_box?: { size?: unknown };
      };
    };
    const geom = parsed.geometry;
    if (geom) {
      if (typeof geom.dimensions === 'number') dimensions = geom.dimensions;
      if (typeof geom.facets === 'number') facets = geom.facets;
      if (typeof geom.contours === 'number') contours = geom.contours;
      if (Array.isArray(geom.bounding_box?.size)) {
        sizeVec = geom.bounding_box.size.map(Number).filter(Number.isFinite);
      }
    }
  } catch {
    // Summary file optional
  }

  const finalTargetPath = writeAtomic(targetPath, outBytes, opts.overwrite);
  const durationMs = Date.now() - startTime;

  if (opts.json) {
    process.stdout.write(
      `${JSON.stringify({
        ok: true,
        engine: 'wasm',
        backend: opts.backend,
        format,
        exportFormat: meta.flag,
        versionLabel,
        ...(viewName ? { viewName } : {}),
        outputPath: finalTargetPath,
        byteSize: outBytes.byteLength,
        durationMs,
        size: sizeVec,
        dimensions,
        facets,
        contours,
        warnings,
      })}\n`
    );
  } else {
    const parts = [meta.label, formatByteSize(outBytes.byteLength)];
    if (sizeVec && sizeVec.length >= 2) {
      parts.push(
        dimensions === 2 || meta.is2dOnly || sizeVec.length === 2
          ? `${sizeVec[0].toFixed(1)} × ${sizeVec[1].toFixed(1)} mm`
          : `${sizeVec[0].toFixed(1)} × ${sizeVec[1].toFixed(1)} × ${sizeVec[2].toFixed(1)} mm`
      );
    }
    if (facets !== null) parts.push(`${facets.toLocaleString('en-US')} facets`);
    else if (contours !== null) parts.push(`${contours.toLocaleString('en-US')} contours`);
    process.stdout.write(
      `Exported ${basename(bundle.realEntry)} -> ${finalTargetPath} (${parts.join(', ')}) in ${durationMs} ms via OpenSCAD WASM (${opts.backend}).\n`
    );
    if (warnings.length > 0) {
      process.stderr.write(`Warnings (${warnings.length}): ${warnings.slice(0, 5).join(' | ')}\n`);
    }
  }
}

main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`[export-wasm] ${msg}\n`);
  process.exit(1);
});
