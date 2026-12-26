// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import type {
  CustomizerEnumOption,
  CustomizerParameter,
  LogEntry,
  LogSeverity,
} from './protocol.ts';

export interface DependencyReference {
  kind: 'include' | 'use' | 'import' | 'surface';
  path: string;
}

/**
 * Normalizes a POSIX relative path, stripping leading `/work/` or `./` and collapsing `.` / `..`.
 * Returns null if the path is empty or escapes above root via leading `..`.
 */
export function normalizeVirtualPath(rawPath: string): string | null {
  const cleaned = rawPath.trim().replace(/\\/g, '/').replace(/^\/work\//, '').replace(/^\/+/, '');
  if (!cleaned) {
    return null;
  }
  const stack: string[] = [];
  for (const seg of cleaned.split('/')) {
    if (!seg || seg === '.') {
      continue;
    }
    if (seg === '..') {
      if (stack.length === 0) {
        return null;
      }
      stack.pop();
    } else {
      stack.push(seg);
    }
  }
  return stack.length > 0 ? stack.join('/') : null;
}

/**
 * Strips // line comments and /* block comments while preserving string literals
 * (optionally masking string interiors with spaces so regexes don't match inside strings).
 */
export function stripCommentsPreservingStrings(source: string, maskStrings = false): string {
  let out = '';
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i];
    const next = i + 1 < n ? source[i + 1] : '';

    if (ch === '"') {
      out += ch;
      i++;
      while (i < n) {
        const c = source[i];
        i++;
        if (c === '\\' && i < n) {
          const escaped = source[i];
          i++;
          out += maskStrings ? '  ' : c + escaped;
        } else if (c === '"') {
          out += '"';
          break;
        } else {
          out += maskStrings ? (c === '\n' ? '\n' : ' ') : c;
        }
      }
      continue;
    }

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < n && source[i] !== '\n') {
        i++;
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i + 1 < n && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') {
          out += '\n';
        }
        i++;
      }
      i += 2;
      continue;
    }

    out += ch;
    i++;
  }
  return out;
}

function unescapeOpenScadString(inner: string): string {
  let out = '';
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === '\\' && i + 1 < inner.length) {
      const next = inner[++i];
      if (next === 'n') out += '\n';
      else if (next === 'r') out += '\r';
      else if (next === 't') out += '\t';
      else out += next;
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * Extracts local file references from OpenSCAD include <...>, use <...>,
 * import("..."), and surface("...") calls, ignoring comments and string-literal false positives.
 */
export function extractDependencies(source: string): DependencyReference[] {
  const withoutComments = stripCommentsPreservingStrings(source, false);
  const withoutStrings = stripCommentsPreservingStrings(source, true);
  const refs: DependencyReference[] = [];
  const seen = new Set<string>();

  const addRef = (kind: DependencyReference['kind'], rawPath: string): void => {
    const normalized = rawPath.trim().replace(/\\/g, '/');
    if (!normalized) {
      return;
    }
    const key = `${kind}:${normalized}`;
    if (!seen.has(key)) {
      seen.add(key);
      refs.push({ kind, path: normalized });
    }
  };

  // Scan include <path> and use <path> on string-masked source so echo("include <x>") is ignored
  const includeUseRe = /\b(include|use)\s*<([^>]+)>/g;
  let match: RegExpExecArray | null;
  while ((match = includeUseRe.exec(withoutStrings)) !== null) {
    addRef(match[1] as 'include' | 'use', match[2]);
  }

  // Scan import(...) and surface(...) supporting both positional first arg and named `file = "..."` anywhere
  const callRe = /\b(import|surface)\s*\(/g;
  while ((match = callRe.exec(withoutStrings)) !== null) {
    const kind = match[1] as 'import' | 'surface';
    const openIdx = match.index + match[0].length;
    // Extract balanced parenthesized argument list from withoutComments (same indices as withoutStrings)
    let depth = 1;
    let i = openIdx;
    while (i < withoutStrings.length && depth > 0) {
      if (withoutStrings[i] === '(') depth++;
      else if (withoutStrings[i] === ')') depth--;
      i++;
    }
    const argsSlice = withoutComments.slice(openIdx, Math.max(openIdx, i - 1));

    // 1. Named argument: file = "..."
    const namedFileMatch = argsSlice.match(/\bfile\s*=\s*"((?:\\.|[^"\\])*)"/);
    if (namedFileMatch) {
      addRef(kind, unescapeOpenScadString(namedFileMatch[1]));
      continue;
    }
    // 2. First positional argument: import("...", ...)
    const positionalMatch = argsSlice.match(/^\s*"((?:\\.|[^"\\])*)"/);
    if (positionalMatch) {
      addRef(kind, unescapeOpenScadString(positionalMatch[1]));
    }
  }

  return refs;
}

interface ParsedAssignmentLine {
  indent: string;
  name: string;
  eqPart: string;
  rawValue: string;
  restAfterSemi: string;
  inlineComment: string;
}

/**
 * Quote- and escape-aware parser for a top-level OpenSCAD assignment line:
 *   `name = <value>; // optional comment`
 * Handles semicolons inside string literals (e.g. `msg = "a;b";`).
 */
function parseTopLevelAssignment(line: string): ParsedAssignmentLine | null {
  const headMatch = line.match(/^(\s*)([A-Za-z_][A-Za-z0-9_]*)(\s*=\s*)/);
  if (!headMatch) {
    return null;
  }
  const indent = headMatch[1];
  const name = headMatch[2];
  const eqPart = headMatch[3];
  const valStart = headMatch[0].length;

  let inStr = false;
  let semiIdx = -1;
  for (let i = valStart; i < line.length; i++) {
    const ch = line[i];
    if (inStr) {
      if (ch === '\\') {
        i++;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '"') {
      inStr = true;
    } else if (ch === '/' && line[i + 1] === '/') {
      break;
    } else if (ch === ';') {
      semiIdx = i;
      break;
    }
  }

  if (semiIdx < 0) {
    return null;
  }

  const rawValue = line.slice(valStart, semiIdx).trim();
  const restAfterSemi = line.slice(semiIdx);
  const commentMatch = restAfterSemi.match(/^;\s*(?:\/\/\s*(.*))?$/);
  const inlineComment = (commentMatch?.[1] ?? '').trim();

  return { indent, name, eqPart, rawValue, restAfterSemi, inlineComment };
}

/**
 * Updates brace depth and multiline block-comment state across a single line,
 * ignoring braces inside comments and string literals.
 */
function scanLineStructure(
  line: string,
  state: { inBlockComment: boolean; braceDepth: number }
): void {
  let inStr = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    const next = i + 1 < line.length ? line[i + 1] : '';

    if (state.inBlockComment) {
      if (ch === '*' && next === '/') {
        state.inBlockComment = false;
        i++;
      }
      continue;
    }

    if (inStr) {
      if (ch === '\\') {
        i++;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }

    if (ch === '/' && next === '/') {
      break;
    }
    if (ch === '/' && next === '*') {
      state.inBlockComment = true;
      i++;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      continue;
    }
    if (ch === '{') {
      state.braceDepth++;
    } else if (ch === '}') {
      state.braceDepth = Math.max(0, state.braceDepth - 1);
    }
  }
}

/**
 * Parses OpenSCAD Customizer parameters from top-level assignments before the first
 * module/function definition or `/* [Hidden] *\/` marker.
 */
export function parseCustomizerParameters(source: string): CustomizerParameter[] {
  const lines = source.split(/\r?\n/);
  const params: CustomizerParameter[] = [];
  let currentSection = 'Parameters';
  let pendingDescription = '';
  const state = { inBlockComment: false, braceDepth: 0 };

  for (let idx = 0; idx < lines.length; idx++) {
    const rawLine = lines[idx];
    const trimmed = rawLine.trim();

    if (!trimmed) {
      if (!state.inBlockComment) {
        pendingDescription = '';
      }
      continue;
    }

    // Section header: /* [Section Name] */
    if (!state.inBlockComment && state.braceDepth === 0) {
      const sectionMatch = trimmed.match(/^\/\*\s*\[([^\]]+)\]\s*\*\/$/);
      if (sectionMatch) {
        const sectionName = sectionMatch[1].trim();
        if (sectionName.toLowerCase() === 'hidden') {
          break;
        }
        currentSection = sectionName;
        pendingDescription = '';
        continue;
      }
    }

    if (state.inBlockComment) {
      scanLineStructure(rawLine, state);
      pendingDescription = '';
      continue;
    }

    // Description comment directly above a parameter
    if (trimmed.startsWith('//') && state.braceDepth === 0) {
      pendingDescription = trimmed.replace(/^\/\/\s*/, '').trim();
      continue;
    }

    // Stop scanning Customizer parameters at first top-level module/function definition
    if (state.braceDepth === 0 && /^(module|function)\s+/.test(trimmed)) {
      break;
    }

    if (state.braceDepth === 0 && !trimmed.startsWith('/*')) {
      const parsedAssign = parseTopLevelAssignment(rawLine);
      if (parsedAssign) {
        const parsed = parseParameterValueAndHint(
          parsedAssign.name,
          parsedAssign.rawValue,
          parsedAssign.inlineComment,
          currentSection,
          pendingDescription,
          idx + 1
        );
        if (parsed) {
          params.push(parsed);
        }
        pendingDescription = '';
        scanLineStructure(rawLine, state);
        continue;
      }
    }

    scanLineStructure(rawLine, state);
    pendingDescription = '';
  }

  return params;
}

const NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

function parseParameterValueAndHint(
  name: string,
  rawValue: string,
  inlineComment: string,
  section: string,
  description: string,
  line: number
): CustomizerParameter | null {
  // Boolean
  if (rawValue === 'true' || rawValue === 'false') {
    return {
      name,
      section,
      description,
      type: 'boolean',
      value: rawValue === 'true',
      line,
    };
  }

  // String
  const strMatch = rawValue.match(/^"((?:\\.|[^"\\])*)"$/);
  if (strMatch) {
    const strVal = unescapeOpenScadString(strMatch[1]);
    const hint = parseBracketHint(inlineComment);
    if (hint && hint.kind === 'enum') {
      return {
        name,
        section,
        description,
        type: 'enum',
        value: strVal,
        line,
        options: hint.options,
      };
    }
    return {
      name,
      section,
      description,
      type: 'string',
      value: strVal,
      line,
    };
  }

  // Number
  if (NUMBER_RE.test(rawValue)) {
    const numVal = Number(rawValue);
    const hint = parseBracketHint(inlineComment);
    if (hint && hint.kind === 'enum') {
      return {
        name,
        section,
        description,
        type: 'enum',
        value: numVal,
        line,
        options: hint.options,
      };
    }
    if (hint && hint.kind === 'range') {
      return {
        name,
        section,
        description,
        type: 'number',
        value: numVal,
        line,
        min: hint.min,
        max: hint.max,
        step: hint.step,
      };
    }
    return {
      name,
      section,
      description,
      type: 'number',
      value: numVal,
      line,
    };
  }

  // Numeric vector [x, y, z]
  const vecMatch = rawValue.match(/^\[([^\]]+)\]$/);
  if (vecMatch) {
    const parts = vecMatch[1].split(',').map((p) => p.trim());
    if (parts.length >= 2 && parts.length <= 4 && parts.every((p) => NUMBER_RE.test(p))) {
      const hint = parseBracketHint(inlineComment);
      return {
        name,
        section,
        description,
        type: 'vector',
        value: parts.map(Number),
        line,
        min: hint?.kind === 'range' ? hint.min : undefined,
        max: hint?.kind === 'range' ? hint.max : undefined,
        step: hint?.kind === 'range' ? hint.step : undefined,
      };
    }
  }

  return null;
}

type BracketHint =
  | { kind: 'range'; min?: number; max?: number; step?: number }
  | { kind: 'enum'; options: CustomizerEnumOption[] };

function parseBracketHint(comment: string): BracketHint | null {
  const m = comment.match(/\[([^\]]+)\]/);
  if (!m) {
    return null;
  }
  const inner = m[1].trim();
  if (!inner) {
    return null;
  }

  // Comma-separated enum options: [10, 20, 30] or [10:Small, 20:Large] or ["1":One, "2":Two]
  if (inner.includes(',')) {
    const options: CustomizerEnumOption[] = inner
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean)
      .map((item) => {
        const colonIdx = item.indexOf(':');
        let rawVal = item;
        let label = item;
        if (colonIdx !== -1) {
          rawVal = item.slice(0, colonIdx).trim();
          label = item.slice(colonIdx + 1).trim();
        }
        const isQuoted = /^".*"$/.test(rawVal);
        const unquoted = isQuoted ? unescapeOpenScadString(rawVal.slice(1, -1)) : rawVal;
        const value = !isQuoted && NUMBER_RE.test(unquoted) ? Number(unquoted) : unquoted;
        const cleanLabel = /^".*"$/.test(label)
          ? unescapeOpenScadString(label.slice(1, -1))
          : label;
        return { value, label: cleanLabel };
      });
    return options.length > 0 ? { kind: 'enum', options } : null;
  }

  // Range: [min:max] or [min:step:max]
  if (inner.includes(':')) {
    const rawParts = inner.split(':').map((p) => p.trim());
    if (rawParts.every((p) => p !== '' && NUMBER_RE.test(p))) {
      const parts = rawParts.map(Number);
      if (parts.length === 2 && parts[1] > parts[0]) {
        return { kind: 'range', min: parts[0], max: parts[1] };
      }
      if (parts.length === 3 && parts[2] > parts[0] && parts[1] > 0) {
        return { kind: 'range', min: parts[0], step: parts[1], max: parts[2] };
      }
    }
    return null;
  }

  // Single positive step hint: [0.1]
  if (NUMBER_RE.test(inner)) {
    const single = Number(inner);
    if (single > 0) {
      return { kind: 'range', step: single };
    }
  }

  return null;
}

/**
 * Formats a JS parameter value as an OpenSCAD literal suitable for `-D name=value`
 * or writing back into a `.scad` source file.
 */
export function formatOpenScadValue(value: number | boolean | string | number[]): string {
  if (typeof value === 'boolean') {
    return value ? 'true' : 'false';
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : '0';
  }
  if (typeof value === 'string') {
    return `"${value
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"')
      .replace(/\n/g, '\\n')
      .replace(/\r/g, '\\r')
      .replace(/\t/g, '\\t')}"`;
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => (Number.isFinite(v) ? String(v) : '0')).join(', ')}]`;
  }
  return '0';
}

/**
 * Updates top-level parameter assignments in a `.scad` source string while preserving
 * inline comments, block comments, string semicolons, and unrelated lines.
 */
export function applyCustomizerValuesToSource(
  source: string,
  values: Record<string, number | boolean | string | number[]>
): string {
  const keys = Object.keys(values);
  if (keys.length === 0) {
    return source;
  }

  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const lines = source.split(/\r?\n/);
  const state = { inBlockComment: false, braceDepth: 0 };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (state.inBlockComment) {
      scanLineStructure(line, state);
      continue;
    }

    if (state.braceDepth === 0 && /^(module|function)\s+/.test(trimmed)) {
      break;
    }

    if (state.braceDepth === 0 && !trimmed.startsWith('//') && !trimmed.startsWith('/*')) {
      const parsed = parseTopLevelAssignment(line);
      if (parsed && Object.prototype.hasOwnProperty.call(values, parsed.name)) {
        const formatted = formatOpenScadValue(values[parsed.name]);
        lines[i] = `${parsed.indent}${parsed.name}${parsed.eqPart}${formatted}${parsed.restAfterSemi}`;
      }
    }

    scanLineStructure(line, state);
  }

  return lines.join(eol);
}

/**
 * Parses a single line of OpenSCAD stdout/stderr into a structured LogEntry
 * with severity, normalized relative file path, and 1-based line number when present.
 */
export function parseOpenScadLogLine(rawLine: string): LogEntry | null {
  const line = rawLine.trim();
  if (!line) {
    return null;
  }

  let severity: LogSeverity = 'info';
  if (/^ECHO:/i.test(line)) {
    severity = 'echo';
  } else if (/^WARNING:/i.test(line)) {
    severity = 'warning';
  } else if (/^ERROR:/i.test(line) || /^Parser error/i.test(line)) {
    severity = 'error';
  }

  // Match OpenSCAD location suffix: `in file /work/foo.scad, line 42` or `in file "/libs/BOSL2/std.scad", line 42`
  let file: string | undefined;
  let lineNum: number | undefined;
  let isLibrary: boolean | undefined;
  const locMatch = line.match(/in file\s+"?([^",]+)"?,\s*line\s+(\d+)/i);
  if (locMatch) {
    const rawLoc = locMatch[1].trim().replace(/\\/g, '/');
    if (rawLoc.startsWith('/libs/') || rawLoc.startsWith('/__openscad_libs__/')) {
      isLibrary = true;
      const strippedLib = rawLoc.replace(/^\/(?:__openscad_libs__|libs)\//, '');
      file = normalizeVirtualPath(strippedLib) ?? strippedLib;
    } else {
      file = normalizeVirtualPath(rawLoc) ?? rawLoc.replace(/^\/work\//, '');
    }
    lineNum = parseInt(locMatch[2], 10);
  } else {
    const lineOnlyMatch = line.match(/\bline\s+(\d+)\b/i);
    if (lineOnlyMatch) {
      lineNum = parseInt(lineOnlyMatch[1], 10);
    }
  }

  return {
    severity,
    message: line,
    file,
    line: lineNum,
    ...(isLibrary ? { isLibrary: true } : {}),
  };
}

export interface OpenScadSymbolInfo {
  kind: 'module' | 'function';
  name: string;
  signature: string;
  line: number;
}

/**
 * Extracts top-level OpenSCAD `module` and `function` declarations from `.scad` source
 * using `stripCommentsPreservingStrings` (preserving exact 1-based line numbers and
 * ignoring comments, string literals, and nested helper declarations).
 */
export function extractOpenScadTopLevelSymbols(source: string): OpenScadSymbolInfo[] {
  if (!source) {
    return [];
  }
  const withoutComments = stripCommentsPreservingStrings(source, false);
  const maskedStrings = stripCommentsPreservingStrings(source, true);
  const symbols: OpenScadSymbolInfo[] = [];
  const seen = new Set<string>();

  const len = maskedStrings.length;
  let braceDepth = 0;
  let parenDepth = 0;
  let lineNum = 1;

  for (let i = 0; i < len; i++) {
    const ch = maskedStrings[i];
    if (ch === '\n') {
      lineNum++;
      continue;
    }
    if (ch === '{') {
      braceDepth++;
      continue;
    }
    if (ch === '}') {
      if (braceDepth > 0) braceDepth--;
      continue;
    }
    if (ch === '(') {
      parenDepth++;
      continue;
    }
    if (ch === ')') {
      if (parenDepth > 0) parenDepth--;
      continue;
    }

    if (braceDepth !== 0 || parenDepth !== 0) {
      continue;
    }

    // Check word boundary before `module` or `function`
    const prev = i > 0 ? maskedStrings[i - 1] : '';
    if (prev && /[A-Za-z0-9_$]/.test(prev)) {
      continue;
    }

    let kind: 'module' | 'function' | null = null;
    if (maskedStrings.startsWith('module', i) && !/[A-Za-z0-9_$]/.test(maskedStrings[i + 6] ?? '')) {
      kind = 'module';
    } else if (
      maskedStrings.startsWith('function', i) &&
      !/[A-Za-z0-9_$]/.test(maskedStrings[i + 8] ?? '')
    ) {
      kind = 'function';
    }
    if (!kind) {
      continue;
    }

    const declLine = lineNum;
    let j = i + kind.length;
    while (j < len && /\s/.test(maskedStrings[j])) {
      j++;
    }
    const nameStart = j;
    while (j < len && /[A-Za-z0-9_$]/.test(maskedStrings[j])) {
      j++;
    }
    const name = maskedStrings.slice(nameStart, j);
    if (!name) {
      continue;
    }
    while (j < len && /\s/.test(maskedStrings[j])) {
      j++;
    }
    if (maskedStrings[j] !== '(') {
      continue;
    }

    const openParen = j;
    let pDepth = 1;
    j++;
    while (j < len && pDepth > 0) {
      const c = maskedStrings[j];
      if (c === '(') pDepth++;
      else if (c === ')') pDepth--;
      j++;
    }
    if (pDepth !== 0) {
      continue;
    }

    const closeParen = j - 1;
    const rawParams = withoutComments
      .slice(openParen + 1, closeParen)
      .replace(/\s+/g, ' ')
      .trim();
    const signature = `${kind} ${name}(${rawParams})`;
    const key = `${kind}:${name}:${declLine}`;
    if (!seen.has(key)) {
      seen.add(key);
      symbols.push({
        kind,
        name,
        signature,
        line: declLine,
      });
    }

    // Advance loop index to just before closeParen while maintaining exact lineNum
    for (let k = i; k < closeParen; k++) {
      if (maskedStrings[k] === '\n') {
        lineNum++;
      }
    }
    i = closeParen;
  }

  return symbols;
}

const OPENSCAD_VIEW_PARAM_NAMES = ['view', 'view_mode'] as const;

/**
 * Sanitizes an arbitrary token (such as a view name or version label) for safe
 * inclusion in an exported filename.
 */
export function sanitizeExportFilenameToken(raw?: string): string {
  return (raw ?? '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

/**
 * Extracts the active OpenSCAD view name (e.g. `view = "print_plate"` or
 * `-D view="assembled"`) from explicit overrides or top-level `.scad` source.
 * Checks `view` first, then `view_mode`. Returns `undefined` when no view name
 * is declared or overridden.
 */
export function extractOpenScadViewName(
  source?: string,
  overrides?: Record<string, unknown>
): string | undefined {
  if (overrides && typeof overrides === 'object') {
    for (const key of OPENSCAD_VIEW_PARAM_NAMES) {
      const val = overrides[key];
      if (typeof val === 'string') {
        const cleaned = sanitizeExportFilenameToken(val);
        if (cleaned) {
          return cleaned;
        }
      }
    }
  }

  if (!source || !source.trim()) {
    return undefined;
  }

  const params = parseCustomizerParameters(source);
  for (const key of OPENSCAD_VIEW_PARAM_NAMES) {
    const match = params.find(
      (p) => p.name.toLowerCase() === key && typeof p.value === 'string'
    );
    if (match && typeof match.value === 'string') {
      const cleaned = sanitizeExportFilenameToken(match.value);
      if (cleaned) {
        return cleaned;
      }
    }
  }

  // Fallback for top-level `view = "...";` declared after a module/function or /* [Hidden] */
  const stripped = stripCommentsPreservingStrings(source, false);
  const lines = stripped.split(/\r?\n/);
  const state = { inBlockComment: false, braceDepth: 0 };
  const found = new Map<string, string>();
  for (const rawLine of lines) {
    if (state.braceDepth === 0) {
      const m = rawLine.match(/^\s*(view|view_mode)\s*=\s*"([^"\r\n]+)"\s*;/);
      if (m && m[1] && m[2] && !found.has(m[1])) {
        const cleaned = sanitizeExportFilenameToken(m[2]);
        if (cleaned) {
          found.set(m[1], cleaned);
        }
      }
    }
    scanLineStructure(rawLine, state);
  }
  for (const key of OPENSCAD_VIEW_PARAM_NAMES) {
    const val = found.get(key);
    if (val) {
      return val;
    }
  }

  return undefined;
}

