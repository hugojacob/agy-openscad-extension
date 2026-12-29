// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { parseOffMesh, type ParsedMesh } from '../src/shared/offParser.ts';
import { projectWorldToScreen } from '../src/shared/spatialPins.ts';
import {
  computeDiffSolidPalette,
  computeDiffXRayPalettes,
  computeXRayPalette,
  DARK_THEME_CSS_TOKENS,
  LIGHT_THEME_CSS_TOKENS,
} from '../src/shared/viewerTheme.ts';
import {
  isPointOccludedAcrossMeshes,
  pickRayAcrossMeshes,
  Renderer3D,
  type PickableMeshCandidate,
} from '../src/webview/renderer3d.ts';
import {
  computeSvgDiffLayerPalette,
  computeUnifiedSvgViewBox,
  parseSvgViewBox,
  parseViewer2dSvgLength,
  Viewer2D,
} from '../src/webview/viewer2d.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const STYLES_CSS_PATH = join(__dirname, '..', 'src', 'webview', 'styles.css');

// ============================================================================
// Geometry Fixtures (Real ASCII OFF via parseOffMesh)
// ============================================================================

function buildBoxOff(
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number
): string {
  const verts = [
    [minX, minY, minZ],
    [maxX, minY, minZ],
    [maxX, maxY, minZ],
    [minX, maxY, minZ],
    [minX, minY, maxZ],
    [maxX, minY, maxZ],
    [maxX, maxY, maxZ],
    [minX, maxY, maxZ],
  ];
  // Outward-facing CCW faces
  const faces = [
    [0, 3, 2, 1], // -Z bottom
    [4, 5, 6, 7], // +Z top
    [0, 1, 5, 4], // -Y front
    [2, 3, 7, 6], // +Y back
    [0, 4, 7, 3], // -X left
    [1, 2, 6, 5], // +X right
  ];
  const lines = ['OFF', `${verts.length} ${faces.length} 0`];
  for (const v of verts) {
    lines.push(`${v[0]} ${v[1]} ${v[2]}`);
  }
  for (const f of faces) {
    lines.push(`4 ${f[0]} ${f[1]} ${f[2]} ${f[3]}`);
  }
  return lines.join('\n');
}

function buildBoxMesh(
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number
): ParsedMesh {
  return parseOffMesh(buildBoxOff(minX, minY, minZ, maxX, maxY, maxZ));
}

function buildEmptyMesh(): ParsedMesh {
  return {
    positions: new Float32Array(0),
    normals: new Float32Array(0),
    colors: new Float32Array(0),
    edgePositions: new Float32Array(0),
    triangleCount: 0,
    vertexCount: 0,
    bounds: {
      min: [0, 0, 0],
      max: [0, 0, 0],
      size: [0, 0, 0],
      center: [0, 0, 0],
      radius: 0,
    },
  };
}

// ============================================================================
// Instrumented WebGL2 Harness for Renderer3D (Zero Third-Party Dependencies)
// ============================================================================

interface MockShaderHandle {
  id: number;
  type: number;
}

interface MockProgramHandle {
  id: number;
  shaders: MockShaderHandle[];
}

interface MockUniformLocationHandle {
  program: MockProgramHandle;
  name: string;
}

interface MockVaoHandle {
  id: number;
}

interface MockBufferHandle {
  id: number;
}

interface RecordedDrawCall {
  program: MockProgramHandle | null;
  programKind: 'mesh' | 'line' | 'unknown';
  vao: MockVaoHandle | null;
  mode: number;
  first: number;
  count: number;
  depthMask: boolean;
  polygonOffsetFill: boolean;
  polygonOffset: [number, number] | null;
  depthTest: boolean;
  scissorTest: boolean;
  scissorBox: [number, number, number, number] | null;
  uniforms: Record<string, unknown>;
}

class MockWebGL2RenderingContext {
  public readonly VERTEX_SHADER = 0x8b31;
  public readonly FRAGMENT_SHADER = 0x8b30;
  public readonly COMPILE_STATUS = 0x8b81;
  public readonly LINK_STATUS = 0x8b82;
  public readonly COLOR_BUFFER_BIT = 0x4000;
  public readonly DEPTH_BUFFER_BIT = 0x0100;
  public readonly DEPTH_TEST = 0x0b71;
  public readonly SCISSOR_TEST = 0x0c11;
  public readonly LEQUAL = 0x0203;
  public readonly BLEND = 0x0be2;
  public readonly SRC_ALPHA = 0x0302;
  public readonly ONE_MINUS_SRC_ALPHA = 0x0303;
  public readonly POINTS = 0x0000;
  public readonly LINES = 0x0001;
  public readonly TRIANGLES = 0x0004;
  public readonly POLYGON_OFFSET_FILL = 0x8037;
  public readonly ARRAY_BUFFER = 0x8892;
  public readonly STATIC_DRAW = 0x88e4;
  public readonly FLOAT = 0x1406;

  public readonly shaderSources = new Map<MockShaderHandle, string>();
  public readonly programSources = new Map<MockProgramHandle, string[]>();
  public readonly liveVaos = new Set<MockVaoHandle>();
  public readonly liveBuffers = new Set<MockBufferHandle>();
  public readonly livePrograms = new Set<MockProgramHandle>();
  public readonly enabledCaps = new Set<number>();

  public depthMaskValue = true;
  public polygonOffsetArgs: [number, number] | null = null;
  public scissorArgs: [number, number, number, number] | null = null;
  public drawCalls: RecordedDrawCall[] = [];
  public vaoCreationCount = 0;
  public bufferDataCount = 0;

  private nextId = 1;
  private currentProgram: MockProgramHandle | null = null;
  private boundVao: MockVaoHandle | null = null;
  private readonly uniformValues = new Map<MockProgramHandle, Map<string, unknown>>();

  public clearDrawCalls(): void {
    this.drawCalls = [];
  }

  public resetCreationCounters(): void {
    this.vaoCreationCount = 0;
    this.bufferDataCount = 0;
  }

  public getMeshFragmentSource(): string {
    for (const [shader, src] of this.shaderSources.entries()) {
      if (shader.type === this.FRAGMENT_SHADER && src.includes('uXRayMode')) {
        return src;
      }
    }
    return '';
  }

  public createShader(type: number): MockShaderHandle {
    return { id: this.nextId++, type };
  }

  public shaderSource(shader: MockShaderHandle, source: string): void {
    this.shaderSources.set(shader, source);
  }

  public compileShader(_shader: MockShaderHandle): void {
    // No-op in mock
  }

  public getShaderParameter(_shader: MockShaderHandle, _pname: number): boolean {
    return true;
  }

  public getShaderInfoLog(_shader: MockShaderHandle): string {
    return '';
  }

  public deleteShader(_shader: MockShaderHandle): void {
    // Retain source in shaderSources map for post-init shader contract assertions
  }

  public createProgram(): MockProgramHandle {
    const prog: MockProgramHandle = { id: this.nextId++, shaders: [] };
    this.livePrograms.add(prog);
    this.uniformValues.set(prog, new Map());
    this.programSources.set(prog, []);
    return prog;
  }

  public attachShader(prog: MockProgramHandle, shader: MockShaderHandle): void {
    prog.shaders.push(shader);
    const src = this.shaderSources.get(shader);
    if (src) {
      this.programSources.get(prog)?.push(src);
    }
  }

  public linkProgram(_prog: MockProgramHandle): void {
    // No-op in mock
  }

  public getProgramParameter(_prog: MockProgramHandle, _pname: number): boolean {
    return true;
  }

  public getProgramInfoLog(_prog: MockProgramHandle): string {
    return '';
  }

  public deleteProgram(prog: MockProgramHandle): void {
    assert.ok(this.livePrograms.has(prog), `Program #${prog.id} already deleted or unknown`);
    this.livePrograms.delete(prog);
  }

  public getUniformLocation(
    prog: MockProgramHandle,
    name: string
  ): MockUniformLocationHandle | null {
    const sources = this.programSources.get(prog) ?? [];
    const declRe = new RegExp(`\\buniform\\s+\\w+\\s+${name}\\b`);
    if (!sources.some((s) => declRe.test(s))) {
      return null;
    }
    return { program: prog, name };
  }

  public useProgram(prog: MockProgramHandle | null): void {
    this.currentProgram = prog;
  }

  public uniform1i(loc: MockUniformLocationHandle | null, v: number): void {
    if (!loc) return;
    this.uniformValues.get(loc.program)?.set(loc.name, v);
  }

  public uniform1f(loc: MockUniformLocationHandle | null, v: number): void {
    if (!loc) return;
    this.uniformValues.get(loc.program)?.set(loc.name, v);
  }

  public uniform3f(loc: MockUniformLocationHandle | null, x: number, y: number, z: number): void {
    if (!loc) return;
    this.uniformValues.get(loc.program)?.set(loc.name, [x, y, z]);
  }

  public uniform4f(
    loc: MockUniformLocationHandle | null,
    x: number,
    y: number,
    z: number,
    w: number
  ): void {
    if (!loc) return;
    this.uniformValues.get(loc.program)?.set(loc.name, [x, y, z, w]);
  }

  public uniformMatrix4fv(
    loc: MockUniformLocationHandle | null,
    _transpose: boolean,
    val: Float32Array
  ): void {
    if (!loc) return;
    this.uniformValues.get(loc.program)?.set(loc.name, Array.from(val));
  }

  public createVertexArray(): MockVaoHandle {
    const vao: MockVaoHandle = { id: this.nextId++ };
    this.liveVaos.add(vao);
    this.vaoCreationCount++;
    return vao;
  }

  public deleteVertexArray(vao: MockVaoHandle | null): void {
    if (!vao) return;
    assert.ok(this.liveVaos.has(vao), `VAO #${vao.id} already deleted or unknown`);
    this.liveVaos.delete(vao);
  }

  public bindVertexArray(vao: MockVaoHandle | null): void {
    this.boundVao = vao;
  }

  public createBuffer(): MockBufferHandle {
    const buf: MockBufferHandle = { id: this.nextId++ };
    this.liveBuffers.add(buf);
    return buf;
  }

  public deleteBuffer(buf: MockBufferHandle | null): void {
    if (!buf) return;
    assert.ok(this.liveBuffers.has(buf), `Buffer #${buf.id} already deleted or unknown`);
    this.liveBuffers.delete(buf);
  }

  public bindBuffer(_target: number, _buf: MockBufferHandle | null): void {
    // No-op in mock
  }

  public bufferData(_target: number, _data: ArrayBufferView, _usage: number): void {
    this.bufferDataCount++;
  }

  public enableVertexAttribArray(_index: number): void {
    // No-op in mock
  }

  public vertexAttribPointer(
    _index: number,
    _size: number,
    _type: number,
    _normalized: boolean,
    _stride: number,
    _offset: number
  ): void {
    // No-op in mock
  }

  public viewport(_x: number, _y: number, _w: number, _h: number): void {
    // No-op in mock
  }

  public clearColor(_r: number, _g: number, _b: number, _a: number): void {
    // No-op in mock
  }

  public clear(_mask: number): void {
    // No-op in mock
  }

  public enable(cap: number): void {
    this.enabledCaps.add(cap);
  }

  public disable(cap: number): void {
    this.enabledCaps.delete(cap);
  }

  public depthFunc(_func: number): void {
    // No-op in mock
  }

  public depthMask(flag: boolean): void {
    this.depthMaskValue = flag;
  }

  public blendFunc(_sfactor: number, _dfactor: number): void {
    // No-op in mock
  }

  public polygonOffset(factor: number, units: number): void {
    this.polygonOffsetArgs = [factor, units];
  }

  public scissor(x: number, y: number, w: number, h: number): void {
    this.scissorArgs = [x, y, w, h];
  }

  public drawArrays(mode: number, first: number, count: number): void {
    const sources = this.currentProgram ? this.programSources.get(this.currentProgram) ?? [] : [];
    const programKind: 'mesh' | 'line' | 'unknown' = sources.some((s) => s.includes('uXRayMode'))
      ? 'mesh'
      : sources.some((s) => s.includes('uColorOverride'))
        ? 'line'
        : 'unknown';
    const rawUniforms = this.currentProgram ? this.uniformValues.get(this.currentProgram) : null;
    const uniforms: Record<string, unknown> = {};
    if (rawUniforms) {
      for (const [k, v] of rawUniforms.entries()) {
        uniforms[k] = Array.isArray(v) ? [...v] : v;
      }
    }
    this.drawCalls.push({
      program: this.currentProgram,
      programKind,
      vao: this.boundVao,
      mode,
      first,
      count,
      depthMask: this.depthMaskValue,
      polygonOffsetFill: this.enabledCaps.has(this.POLYGON_OFFSET_FILL),
      polygonOffset: this.polygonOffsetArgs ? [...this.polygonOffsetArgs] : null,
      depthTest: this.enabledCaps.has(this.DEPTH_TEST),
      scissorTest: this.enabledCaps.has(this.SCISSOR_TEST),
      scissorBox: this.scissorArgs ? [...this.scissorArgs] : null,
      uniforms,
    });
  }
}

type MockEventListener = (ev: Record<string, unknown>) => void;

class MockHTMLCanvasElement {
  public width = 800;
  public height = 600;
  public style: Record<string, string> = { cursor: 'grab' };
  private readonly gl: MockWebGL2RenderingContext;
  private readonly listeners = new Map<string, MockEventListener[]>();
  private readonly captures = new Set<number>();

  constructor(gl: MockWebGL2RenderingContext) {
    this.gl = gl;
  }

  public getContext(kind: string): MockWebGL2RenderingContext | null {
    return kind === 'webgl2' ? this.gl : null;
  }

  public getBoundingClientRect(): {
    left: number;
    top: number;
    width: number;
    height: number;
    right: number;
    bottom: number;
  } {
    return { left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600 };
  }

  public addEventListener(
    type: string,
    cb: MockEventListener,
    options?: { signal?: AbortSignal }
  ): void {
    if (options?.signal?.aborted) return;
    const list = this.listeners.get(type) ?? [];
    list.push(cb);
    this.listeners.set(type, list);
    options?.signal?.addEventListener(
      'abort',
      () => {
        const cur = this.listeners.get(type);
        if (!cur) return;
        const idx = cur.indexOf(cb);
        if (idx >= 0) cur.splice(idx, 1);
      },
      { once: true }
    );
  }

  public dispatch(type: string, event: Record<string, unknown>): void {
    for (const cb of this.listeners.get(type) ?? []) {
      cb(event);
    }
  }

  public setPointerCapture(id: number): void {
    this.captures.add(id);
  }

  public hasPointerCapture(id: number): boolean {
    return this.captures.has(id);
  }

  public releasePointerCapture(id: number): void {
    this.captures.delete(id);
  }

  public toDataURL(): string {
    return 'data:image/png;base64,AA==';
  }
}

interface Renderer3dHarness {
  gl: MockWebGL2RenderingContext;
  canvas: MockHTMLCanvasElement;
  renderer: Renderer3D;
  setBodyBg: (bg: string) => void;
  cleanup: () => void;
}

function createRenderer3dTestHarness(): Renderer3dHarness {
  const g = globalThis as unknown as Record<string, unknown>;
  const prevWindow = g.window;
  const prevDocument = g.document;
  const prevGetComputedStyle = g.getComputedStyle;

  let bodyBg = '#1e1e1e';
  g.window = { devicePixelRatio: 1 };
  g.document = { body: {} };
  g.getComputedStyle = () => ({
    backgroundColor: bodyBg,
    getPropertyValue: (prop: string) => (prop === '--vscode-editor-background' ? bodyBg : ''),
  });

  const gl = new MockWebGL2RenderingContext();
  const canvas = new MockHTMLCanvasElement(gl);
  const renderer = new Renderer3D(canvas as unknown as HTMLCanvasElement);

  const cleanup = (): void => {
    if (prevWindow === undefined) {
      delete g.window;
    } else {
      g.window = prevWindow;
    }
    if (prevDocument === undefined) {
      delete g.document;
    } else {
      g.document = prevDocument;
    }
    if (prevGetComputedStyle === undefined) {
      delete g.getComputedStyle;
    } else {
      g.getComputedStyle = prevGetComputedStyle;
    }
  };

  return {
    gl,
    canvas,
    renderer,
    setBodyBg: (bg: string) => {
      bodyBg = bg;
    },
    cleanup,
  };
}

function assertApproxArray(
  actual: unknown,
  expected: readonly number[],
  eps = 1e-5,
  label = 'array'
): void {
  assert.ok(Array.isArray(actual), `${label}: expected array, got ${String(actual)}`);
  assert.equal(actual.length, expected.length, `${label}: length mismatch`);
  for (let i = 0; i < expected.length; i++) {
    assert.ok(
      Math.abs((actual[i] as number) - expected[i]) <= eps,
      `${label}[${i}]: expected ${expected[i]}, got ${actual[i]}`
    );
  }
}

// ============================================================================
// Lightweight Pure-TS SVG / DOM Harness for Viewer2D
// ============================================================================

class MockSvgDomElement {
  public readonly localName: string;
  public readonly tagName: string;
  public readonly namespaceURI: string | null;
  public readonly attrs = new Map<string, string>();
  public readonly children: MockSvgDomElement[] = [];
  public parentNode: MockSvgDomElement | null = null;
  public style: Record<string, string> = {};
  public textContent = '';
  private readonly listeners = new Map<string, MockEventListener[]>();
  private readonly captures = new Set<number>();

  constructor(localName: string, namespaceURI: string | null = null) {
    this.localName = localName;
    this.tagName = localName;
    this.namespaceURI = namespaceURI;
  }

  public get className(): string {
    return this.attrs.get('class') ?? '';
  }

  public set className(val: string) {
    this.attrs.set('class', val);
  }

  public get attributes(): Array<{ name: string; value: string }> {
    const out: Array<{ name: string; value: string }> = [];
    for (const [name, value] of this.attrs.entries()) {
      out.push({ name, value });
    }
    return out;
  }

  public getAttribute(name: string): string | null {
    return this.attrs.has(name) ? (this.attrs.get(name) ?? null) : null;
  }

  public setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value));
  }

  public removeAttribute(name: string): void {
    this.attrs.delete(name);
  }

  public hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }

  public appendChild(child: MockSvgDomElement): MockSvgDomElement {
    if (child.parentNode) {
      child.remove();
    }
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  public replaceChildren(...nodes: MockSvgDomElement[]): void {
    for (const existing of this.children) {
      existing.parentNode = null;
    }
    this.children.length = 0;
    for (const node of nodes) {
      this.appendChild(node);
    }
  }

  public remove(): void {
    if (!this.parentNode) {
      return;
    }
    const idx = this.parentNode.children.indexOf(this);
    if (idx >= 0) {
      this.parentNode.children.splice(idx, 1);
    }
    this.parentNode = null;
  }

  public cloneNode(deep = false): MockSvgDomElement {
    const copy = new MockSvgDomElement(this.localName, this.namespaceURI);
    for (const [k, v] of this.attrs.entries()) {
      copy.attrs.set(k, v);
    }
    copy.style = { ...this.style };
    copy.textContent = this.textContent;
    if (deep) {
      for (const child of this.children) {
        copy.appendChild(child.cloneNode(true));
      }
    }
    return copy;
  }

  public matchesSimpleSelector(rawSelector: string): boolean {
    const selector = rawSelector.trim();
    if (selector === '*') {
      return true;
    }
    if (selector.startsWith('.')) {
      const cls = selector.slice(1);
      return this.className.split(/\s+/).includes(cls);
    }
    const attrExact = selector.match(/^([a-zA-Z0-9_-]*)\[([a-zA-Z0-9_:-]+)=["']([^"']*)["']\]$/);
    if (attrExact) {
      const [, tag, attrName, expectedVal] = attrExact;
      if (tag && this.localName.toLowerCase() !== tag.toLowerCase()) {
        return false;
      }
      return this.getAttribute(attrName) === expectedVal;
    }
    const attrPresence = selector.match(/^([a-zA-Z0-9_-]*)\[([a-zA-Z0-9_:-]+)\]$/);
    if (attrPresence) {
      const [, tag, attrName] = attrPresence;
      if (tag && this.localName.toLowerCase() !== tag.toLowerCase()) {
        return false;
      }
      return this.hasAttribute(attrName);
    }
    return this.localName.toLowerCase() === selector.toLowerCase();
  }

  public querySelectorAll(selectorList: string): MockSvgDomElement[] {
    const parts = selectorList
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    const out: MockSvgDomElement[] = [];
    const walk = (node: MockSvgDomElement): void => {
      for (const child of node.children) {
        if (parts.some((sel) => child.matchesSimpleSelector(sel))) {
          out.push(child);
        }
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  public querySelector(selectorList: string): MockSvgDomElement | null {
    return this.querySelectorAll(selectorList)[0] ?? null;
  }

  public removeChild(child: MockSvgDomElement): MockSvgDomElement {
    const idx = this.children.indexOf(child);
    if (idx >= 0) {
      this.children.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  public getBoundingClientRect(): { left: number; top: number; width: number; height: number } {
    if (this.localName.toLowerCase() === 'svg') {
      const vb = parseSvgViewBox(
        this.getAttribute('viewBox'),
        this.getAttribute('width'),
        this.getAttribute('height')
      );
      if (vb) {
        return { left: 0, top: 0, width: vb.width * 3.7795, height: vb.height * 3.7795 };
      }
      return { left: 0, top: 0, width: 100, height: 100 };
    }
    return { left: 0, top: 0, width: 800, height: 600 };
  }

  public addEventListener(
    type: string,
    cb: MockEventListener,
    options?: { signal?: AbortSignal }
  ): void {
    if (options?.signal?.aborted) return;
    const list = this.listeners.get(type) ?? [];
    list.push(cb);
    this.listeners.set(type, list);
    options?.signal?.addEventListener(
      'abort',
      () => {
        const cur = this.listeners.get(type);
        if (!cur) return;
        const idx = cur.indexOf(cb);
        if (idx >= 0) cur.splice(idx, 1);
      },
      { once: true }
    );
  }

  public dispatch(type: string, event: Record<string, unknown>): void {
    for (const cb of this.listeners.get(type) ?? []) {
      cb(event);
    }
  }

  public setPointerCapture(id: number): void {
    this.captures.add(id);
  }

  public hasPointerCapture(id: number): boolean {
    return this.captures.has(id);
  }

  public releasePointerCapture(id: number): void {
    this.captures.delete(id);
  }
}

function parseMockXmlToElement(xml: string): { root: MockSvgDomElement | null; error: boolean } {
  const cleaned = xml
    .replace(/<\?xml[\s\S]*?\?>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .trim();
  if (!cleaned.startsWith('<')) {
    return { root: null, error: true };
  }

  const tagRe = /<(\/?)([A-Za-z_][\w:.-]*)((?:\s+[^<>]*?)?)(\/?)>/g;
  const stack: MockSvgDomElement[] = [];
  let root: MockSvgDomElement | null = null;
  let lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(cleaned)) !== null) {
    const between = cleaned.slice(lastIndex, match.index);
    if (between.trim().length > 0 && stack.length > 0) {
      stack[stack.length - 1].textContent += between;
    }
    lastIndex = tagRe.lastIndex;

    const isClosing = match[1] === '/';
    const rawName = match[2];
    const attrSrc = match[3] ?? '';
    const isSelfClosing = match[4] === '/';
    const localName = rawName.includes(':') ? rawName.split(':')[1] : rawName;

    if (isClosing) {
      const top = stack.pop();
      if (!top || top.localName.toLowerCase() !== localName.toLowerCase()) {
        return { root: null, error: true };
      }
      continue;
    }

    const el = new MockSvgDomElement(localName, 'http://www.w3.org/2000/svg');
    const attrRe = /([A-Za-z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    let attrMatch: RegExpExecArray | null;
    while ((attrMatch = attrRe.exec(attrSrc)) !== null) {
      el.setAttribute(attrMatch[1], attrMatch[2] ?? attrMatch[3] ?? '');
    }

    if (stack.length > 0) {
      stack[stack.length - 1].appendChild(el);
    } else {
      if (root !== null) {
        return { root: null, error: true };
      }
      root = el;
    }

    if (!isSelfClosing) {
      stack.push(el);
    }
  }

  const trailing = cleaned.slice(lastIndex).trim();
  if (stack.length !== 0 || root === null || trailing.length > 0) {
    return { root: null, error: true };
  }
  return { root, error: false };
}

function serializeMockSvg(el: MockSvgDomElement): string {
  const attrs = el.attributes
    .map((a) => ` ${a.name}="${a.value.replace(/"/g, '&quot;')}"`)
    .join('');
  if (el.children.length === 0 && !el.textContent) {
    return `<${el.localName}${attrs}/>`;
  }
  const inner = el.children.map((c) => serializeMockSvg(c)).join('') + el.textContent;
  return `<${el.localName}${attrs}>${inner}</${el.localName}>`;
}

interface Viewer2dHarness {
  container: MockSvgDomElement;
  viewer: Viewer2D;
  getStage: () => MockSvgDomElement;
  setBodyBg: (bg: string) => void;
  serializeCurrentSvg: () => string;
  cleanup: () => void;
}

function createViewer2dTestHarness(): Viewer2dHarness {
  const g = globalThis as unknown as Record<string, unknown>;
  const prevDocument = g.document;
  const prevDOMParser = g.DOMParser;
  const prevXMLSerializer = g.XMLSerializer;
  const prevGetComputedStyle = g.getComputedStyle;

  let bodyBg = '#1e1e1e';

  g.document = {
    body: {},
    createElement: (tag: string) => new MockSvgDomElement(tag, null),
    createElementNS: (ns: string, tag: string) => new MockSvgDomElement(tag, ns),
    importNode: (node: MockSvgDomElement, deep: boolean) => node.cloneNode(deep),
  };

  g.DOMParser = class MockDOMParser {
    public parseFromString(str: string): {
      documentElement: MockSvgDomElement | null;
      querySelector: (sel: string) => MockSvgDomElement | null;
    } {
      const parsed = parseMockXmlToElement(str);
      if (parsed.error || !parsed.root) {
        const errEl = new MockSvgDomElement('parsererror', null);
        return {
          documentElement: errEl,
          querySelector: (sel: string) => (sel === 'parsererror' ? errEl : null),
        };
      }
      const root = parsed.root;
      return {
        documentElement: root,
        querySelector: (sel: string) =>
          root.matchesSimpleSelector(sel) ? root : root.querySelector(sel),
      };
    }
  };

  g.XMLSerializer = class MockXMLSerializer {
    public serializeToString(node: MockSvgDomElement): string {
      return serializeMockSvg(node);
    }
  };

  g.getComputedStyle = () => ({
    backgroundColor: bodyBg,
    getPropertyValue: (prop: string) => (prop === '--vscode-editor-background' ? bodyBg : ''),
  });

  const container = new MockSvgDomElement('div', null);
  const viewer = new Viewer2D(container as unknown as HTMLElement);

  const cleanup = (): void => {
    if (prevDocument === undefined) {
      delete g.document;
    } else {
      g.document = prevDocument;
    }
    if (prevDOMParser === undefined) {
      delete g.DOMParser;
    } else {
      g.DOMParser = prevDOMParser;
    }
    if (prevXMLSerializer === undefined) {
      delete g.XMLSerializer;
    } else {
      g.XMLSerializer = prevXMLSerializer;
    }
    if (prevGetComputedStyle === undefined) {
      delete g.getComputedStyle;
    } else {
      g.getComputedStyle = prevGetComputedStyle;
    }
  };

  return {
    container,
    viewer,
    getStage: () => {
      const stage = container.querySelector('.viewer2d-stage');
      assert.ok(stage, 'Expected .viewer2d-stage element inside container');
      return stage;
    },
    setBodyBg: (bg: string) => {
      bodyBg = bg;
    },
    serializeCurrentSvg: () => {
      const svg = container.querySelector('svg');
      assert.ok(svg, 'Expected rendered <svg> element');
      return serializeMockSvg(svg);
    },
    cleanup,
  };
}

// ============================================================================
// 1. Renderer3D 3-Channel Solid / X-Ray Diff, POLYGON_OFFSET_FILL & Camera
// ============================================================================

describe('Renderer3D 3-Channel Solid & Semantic X-Ray Diff Contracts', () => {
  it('MESH_FS declares required uniforms, unblocks X-Ray in Diff mode, and preserves single-mesh X-Ray alpha parity', () => {
    const h = createRenderer3dTestHarness();
    try {
      const fsSrc = h.gl.getMeshFragmentSource();
      assert.ok(fsSrc.includes('uniform float uXRayRimAlpha;'), 'MESH_FS must declare uXRayRimAlpha');
      assert.ok(
        fsSrc.includes('uniform vec4 uMeshColorOverride;'),
        'MESH_FS must declare uMeshColorOverride'
      );
      assert.ok(fsSrc.includes('uniform int uPassMode;'), 'MESH_FS must keep uPassMode');
      assert.ok(fsSrc.includes('uniform int uOverhangMode;'), 'MESH_FS must keep uOverhangMode');
      assert.ok(
        fsSrc.includes('if (uXRayMode != 0 && uOverhangMode == 0)'),
        'Stage 6 X-Ray must run in both single and diff modes (not gated on uPassMode == 0)'
      );
      assert.ok(
        fsSrc.includes('clamp(mix(uXRayAlpha, uXRayRimAlpha, fresnel), 0.05, 0.92)'),
        'Stage 6 must interpolate uXRayAlpha -> uXRayRimAlpha clamped to [0.05, 0.92]'
      );

      // Mathematical parity proof: single-mesh X-Ray matches legacy clamp(base + fresnel * 0.55, 0.14, 0.88)
      for (const isLight of [false, true]) {
        const pal = computeXRayPalette(isLight);
        for (let step = 0; step <= 20; step++) {
          const fresnel = step / 20;
          const legacyAlpha = Math.max(0.14, Math.min(0.88, pal.baseAlpha + fresnel * 0.55));
          const mixed = pal.baseAlpha + (pal.rimAlpha - pal.baseAlpha) * fresnel;
          const newAlpha = Math.max(0.05, Math.min(0.92, mixed));
          assert.ok(
            Math.abs(newAlpha - legacyAlpha) < 1e-9,
            `Single-mesh X-Ray parity mismatch at fresnel=${fresnel}`
          );
        }

        // Diff X-Ray unchanged core alpha (0.10 dark / 0.12 light) stays unclamped at fresnel=0
        const diffXRay = computeDiffXRayPalettes(isLight);
        const coreAlpha = Math.max(0.05, Math.min(0.92, diffXRay.unchanged.baseAlpha));
        assert.equal(coreAlpha, diffXRay.unchanged.baseAlpha);
        assert.ok(coreAlpha < 0.14, 'Unchanged X-Ray glass core must stay below legacy 0.14 clamp');
      }
    } finally {
      h.renderer.dispose();
      h.cleanup();
    }
  });

  it('draws 3-way solid diff in strict unchanged -> added -> removed order and swaps Dark/Light palettes with 0 mesh/edge VBO rebuilds', () => {
    const h = createRenderer3dTestHarness();
    try {
      const unchanged = buildBoxMesh(-10, -10, 0, 10, 10, 10);
      const added = buildBoxMesh(10, -5, 0, 20, 5, 10);
      const removed = buildBoxMesh(-20, -5, 0, -10, 5, 10);
      const current = buildBoxMesh(-10, -10, 0, 20, 10, 10);
      const head = buildBoxMesh(-20, -10, 0, 10, 10, 10);

      h.renderer.setShowWireframe(true);
      h.gl.clearDrawCalls();
      h.renderer.setThreeWayDiffMeshes(unchanged, added, removed, current, head, false);

      assert.equal(h.renderer.isDiffMode(), true);
      assert.equal(h.renderer.getDiffComputationMode(), 'csg3');
      assert.equal(h.renderer.getDiffFallbackReason(), null);
      assert.equal(h.renderer.getDiffDisplayMode(), 'overlay');

      const darkMeshDraws = h.gl.drawCalls.filter(
        (c) => c.programKind === 'mesh' && c.mode === h.gl.TRIANGLES
      );
      assert.equal(darkMeshDraws.length, 3, 'Expected exactly 3 solid diff mesh draws');

      const darkSolid = computeDiffSolidPalette(false);
      // 1. unchanged: slate, depthMask=true
      assert.equal(darkMeshDraws[0].depthMask, true);
      assert.equal(darkMeshDraws[0].uniforms.uPassMode, 1);
      assert.equal(darkMeshDraws[0].uniforms.uXRayMode, 0);
      assertApproxArray(darkMeshDraws[0].uniforms.uMeshColorOverride, darkSolid.unchanged);
      // 2. added: emerald, depthMask=true
      assert.equal(darkMeshDraws[1].depthMask, true);
      assertApproxArray(darkMeshDraws[1].uniforms.uMeshColorOverride, darkSolid.added);
      // 3. removed: ghost red (0.38 dark), depthMask=false
      assert.equal(darkMeshDraws[2].depthMask, false);
      assertApproxArray(darkMeshDraws[2].uniforms.uMeshColorOverride, darkSolid.removed);
      assert.equal(h.gl.depthMaskValue, true, 'depthMask must be restored to true after render()');

      // Record VAO handles of all 3 mesh channels & all 3 edge channels
      const darkEdgeDraws = h.gl.drawCalls.filter(
        (c) =>
          c.programKind === 'line' &&
          c.mode === h.gl.LINES &&
          Array.isArray(c.uniforms.uColorOverride) &&
          (c.uniforms.uColorOverride as number[])[3] > 0
      );
      assert.equal(darkEdgeDraws.length, 3, 'Expected 3 per-channel diff edge draws');
      assertApproxArray(darkEdgeDraws[0].uniforms.uColorOverride, [...darkSolid.unchangedEdge, 0.72]);
      assertApproxArray(darkEdgeDraws[1].uniforms.uColorOverride, [...darkSolid.removedEdge, 0.58]);
      assertApproxArray(darkEdgeDraws[2].uniforms.uColorOverride, [...darkSolid.addedEdge, 0.8]);

      const meshVaosBefore = darkMeshDraws.map((d) => d.vao);
      const edgeVaosBefore = darkEdgeDraws.map((d) => d.vao);

      // Switch to Light theme via setLightTheme(true) AND refreshThemeColors()
      h.gl.clearDrawCalls();
      h.renderer.setLightTheme(true);
      const lightMeshDraws = h.gl.drawCalls.filter(
        (c) => c.programKind === 'mesh' && c.mode === h.gl.TRIANGLES
      );
      const lightEdgeDraws = h.gl.drawCalls.filter(
        (c) =>
          c.programKind === 'line' &&
          c.mode === h.gl.LINES &&
          Array.isArray(c.uniforms.uColorOverride) &&
          (c.uniforms.uColorOverride as number[])[3] > 0
      );
      const lightSolid = computeDiffSolidPalette(true);
      assert.equal(lightMeshDraws.length, 3);
      assertApproxArray(lightMeshDraws[0].uniforms.uMeshColorOverride, lightSolid.unchanged);
      assertApproxArray(lightMeshDraws[1].uniforms.uMeshColorOverride, lightSolid.added);
      assertApproxArray(lightMeshDraws[2].uniforms.uMeshColorOverride, lightSolid.removed);
      assertApproxArray(lightEdgeDraws[0].uniforms.uColorOverride, [...lightSolid.unchangedEdge, 0.72]);
      assertApproxArray(lightEdgeDraws[1].uniforms.uColorOverride, [...lightSolid.removedEdge, 0.58]);
      assertApproxArray(lightEdgeDraws[2].uniforms.uColorOverride, [...lightSolid.addedEdge, 0.8]);

      // Zero mesh / edge VAO rebuilds across theme swap!
      assert.deepEqual(
        lightMeshDraws.map((d) => d.vao),
        meshVaosBefore,
        'Mesh VAOs must NOT rebuild on Dark -> Light theme switch'
      );
      assert.deepEqual(
        lightEdgeDraws.map((d) => d.vao),
        edgeVaosBefore,
        'Diff edge VAOs must NOT rebuild on Dark -> Light theme switch'
      );

      // Switch back via DOM refreshThemeColors()
      h.setBodyBg('#1e1e1e');
      h.gl.clearDrawCalls();
      h.renderer.refreshThemeColors();
      const restoredDarkDraws = h.gl.drawCalls.filter(
        (c) => c.programKind === 'mesh' && c.mode === h.gl.TRIANGLES
      );
      assertApproxArray(restoredDarkDraws[2].uniforms.uMeshColorOverride, darkSolid.removed);
      assert.deepEqual(
        restoredDarkDraws.map((d) => d.vao),
        meshVaosBefore
      );
    } finally {
      h.renderer.dispose();
      h.cleanup();
    }
  });

  it('supports 3-way & 2-mesh semantic Fresnel X-Ray Diff (Dark & Light) and reports isXRayActive() === true in all modes', () => {
    const h = createRenderer3dTestHarness();
    try {
      const unchanged = buildBoxMesh(-10, -10, 0, 10, 10, 10);
      const added = buildBoxMesh(10, -5, 0, 20, 5, 10);
      const removed = buildBoxMesh(-20, -5, 0, -10, 5, 10);
      const current = buildBoxMesh(-10, -10, 0, 20, 10, 10);
      const head = buildBoxMesh(-20, -10, 0, 10, 10, 10);

      // 1. Single-mesh X-Ray
      h.renderer.setMesh(current, false);
      assert.equal(h.renderer.isXRayActive(), false);
      h.gl.clearDrawCalls();
      h.renderer.setXRayMode(true);
      assert.equal(h.renderer.isXRayActive(), true);
      const singleXRayDraws = h.gl.drawCalls.filter(
        (c) => c.programKind === 'mesh' && c.mode === h.gl.TRIANGLES
      );
      assert.equal(singleXRayDraws.length, 1);
      const singlePalDark = computeXRayPalette(false);
      assert.equal(singleXRayDraws[0].uniforms.uPassMode, 0);
      assert.equal(singleXRayDraws[0].uniforms.uXRayMode, 1);
      assert.equal(singleXRayDraws[0].depthMask, false);
      assertApproxArray(singleXRayDraws[0].uniforms.uMeshColorOverride, [0, 0, 0, 0]);
      assertApproxArray(singleXRayDraws[0].uniforms.uXRayRimColor, singlePalDark.rimColor);
      assert.equal(singleXRayDraws[0].uniforms.uXRayAlpha, singlePalDark.baseAlpha);
      assert.equal(singleXRayDraws[0].uniforms.uXRayRimAlpha, singlePalDark.rimAlpha);

      // 2. 3-Way CSG X-Ray Diff (Dark, then Light)
      h.gl.clearDrawCalls();
      h.renderer.setThreeWayDiffMeshes(unchanged, added, removed, current, head, false);
      assert.equal(h.renderer.isXRayActive(), true, 'isXRayActive() must be true in 3-way diff mode');
      for (const isLight of [false, true]) {
        if (isLight) {
          h.gl.clearDrawCalls();
          h.renderer.setLightTheme(true);
        }
        const draws = h.gl.drawCalls.filter(
          (c) => c.programKind === 'mesh' && c.mode === h.gl.TRIANGLES
        );
        assert.equal(draws.length, 3);
        const pal = computeDiffXRayPalettes(isLight);
        const solid = computeDiffSolidPalette(isLight);
        const expectedOrder = [
          { solid: solid.unchanged, xray: pal.unchanged },
          { solid: solid.removed, xray: pal.removed },
          { solid: solid.added, xray: pal.added },
        ];
        for (let i = 0; i < 3; i++) {
          assert.equal(draws[i].uniforms.uXRayMode, 1);
          assert.equal(draws[i].uniforms.uOverhangMode, 0);
          assert.equal(draws[i].uniforms.uPassMode, 1);
          assert.equal(draws[i].depthMask, false);
          assert.equal(draws[i].polygonOffsetFill, false);
          assertApproxArray(draws[i].uniforms.uMeshColorOverride, expectedOrder[i].solid);
          assertApproxArray(draws[i].uniforms.uXRayRimColor, expectedOrder[i].xray.rimColor);
          assert.equal(draws[i].uniforms.uXRayAlpha, expectedOrder[i].xray.baseAlpha);
          assert.equal(draws[i].uniforms.uXRayRimAlpha, expectedOrder[i].xray.rimAlpha);
        }
        assert.equal(h.gl.depthMaskValue, true);
      }

      // 3. 2-Mesh Overlay X-Ray Diff
      h.renderer.setLightTheme(false);
      h.gl.clearDrawCalls();
      h.renderer.setDiffMeshes(current, head, false, 'overlay');
      assert.equal(h.renderer.isXRayActive(), true, 'isXRayActive() must be true in 2-mesh diff mode');
      const overlayXRayDraws = h.gl.drawCalls.filter(
        (c) => c.programKind === 'mesh' && c.mode === h.gl.TRIANGLES
      );
      assert.equal(overlayXRayDraws.length, 2);
      const darkXRay = computeDiffXRayPalettes(false);
      // Draw order: head (removed) -> current (added)
      assertApproxArray(overlayXRayDraws[0].uniforms.uXRayRimColor, darkXRay.removed.rimColor);
      assert.equal(overlayXRayDraws[0].uniforms.uXRayAlpha, darkXRay.removed.baseAlpha);
      assert.equal(overlayXRayDraws[0].uniforms.uXRayRimAlpha, darkXRay.removed.rimAlpha);
      assert.equal(overlayXRayDraws[0].depthMask, false);
      assertApproxArray(overlayXRayDraws[1].uniforms.uXRayRimColor, darkXRay.added.rimColor);
      assert.equal(overlayXRayDraws[1].uniforms.uXRayAlpha, darkXRay.added.baseAlpha);
      assert.equal(overlayXRayDraws[1].uniforms.uXRayRimAlpha, darkXRay.added.rimAlpha);
      assert.equal(overlayXRayDraws[1].depthMask, false);
      assert.equal(h.gl.depthMaskValue, true);
    } finally {
      h.renderer.dispose();
      h.cleanup();
    }
  });

  it('enforces strictly monotonic POLYGON_OFFSET_FILL depth tiers and zero state leak across all mode/wireframe/X-Ray combinations', () => {
    const h = createRenderer3dTestHarness();
    try {
      const unchanged = buildBoxMesh(-10, -10, 0, 10, 10, 10);
      const added = buildBoxMesh(10, -5, 0, 20, 5, 10);
      const removed = buildBoxMesh(-20, -5, 0, -10, 5, 10);
      const current = buildBoxMesh(-10, -10, 0, 20, 10, 10);
      const head = buildBoxMesh(-20, -10, 0, 10, 10, 10);

      const setups: Array<{ name: string; load: () => void }> = [
        { name: 'single', load: () => h.renderer.setMesh(current, false) },
        { name: 'overlay2', load: () => h.renderer.setDiffMeshes(current, head, false, 'overlay') },
        {
          name: 'csg3-full',
          load: () => h.renderer.setThreeWayDiffMeshes(unchanged, added, removed, current, head, false),
        },
        {
          name: 'csg3-no-removed',
          load: () => h.renderer.setThreeWayDiffMeshes(unchanged, added, null, current, head, false),
        },
        {
          name: 'csg3-only-removed',
          load: () => h.renderer.setThreeWayDiffMeshes(null, null, removed, current, head, false),
        },
      ];

      for (const setup of setups) {
        setup.load();
        for (const wireframe of [false, true]) {
          for (const xray of [false, true]) {
            h.renderer.setShowWireframe(wireframe);
            h.renderer.setXRayMode(xray);
            h.gl.clearDrawCalls();
            h.renderer.render();

            assert.equal(
              h.gl.enabledCaps.has(h.gl.POLYGON_OFFSET_FILL),
              false,
              `POLYGON_OFFSET_FILL leaked after render in ${setup.name} wireframe=${wireframe} xray=${xray}`
            );
            assert.equal(
              h.gl.depthMaskValue,
              true,
              `depthMask leaked false after render in ${setup.name} wireframe=${wireframe} xray=${xray}`
            );

            // Every GL_LINES edge draw must execute with POLYGON_OFFSET_FILL disabled
            const edgeDraws = h.gl.drawCalls.filter(
              (c) =>
                c.programKind === 'line' &&
                c.mode === h.gl.LINES &&
                Array.isArray(c.uniforms.uColorOverride) &&
                (c.uniforms.uColorOverride as number[])[3] > 0
            );
            for (const edgeDraw of edgeDraws) {
              assert.equal(
                edgeDraw.polygonOffsetFill,
                false,
                `Edge draw in ${setup.name} ran with POLYGON_OFFSET_FILL still enabled`
              );
            }

            // Monotonic offset check on solid 3-way full diff
            if (setup.name === 'csg3-full' && !xray) {
              const meshDraws = h.gl.drawCalls.filter(
                (c) => c.programKind === 'mesh' && c.mode === h.gl.TRIANGLES
              );
              assert.equal(meshDraws.length, 3);
              if (wireframe) {
                assert.equal(meshDraws[0].polygonOffsetFill, true);
                assert.deepEqual(meshDraws[0].polygonOffset, [2.0, 2.0]);
                assert.equal(meshDraws[1].polygonOffsetFill, true);
                assert.deepEqual(meshDraws[1].polygonOffset, [1.5, 1.5]);
                assert.equal(meshDraws[2].polygonOffsetFill, true);
                assert.deepEqual(meshDraws[2].polygonOffset, [1.0, 1.0]);
              } else {
                assert.equal(meshDraws[0].polygonOffsetFill, true);
                assert.deepEqual(meshDraws[0].polygonOffset, [1.0, 1.0]);
                assert.equal(meshDraws[1].polygonOffsetFill, true);
                assert.deepEqual(meshDraws[1].polygonOffset, [0.5, 0.5]);
                assert.equal(meshDraws[2].polygonOffsetFill, false);
              }
            }

            // Monotonic offset check on solid 2-mesh overlay
            if (setup.name === 'overlay2' && !xray) {
              const meshDraws = h.gl.drawCalls.filter(
                (c) => c.programKind === 'mesh' && c.mode === h.gl.TRIANGLES
              );
              assert.equal(meshDraws.length, 2);
              if (wireframe) {
                assert.deepEqual(meshDraws[0].polygonOffset, [2.0, 2.0]);
                assert.deepEqual(meshDraws[1].polygonOffset, [1.0, 1.0]);
              } else {
                assert.deepEqual(meshDraws[0].polygonOffset, [1.0, 1.0]);
                assert.equal(meshDraws[1].polygonOffsetFill, false);
              }
            }
          }
        }
      }
    } finally {
      h.renderer.dispose();
      h.cleanup();
    }
  });

  it('handles layer visibility (0 VBO realloc), display mode round-trips, fallbacks, empty channels & 0 GPU leaks on dispose()', () => {
    const h = createRenderer3dTestHarness();
    try {
      const unchanged = buildBoxMesh(-10, -10, 0, 10, 10, 10);
      const added = buildBoxMesh(10, -5, 0, 20, 5, 10);
      const removed = buildBoxMesh(-20, -5, 0, -10, 5, 10);
      const current = buildBoxMesh(-10, -10, 0, 20, 10, 10);
      const head = buildBoxMesh(-20, -10, 0, 10, 10, 10);

      // Defensive copy from getDiffLayerVisibility()
      const initialVis = h.renderer.getDiffLayerVisibility();
      assert.deepEqual(initialVis, { unchanged: true, added: true, removed: true });
      initialVis.unchanged = false;
      assert.equal(h.renderer.getDiffLayerVisibility().unchanged, true);

      h.renderer.setShowWireframe(true);
      h.renderer.setThreeWayDiffMeshes(unchanged, added, removed, current, head, false);

      // Toggle layers with 0 VAO allocations
      h.gl.resetCreationCounters();
      h.gl.clearDrawCalls();
      h.renderer.setDiffLayerVisibility({ unchanged: false });
      assert.equal(h.gl.vaoCreationCount, 0, 'Visibility toggle must not allocate VAOs');
      assert.equal(
        h.gl.drawCalls.filter((c) => c.programKind === 'mesh' && c.mode === h.gl.TRIANGLES).length,
        2
      );
      assert.equal(
        h.gl.drawCalls.filter(
          (c) =>
            c.programKind === 'line' &&
            c.mode === h.gl.LINES &&
            Array.isArray(c.uniforms.uColorOverride) &&
            (c.uniforms.uColorOverride as number[])[3] > 0
        ).length,
        2
      );

      // Hide all 3 channels -> 0 mesh draws & 0 edge draws
      h.gl.clearDrawCalls();
      h.renderer.setDiffLayerVisibility({ added: false, removed: false });
      assert.equal(
        h.gl.drawCalls.filter((c) => c.programKind === 'mesh' && c.mode === h.gl.TRIANGLES).length,
        0
      );

      // Restore all visible & round-trip display modes ('current' -> 'head' -> 'overlay')
      h.renderer.setDiffLayerVisibility({ unchanged: true, added: true, removed: true });
      for (const preset of ['current', 'head'] as const) {
        h.gl.clearDrawCalls();
        h.renderer.setDiffDisplayMode(preset);
        assert.equal(h.renderer.getDiffDisplayMode(), preset);
        const draws = h.gl.drawCalls.filter(
          (c) => c.programKind === 'mesh' && c.mode === h.gl.TRIANGLES
        );
        assert.equal(draws.length, 1);
        assert.equal(draws[0].uniforms.uPassMode, 0);
        assertApproxArray(draws[0].uniforms.uMeshColorOverride, [0, 0, 0, 0]);
      }
      h.gl.clearDrawCalls();
      h.renderer.setDiffDisplayMode('overlay');
      assert.equal(h.renderer.getDiffComputationMode(), 'csg3');
      assert.equal(
        h.gl.drawCalls.filter((c) => c.programKind === 'mesh' && c.mode === h.gl.TRIANGLES).length,
        3
      );

      // Empty 0-triangle channels stay in csg3 and skip empty mesh uploads
      h.gl.clearDrawCalls();
      h.renderer.setThreeWayDiffMeshes(buildEmptyMesh(), added, buildEmptyMesh(), current, head, true);
      assert.equal(h.renderer.getDiffComputationMode(), 'csg3');
      assert.equal(
        h.gl.drawCalls.filter((c) => c.programKind === 'mesh' && c.mode === h.gl.TRIANGLES).length,
        1
      );

      // Explicit fallbackReason forces overlay mode
      h.gl.clearDrawCalls();
      h.renderer.setThreeWayDiffMeshes(
        unchanged,
        added,
        removed,
        current,
        head,
        true,
        'non_manifold'
      );
      assert.equal(h.renderer.getDiffComputationMode(), 'overlay');
      assert.equal(h.renderer.getDiffFallbackReason(), 'non_manifold');
      assert.equal(
        h.gl.drawCalls.filter((c) => c.programKind === 'mesh' && c.mode === h.gl.TRIANGLES).length,
        2
      );

      // All-null 3-way channels falls back cleanly to overlay mode
      h.renderer.setThreeWayDiffMeshes(null, null, null, current, head, true);
      assert.equal(h.renderer.getDiffComputationMode(), 'overlay');
      assert.equal(h.renderer.getDiffFallbackReason(), null);

      // Backward-compatible setDiffMeshes preserves layer visibility
      h.renderer.setDiffLayerVisibility({ removed: false });
      h.renderer.setDiffMeshes(current, head, true, 'overlay');
      assert.deepEqual(h.renderer.getDiffLayerVisibility(), {
        unchanged: true,
        added: true,
        removed: false,
      });

      // Bounded live resources across repeated updates and 0 leaks after dispose()
      for (let i = 0; i < 5; i++) {
        h.renderer.setThreeWayDiffMeshes(unchanged, added, removed, current, head, true);
      }
      assert.ok(h.gl.liveVaos.size <= 10, `Unexpected VAO growth: ${h.gl.liveVaos.size}`);
      h.renderer.clearDiffMode();
      assert.equal(h.renderer.isDiffMode(), false);
      assert.deepEqual(h.renderer.getDiffLayerVisibility(), {
        unchanged: true,
        added: true,
        removed: true,
      });

      h.renderer.dispose();
      assert.equal(h.gl.liveVaos.size, 0, 'Leaked WebGL VAOs after dispose()');
      assert.equal(h.gl.liveBuffers.size, 0, 'Leaked WebGL buffers after dispose()');
      assert.equal(h.gl.livePrograms.size, 0, 'Leaked WebGL programs after dispose()');
    } finally {
      h.cleanup();
    }
  });

  it('preserves user orbit camera for <= 2.5x updates and auto-reframes preserving orientation on > 2.5x scale/shift', () => {
    const h = createRenderer3dTestHarness();
    try {
      const box10 = buildBoxMesh(-5, -5, 0, 5, 5, 10);
      const box15 = buildBoxMesh(-7.5, -5, 0, 7.5, 5, 10);
      const box60 = buildBoxMesh(-30, -30, 0, 30, 30, 60);
      const shiftedBox = buildBoxMesh(100, -5, 0, 110, 5, 10);

      h.renderer.setMesh(box10, false);

      // Simulate user orbiting to a custom camera angle via pointer drag
      h.canvas.dispatch('pointerdown', { button: 0, clientX: 400, clientY: 300, pointerId: 1 });
      h.canvas.dispatch('pointermove', {
        button: 0,
        clientX: 465,
        clientY: 255,
        shiftKey: false,
        pointerId: 1,
      });
      h.canvas.dispatch('pointerup', { button: 0, clientX: 465, clientY: 255, pointerId: 1 });

      const posAfterOrbit = [...h.renderer.getCameraPosition()];
      const poseAfterOrbit = h.renderer.getCameraPoseSummary();

      // Update within <= 2.5x -> exact camera position & pose preserved
      h.renderer.setMesh(box15, true);
      assertApproxArray(h.renderer.getCameraPosition(), posAfterOrbit, 1e-6, '<=2.5x setMesh cam');

      // Same-scale 3-way diff update -> camera still untouched
      h.renderer.setThreeWayDiffMeshes(box10, box15, null, box15, box10, true);
      assertApproxArray(
        h.renderer.getCameraPosition(),
        posAfterOrbit,
        1e-6,
        '<=2.5x setThreeWayDiffMeshes cam'
      );

      // > 2.5x scale jump -> reframes distance/target while preserving orientation
      h.renderer.setMesh(box60, true);
      const poseAfterScale = h.renderer.getCameraPoseSummary();
      const posAfterScale = h.renderer.getCameraPosition();
      assert.equal(poseAfterScale.azimuthDeg, poseAfterOrbit.azimuthDeg);
      assert.equal(poseAfterScale.elevationDeg, poseAfterOrbit.elevationDeg);
      assert.ok(
        Math.hypot(
          posAfterScale[0] - posAfterOrbit[0],
          posAfterScale[1] - posAfterOrbit[1],
          posAfterScale[2] - posAfterOrbit[2]
        ) > 20,
        'Expected camera distance to reframe on 6x scale increase'
      );

      // > 2.5x centroid shift -> reframes target while preserving orientation
      h.renderer.setMesh(box10, false);
      h.canvas.dispatch('pointerdown', { button: 0, clientX: 400, clientY: 300, pointerId: 2 });
      h.canvas.dispatch('pointermove', {
        button: 0,
        clientX: 440,
        clientY: 270,
        shiftKey: false,
        pointerId: 2,
      });
      h.canvas.dispatch('pointerup', { button: 0, clientX: 440, clientY: 270, pointerId: 2 });
      const poseBeforeShift = h.renderer.getCameraPoseSummary();
      const posBeforeShift = h.renderer.getCameraPosition();

      h.renderer.setMesh(shiftedBox, true);
      const poseAfterShift = h.renderer.getCameraPoseSummary();
      const posAfterShift = h.renderer.getCameraPosition();
      assert.equal(poseAfterShift.azimuthDeg, poseBeforeShift.azimuthDeg);
      assert.equal(poseAfterShift.elevationDeg, poseBeforeShift.elevationDeg);
      assert.ok(posAfterShift[0] > posBeforeShift[0] + 50, 'Expected camera target to track shifted box');
    } finally {
      h.renderer.dispose();
      h.cleanup();
    }
  });
});

// ============================================================================
// 2. Multi-Mesh Surface Picking & Occlusion (Including X-Ray Interior Bypass)
// ============================================================================

describe('Multi-Mesh Surface Picker & Occlusion Contracts', () => {
  it('pickRayAcrossMeshes attributes diffRole, resolves coplanar ties, flips inward normals, and prefers delta behind unchanged glass in X-Ray', () => {
    const outerUnchanged = buildBoxMesh(-10, -10, -10, 10, 10, 10);
    const innerRemoved = buildBoxMesh(-4, -4, -4, 4, 4, 4);
    const innerAdded = buildBoxMesh(-2, -2, -2, 2, 2, 2);

    const ray = { origin: [0, -30, 0] as [number, number, number], direction: [0, 1, 0] as [number, number, number] };

    // Single mode: diffRole omitted (undefined) and normal points toward ray origin (-Y)
    const singleHit = pickRayAcrossMeshes(ray, [{ mesh: outerUnchanged }], false);
    assert.ok(singleHit);
    assert.equal('diffRole' in singleHit, false);
    assert.equal(singleHit.diffRole, undefined);
    assert.ok(singleHit.normal[1] < -0.99, `Expected camera-facing -Y normal, got ${singleHit.normal}`);

    // 3-way Solid mode: outer unchanged wall at y=-10 wins over interior removed at y=-4
    const candidates: PickableMeshCandidate[] = [
      { mesh: innerAdded, diffRole: 'added' },
      { mesh: innerRemoved, diffRole: 'removed' },
      { mesh: outerUnchanged, diffRole: 'unchanged' },
    ];
    const solidHit = pickRayAcrossMeshes(ray, candidates, false);
    assert.ok(solidHit);
    assert.equal(solidHit.diffRole, 'unchanged');
    assert.ok(Math.abs(solidHit.point[1] - -10) < 1e-4);

    // 3-way X-Ray mode (preferDeltaOverUnchanged = true): pierces outer unchanged glass to hit nearest delta (removed at y=-4 ahead of added at y=-2)
    const xrayHit = pickRayAcrossMeshes(ray, candidates, true);
    assert.ok(xrayHit);
    assert.equal(xrayHit.diffRole, 'removed');
    assert.ok(Math.abs(xrayHit.point[1] - -4) < 1e-4);

    // X-Ray fallback: ray hitting only outer unchanged (x=8, outside inner boxes) cleanly picks unchanged
    const edgeRay = { origin: [8, -30, 0] as [number, number, number], direction: [0, 1, 0] as [number, number, number] };
    const xrayFallbackHit = pickRayAcrossMeshes(edgeRay, candidates, true);
    assert.ok(xrayFallbackHit);
    assert.equal(xrayFallbackHit.diffRole, 'unchanged');

    // Coplanar tie-breaking: identical boxes -> added beats removed beats unchanged
    const boxA = buildBoxMesh(-5, -5, -5, 5, 5, 5);
    const boxB = buildBoxMesh(-5, -5, -5, 5, 5, 5);
    const boxC = buildBoxMesh(-5, -5, -5, 5, 5, 5);
    const tieHit = pickRayAcrossMeshes(
      ray,
      [
        { mesh: boxC, diffRole: 'unchanged' },
        { mesh: boxB, diffRole: 'removed' },
        { mesh: boxA, diffRole: 'added' },
      ],
      false
    );
    assert.ok(tieHit);
    assert.equal(tieHit.diffRole, 'added');
  });

  it('Renderer3D.pickSurface handles 3 separated diff channels, hidden layer skip, X-Ray interior picking, 2-mesh overlay, and preset modes', () => {
    const h = createRenderer3dTestHarness();
    try {
      const unchanged = buildBoxMesh(-30, -5, -5, -20, 5, 5);
      const added = buildBoxMesh(-5, -5, -5, 5, 5, 5);
      const removed = buildBoxMesh(20, -5, -5, 30, 5, 5);
      const current = buildBoxMesh(-30, -5, -5, 5, 5, 5);
      const head = buildBoxMesh(-30, -5, -5, 30, 5, 5);

      h.renderer.setThreeWayDiffMeshes(unchanged, added, removed, current, head, false);
      h.renderer.setCameraPreset('front');

      const pickWorldPoint = (worldPt: [number, number, number]) => {
        const vp = h.renderer.getViewProjectionMatrix();
        const size = h.renderer.getViewportCssSize();
        const proj = projectWorldToScreen(worldPt, vp, size.width, size.height);
        assert.equal(proj.inView, true, `Expected point ${worldPt} to project in view`);
        return h.renderer.pickSurface(proj.x, proj.y);
      };

      const hitUnchanged = pickWorldPoint([-25, -5, 0]);
      const hitAdded = pickWorldPoint([0, -5, 0]);
      const hitRemoved = pickWorldPoint([25, -5, 0]);
      assert.equal(hitUnchanged?.diffRole, 'unchanged');
      assert.equal(hitAdded?.diffRole, 'added');
      assert.equal(hitRemoved?.diffRole, 'removed');

      // Stacked: outer unchanged shell in front of interior removed cavity
      const shell = buildBoxMesh(-10, -10, -10, 10, 10, 10);
      const cavity = buildBoxMesh(-4, -4, -4, 4, 4, 4);
      h.renderer.setThreeWayDiffMeshes(shell, null, cavity, shell, shell, false);
      h.renderer.setCameraPreset('front');

      // Solid mode picks outer unchanged shell
      assert.equal(pickWorldPoint([0, -10, 0])?.diffRole, 'unchanged');

      // X-Ray mode pierces unchanged glass to pick interior removed cavity
      h.renderer.setXRayMode(true);
      assert.equal(pickWorldPoint([0, -4, 0])?.diffRole, 'removed');

      // Solid mode + hiding unchanged layer picks interior removed cavity directly
      h.renderer.setXRayMode(false);
      h.renderer.setDiffLayerVisibility({ unchanged: false });
      assert.equal(pickWorldPoint([0, -4, 0])?.diffRole, 'removed');

      // Hiding all layers returns null
      h.renderer.setDiffLayerVisibility({ unchanged: false, added: false, removed: false });
      assert.equal(pickWorldPoint([0, -4, 0]), null);

      // 'current' / 'head' presets omit diffRole
      h.renderer.setDiffLayerVisibility({ unchanged: true, added: true, removed: true });
      h.renderer.setDiffDisplayMode('current');
      const currentPresetHit = pickWorldPoint([0, -10, 0]);
      assert.ok(currentPresetHit);
      assert.equal(currentPresetHit.diffRole, undefined);

      // 2-mesh overlay: coplanar current/head -> added; exposed head -> removed
      h.renderer.setDiffMeshes(
        buildBoxMesh(-10, -5, -5, 0, 5, 5),
        buildBoxMesh(-10, -5, -5, 10, 5, 5),
        false,
        'overlay'
      );
      h.renderer.setCameraPreset('front');
      assert.equal(pickWorldPoint([-5, -5, 0])?.diffRole, 'added');
      assert.equal(pickWorldPoint([5, -5, 0])?.diffRole, 'removed');
    } finally {
      h.renderer.dispose();
      h.cleanup();
    }
  });

  it('Renderer3D.isPointOccluded checks all visible diff channels, un-occludes when hiding blocker, bypasses occlusion in X-Ray, and avoids coplanar false occlusion', () => {
    const h = createRenderer3dTestHarness();
    try {
      const roof = buildBoxMesh(-10, -10, 9, 10, 10, 11);
      const floor = buildBoxMesh(-10, -10, -1, 10, 10, 1);
      const combined = buildBoxMesh(-10, -10, -1, 10, 10, 11);

      // 3-way diff: roof = unchanged, floor = added
      h.renderer.setThreeWayDiffMeshes(roof, floor, null, combined, roof, false);
      h.renderer.setCameraPreset('top');

      const floorPt: [number, number, number] = [0, 0, 1];
      const upNormal: [number, number, number] = [0, 0, 1];
      const downNormal: [number, number, number] = [0, 0, -1];

      for (const proj of ['perspective', 'orthographic'] as const) {
        h.renderer.setProjection(proj);
        h.renderer.setXRayMode(false);
        h.renderer.setDiffLayerVisibility({ unchanged: true, added: true, removed: true });

        // Roof occludes floor in solid mode
        assert.equal(
          h.renderer.isPointOccluded(floorPt, upNormal, true),
          true,
          `Floor should be occluded by roof in ${proj} solid mode`
        );
        // Back-face fast path
        assert.equal(h.renderer.isPointOccluded(floorPt, downNormal, false), true);
        // Top of roof is unobstructed
        assert.equal(h.renderer.isPointOccluded([0, 0, 11], upNormal, true), false);

        // Hiding occluding unchanged roof un-occludes floor in solid mode
        h.renderer.setDiffLayerVisibility({ unchanged: false });
        assert.equal(h.renderer.isPointOccluded(floorPt, upNormal, true), false);

        // Re-show roof and enable X-Ray -> default bypassInXRay=true returns false
        h.renderer.setDiffLayerVisibility({ unchanged: true });
        h.renderer.setXRayMode(true);
        assert.equal(
          h.renderer.isPointOccluded(floorPt, upNormal, true),
          false,
          `X-Ray mode must bypass occlusion in ${proj} diff mode`
        );
        assert.equal(
          h.renderer.isPointOccluded(floorPt, downNormal, true),
          false,
          `X-Ray mode must bypass back-face occlusion in ${proj} diff mode`
        );
        // Explicit bypassInXRay=false still enforces strict solid occlusion
        assert.equal(h.renderer.isPointOccluded(floorPt, upNormal, true, false), true);
      }

      // Single-mesh X-Ray bypass
      h.renderer.setMesh(roof, false);
      h.renderer.setCameraPreset('top');
      h.renderer.setXRayMode(false);
      assert.equal(h.renderer.isPointOccluded([0, 0, 9], downNormal, true), true);
      h.renderer.setXRayMode(true);
      assert.equal(h.renderer.isPointOccluded([0, 0, 9], downNormal, true), false);

      // Coplanar 2-mesh overlay does NOT false-occlude surface pin on shared face
      h.renderer.setXRayMode(false);
      const box1 = buildBoxMesh(-10, -10, 0, 10, 10, 10);
      const box2 = buildBoxMesh(-10, -10, 0, 10, 10, 10);
      h.renderer.setDiffMeshes(box1, box2, false, 'overlay');
      h.renderer.setCameraPreset('top');
      assert.equal(
        h.renderer.isPointOccluded([0, 0, 10], upNormal, true),
        false,
        'Coplanar partner mesh must not self-occlude a pin on the shared top face'
      );

      // Pure helper direct check
      assert.equal(
        isPointOccludedAcrossMeshes(
          floorPt,
          upNormal,
          [0, 0, 50],
          [{ mesh: roof, diffRole: 'unchanged' }],
          'perspective',
          [0, 0, 5],
          true,
          false
        ),
        true
      );
      assert.equal(
        isPointOccludedAcrossMeshes(
          floorPt,
          upNormal,
          [0, 0, 50],
          [{ mesh: roof, diffRole: 'unchanged' }],
          'perspective',
          [0, 0, 5],
          true,
          true
        ),
        false
      );
    } finally {
      h.renderer.dispose();
      h.cleanup();
    }
  });
});

// ============================================================================
// 3. Viewer2D 2D SVG Diff Composition, Styling, Pan/Zoom & XSS Sanitization
// ============================================================================

describe('Viewer2D 2D SVG Diff Contracts', () => {
  it('parses OpenSCAD viewBoxes, computes exact union viewBox, and provides calibrated Dark/Light palettes', () => {
    assert.deepEqual(parseViewer2dSvgLength('22mm'), { value: 22, unit: 'mm' });
    assert.deepEqual(parseViewer2dSvgLength('10.5px'), { value: 10.5, unit: 'px' });
    assert.equal(parseViewer2dSvgLength('0mm'), null);
    assert.equal(parseViewer2dSvgLength('invalid'), null);

    // Exact OpenSCAD 2026.11-RC1 SVG viewBox values
    const vbUnchanged = parseSvgViewBox('9 -6 12 7', '12mm', '7mm');
    const vbAdded = parseSvgViewBox('9 -6 22 12', '22mm', '12mm');
    const vbRemoved = parseSvgViewBox('-1 -11 22 12', '22mm', '12mm');
    assert.deepEqual(computeUnifiedSvgViewBox([vbUnchanged, vbAdded, vbRemoved]), {
      minX: -1,
      minY: -11,
      width: 32,
      height: 17,
      unit: 'mm',
    });

    // Comma-separated viewBox & width/height fallback
    assert.deepEqual(parseSvgViewBox('0, 0, 40, 20', null, null), {
      minX: 0,
      minY: 0,
      width: 40,
      height: 20,
      unit: 'mm',
    });
    assert.deepEqual(parseSvgViewBox(null, '50mm', '30mm'), {
      minX: 0,
      minY: 0,
      width: 50,
      height: 30,
      unit: 'mm',
    });

    // All-empty fallback
    assert.deepEqual(computeUnifiedSvgViewBox([null, null, null]), {
      minX: 0,
      minY: 0,
      width: 100,
      height: 100,
      unit: 'mm',
    });

    const darkPal = computeSvgDiffLayerPalette(false);
    const lightPal = computeSvgDiffLayerPalette(true);
    assert.notEqual(darkPal.added.stroke, lightPal.added.stroke);
    assert.notEqual(darkPal.removed.stroke, lightPal.removed.stroke);
    assert.notEqual(darkPal.unchanged.stroke, lightPal.unchanged.stroke);
  });

  it('composes 3 diff SVGs with union viewBox, styles OpenSCAD closed paths+holes vs open lines, toggles visibility without pan/zoom reset, refreshes theme, and strips XSS', () => {
    const h = createViewer2dTestHarness();
    try {
      const unchangedSvg = `<svg width="20mm" height="20mm" viewBox="0 0 20 20" xmlns="http://www.w3.org/2000/svg">
        <title>OpenSCAD Model</title>
        <script>alert('unchanged')</script>
        <path d="M 20,-20 L 0,-20 L 0,0 L 20,0 z M 5,-5 L 5,-15 L 15,-15 L 15,-5 z" fill="none" stroke="black" stroke-width="0.35" onload="evil()" clip-path="url(#localClip)" filter="url(https://evil.com/f.svg#x)"/>
      </svg>`;
      const addedSvg = `<svg width="15mm" height="10mm" viewBox="20 0 15 10" xmlns="http://www.w3.org/2000/svg">
        <foreignObject><div onclick="x()">bad</div></foreignObject>
        <path d="M 20,0 L 35,0" fill="none" stroke="black" style="fill:url(https://evil.com/bg)"/>
        <line x1="20" y1="5" x2="35" y2="5" stroke="black" href="javascript:alert(1)"/>
      </svg>`;
      const removedSvg = `<svg width="10mm" height="10mm" viewBox="-10 5 10 10" xmlns="http://www.w3.org/2000/svg">
        <style>path { fill: red; }</style>
        <use xlink:href="https://evil.com/a.svg#b"/>
        <circle cx="-5" cy="10" r="4" fill="lightgray" fill-opacity="1" mask="url(#ok) url(https://evil.com/m)"/>
      </svg>`;

      h.viewer.setDiffSvgs(unchangedSvg, addedSvg, removedSvg);
      assert.equal(h.viewer.isDiffMode(), true);
      assert.deepEqual(h.viewer.getDiffLayerVisibility(), {
        unchanged: true,
        added: true,
        removed: true,
      });

      const stage = h.getStage();
      const rootSvg = stage.querySelector('svg[data-diff-svg="true"]');
      assert.ok(rootSvg, 'Expected composite <svg data-diff-svg="true">');
      assert.equal(rootSvg.getAttribute('viewBox'), '-10 0 45 20');
      assert.equal(rootSvg.getAttribute('width'), '45mm');
      assert.equal(rootSvg.getAttribute('height'), '20mm');

      // Verify exact painter z-order: unchanged -> removed -> added
      assert.deepEqual(
        rootSvg.children.map((g) => g.getAttribute('data-diff-layer')),
        ['unchanged', 'removed', 'added']
      );

      // Verify redundant <title> skipped & ALL XSS vectors stripped across all 3 channels
      const serialized = h.serializeCurrentSvg();
      assert.equal(rootSvg.querySelector('title'), null);
      assert.equal(rootSvg.querySelector('script'), null);
      assert.equal(rootSvg.querySelector('foreignobject'), null);
      assert.equal(rootSvg.querySelector('style'), null);
      assert.equal(rootSvg.querySelector('use'), null);
      assert.equal(serialized.includes('javascript:'), false);
      assert.equal(serialized.includes('evil.com'), false);
      assert.equal(serialized.includes('onload'), false);
      assert.equal(serialized.includes('onclick'), false);

      // Local fragment url(#localClip) preserved!
      const unchangedPath = rootSvg.querySelector('g[data-diff-layer="unchanged"]')?.querySelector('path');
      assert.ok(unchangedPath);
      assert.equal(unchangedPath.getAttribute('clip-path'), 'url(#localClip)');
      assert.equal(unchangedPath.getAttribute('filter'), null);

      // OpenSCAD closed path (fill="none" + z) gets translucent fill + evenodd + non-scaling-stroke
      const darkPal = computeSvgDiffLayerPalette(false);
      assert.equal(unchangedPath.getAttribute('fill'), darkPal.unchanged.fill);
      assert.equal(unchangedPath.getAttribute('fill-rule'), 'evenodd');
      assert.equal(unchangedPath.getAttribute('stroke'), darkPal.unchanged.stroke);
      assert.equal(unchangedPath.getAttribute('vector-effect'), 'non-scaling-stroke');

      // Open stroked path & <line> keep fill="none"
      const addedLayer = rootSvg.querySelector('g[data-diff-layer="added"]');
      assert.ok(addedLayer);
      const openPath = addedLayer.querySelector('path');
      const lineEl = addedLayer.querySelector('line');
      assert.equal(openPath?.getAttribute('fill'), 'none');
      assert.equal(openPath?.getAttribute('stroke'), darkPal.added.stroke);
      assert.equal(lineEl?.getAttribute('fill'), 'none');
      assert.equal(lineEl?.getAttribute('href'), null);

      // Removed circle keeps filled style and had multi-url mask stripped
      const removedCircle = rootSvg.querySelector('g[data-diff-layer="removed"]')?.querySelector('circle');
      assert.ok(removedCircle);
      assert.equal(removedCircle.getAttribute('fill'), darkPal.removed.fill);
      assert.equal(removedCircle.getAttribute('mask'), null);

      // Simulate user pan & zoom
      h.container.dispatch('pointerdown', { clientX: 100, clientY: 100, pointerId: 1 });
      h.container.dispatch('pointermove', { clientX: 145, clientY: 130, pointerId: 1 });
      h.container.dispatch('pointerup', { clientX: 145, clientY: 130, pointerId: 1 });
      h.container.dispatch('wheel', { deltaY: -120, preventDefault: () => {} });
      const transformAfterPanZoom = stage.style.transform;
      assert.ok(transformAfterPanZoom.includes('translate(45px, 30px)'));

      // Layer visibility toggle sets display="none" without altering pan/zoom
      h.viewer.setDiffLayerVisibility({ added: false });
      assert.equal(addedLayer.getAttribute('display'), 'none');
      assert.equal(rootSvg.querySelector('g[data-diff-layer="unchanged"]')?.getAttribute('display'), null);
      assert.equal(stage.style.transform, transformAfterPanZoom);
      assert.ok(h.serializeCurrentSvg().includes('data-diff-layer="added" display="none"'));

      // Re-enabling removes display attribute
      h.viewer.setDiffLayerVisibility({ added: true });
      assert.equal(addedLayer.getAttribute('display'), null);

      // Theme refresh updates colors in-place (preserving open path fill="none" & closed path fill) without resetting pan/zoom
      h.viewer.refreshThemeColors(true);
      const lightPal = computeSvgDiffLayerPalette(true);
      assert.equal(unchangedPath.getAttribute('fill'), lightPal.unchanged.fill);
      assert.equal(unchangedPath.getAttribute('stroke'), lightPal.unchanged.stroke);
      assert.equal(openPath?.getAttribute('fill'), 'none');
      assert.equal(stage.style.transform, transformAfterPanZoom);

      // setDiffSvgs(..., preserveView = true) preserves pan/zoom; preserveView = false resets/fits
      h.viewer.setDiffSvgs(unchangedSvg, '', '', undefined, true);
      assert.equal(stage.style.transform, transformAfterPanZoom);
      h.viewer.setDiffSvgs(unchangedSvg, '', '', undefined, false);
      assert.ok(stage.style.transform.startsWith('translate(0px, 0px)'));

      // All-3-empty channels handled gracefully without throwing
      h.viewer.setDiffSvgs('', '', '');
      const emptyComposite = stage.querySelector('svg[data-diff-svg="true"]');
      assert.equal(emptyComposite?.getAttribute('viewBox'), '0 0 100 100');

      // Malformed non-empty SVG throws cleanly without clobbering state
      assert.throws(() => h.viewer.setDiffSvgs('<svg><unclosed>', '', ''), /invalid 2D diff SVG/i);
      assert.equal(h.viewer.isDiffMode(), true);

      // setSvg() cleanly exits diff mode & resets layer visibility
      h.viewer.setDiffLayerVisibility({ removed: false });
      h.viewer.setSvg('<svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg>', false);
      assert.equal(h.viewer.isDiffMode(), false);
      assert.deepEqual(h.viewer.getDiffLayerVisibility(), {
        unchanged: true,
        added: true,
        removed: true,
      });
    } finally {
      h.cleanup();
    }
  });
});

// ============================================================================
// 4. styles.css Docked Timeline, Theme Token & Non-Cramming Contracts
// ============================================================================

describe('src/webview/styles.css Layout, Theme & Ergonomic Scrollbar Contracts', () => {
  it('preserves SPDX/MIT header, all 13 --vscode-* theme tokens, non-overlapping #history-drawer flow, vertical scrollability, solid range bar, and >=44px cards', () => {
    const css = readFileSync(STYLES_CSS_PATH, 'utf8');

    // MIT + SPDX header
    assert.ok(css.includes('Copyright (c) 2026 Hugo Drumond Jacob'));
    assert.ok(css.includes('SPDX-License-Identifier: MIT'));

    // All 13 host-bridged CSS variables preserved
    const allTokens = new Set([
      ...Object.keys(LIGHT_THEME_CSS_TOKENS),
      ...Object.keys(DARK_THEME_CSS_TOKENS),
    ]);
    assert.equal(allTokens.size, 13);
    for (const token of allTokens) {
      assert.ok(css.includes(token), `styles.css must preserve theme hook ${token}`);
    }

    // Parse simple top-level rule blocks (strip comments first)
    const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
    const getRuleBodies = (selectorNeedle: string): string => {
      const blocks: string[] = [];
      const re = /([^{}@]+)\{([^{}]*)\}/g;
      let match: RegExpExecArray | null;
      while ((match = re.exec(stripped)) !== null) {
        const selectors = match[1].split(',').map((s) => s.trim());
        if (selectors.some((s) => s === selectorNeedle)) {
          blocks.push(match[2]);
        }
      }
      return blocks.join('\n');
    };

    // #history-drawer is a normal-flow right-side flex item (flex-shrink: 0, NOT absolute/fixed) so zero canvas overlap
    const historyDrawerBody = getRuleBodies('#history-drawer');
    assert.ok(historyDrawerBody.includes('flex-shrink: 0'), '#history-drawer must set flex-shrink: 0');
    assert.equal(
      /position\s*:\s*(absolute|fixed)/i.test(historyDrawerBody),
      false,
      '#history-drawer must not be position: absolute/fixed'
    );

    // #timeline-track-scroll has vertical scroll without horizontal scroll
    const scrollBody = getRuleBodies('#timeline-track-scroll');
    assert.ok(scrollBody.includes('overflow-y: auto'), '#timeline-track-scroll must allow vertical scroll');
    assert.ok(scrollBody.includes('overflow-x: hidden'), '#timeline-track-scroll must hide horizontal overflow');

    // #timeline-range-bar uses a clean solid accent color (NO red-to-green linear-gradient!)
    const rangeBarBody = getRuleBodies('#timeline-range-bar');
    assert.ok(rangeBarBody.includes('background:'), '#timeline-range-bar must declare a solid background');
    assert.equal(
      /linear-gradient/i.test(rangeBarBody),
      false,
      '#timeline-range-bar must NOT use a red-to-green gradient'
    );

    // .timeline-tick version cards enforce ergonomic min-height >= 44px
    const tickBody = getRuleBodies('.timeline-tick');
    const minHeightMatch = tickBody.match(/min-height\s*:\s*(\d+(?:\.\d+)?)px/);
    assert.ok(minHeightMatch, '.timeline-tick must declare explicit pixel min-height');
    assert.ok(
      Number(minHeightMatch[1]) >= 44,
      `Expected .timeline-tick min-height >= 44px, got ${minHeightMatch[1]}px`
    );

    // .diff-bar wraps cleanly in narrow aux_pane viewports
    const diffBarBody = getRuleBodies('.diff-bar');
    assert.ok(diffBarBody.includes('flex-wrap: wrap'));
    assert.ok(diffBarBody.includes('max-width: calc(100% - 20px)'));

    // All required History drawer, Split Wipe, diff, customizer, and light-theme selectors exist
    const requiredSelectors = [
      '.diff-swatch-unchanged',
      '#customizer-readonly-banner',
      '.side-drawer.customizer-readonly .drawer-body',
      '#history-count-badge',
      '#history-drawer',
      '#timeline-track',
      '.vslider-rail-col',
      '.timeline-rail',
      '#timeline-range-bar',
      '.vslider-node',
      '.timeline-tick-head',
      '.timeline-tick-error',
      '.timeline-tick-pin-dot',
      '#timeline-thumb-from',
      '#timeline-thumb-to',
      '.timeline-thumb',
      '#timeline-follow-pill',
      '.timeline-layer-chips',
      '.timeline-layer-chip',
      '.history-compare-btn',
      '#btn-timeline-restore',
      '#btn-timeline-clear',
      '.split-curtain',
      '.split-curtain-knob',
      '.diff-view-bar',
      '.viewer2d-diff-svg',
      '.viewer2d-split-svg',
      ":root[data-theme='light']",
      'body.theme-light',
    ];
    for (const sel of requiredSelectors) {
      assert.ok(css.includes(sel), `Expected selector/hook "${sel}" in styles.css`);
    }

    // HUD layer chips keep light text in Light Theme; diff thumbs & error ticks have winning specificity
    assert.ok(css.includes('.hud .timeline-layer-chip'), 'styles.css must style .hud .timeline-layer-chip contrast');
    assert.ok(css.includes('#timeline-thumb-from.is-diff-from'), 'styles.css must give #timeline-thumb-from.is-diff-from winning specificity');
    assert.ok(css.includes('#timeline-thumb-to.is-diff-to'), 'styles.css must give #timeline-thumb-to.is-diff-to winning specificity');
    assert.ok(css.includes('.timeline-tick.timeline-tick-error'), 'styles.css must give error cards winning specificity');
  });

  it('Viewer2D sanitizer blocks arbitrary-prefix XLink href, forbidden tags, CSS hex-escaped url/image-set, spoofed diff layers, and non-physical/overflow viewBox', () => {
    const h = createViewer2dTestHarness();
    try {
      // Arbitrary prefix xl:href, <image>, <feImage>, CSS hex escape \75 rl(), image-set(), spoofed data-diff-layer & data-orig-fill
      h.viewer.setDiffSvgs(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" width="100%" height="100%">' +
          '<image xmlns:xl="http://www.w3.org/1999/xlink" xl:href="https://evil.test/ssrf.png" width="10" height="10"/>' +
          '<filter id="f"><feImage xmlns:x="http://www.w3.org/1999/xlink" x:href="https://evil.test/fe.png"/></filter>' +
          '<g data-diff-layer="added"><rect width="5" height="5" fill="red" data-orig-fill="none" filter="\\75 rl(\'https://evil.test/f.svg#x\')" mask="image-set(\'https://evil.test/m.png\' 1x)"/></g>' +
          '</svg>',
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><rect width="8" height="8" fill="blue"/></svg>',
        ''
      );

      const svg = h.container.querySelector('svg');
      assert.ok(svg, 'composite diff SVG must mount');
      // Percentage unit must NOT be emitted onto composite width/height
      assert.equal(svg.getAttribute('width'), '20mm');
      assert.equal(svg.getAttribute('height'), '20mm');
      // Forbidden <image>/<feImage> stripped
      assert.equal(svg.querySelectorAll('image').length, 0);
      assert.equal(svg.querySelectorAll('feImage').length, 0);
      // CSS-escaped url() & image-set() & spoofed data-diff-layer stripped
      const rects = svg.querySelectorAll('rect');
      assert.equal(rects.length, 2);
      assert.equal(rects[0].getAttribute('filter'), null);
      assert.equal(rects[0].getAttribute('mask'), null);
      // Original fill="red" must NOT be poisoned by input data-orig-fill="none"
      assert.notEqual(rects[0].getAttribute('fill'), 'none');

      // Direct-child layer toggling must hide top-level added layer despite spoofed inner <g>
      h.viewer.setDiffLayerVisibility({ added: false });
      const topAdded = svg.children.find((c) => c.getAttribute('data-diff-layer') === 'added');
      assert.ok(topAdded, 'top-level added layer must exist');
      assert.equal(topAdded.getAttribute('display'), 'none');

      // Nullish runtime guard must not throw
      assert.doesNotThrow(() => {
        h.viewer.setDiffLayerVisibility(null as unknown as Record<string, boolean>);
      });

      // Unit whitelist & overflow guard
      assert.equal(parseViewer2dSvgLength('100%'), null);
      assert.equal(parseViewer2dSvgLength('20bogus'), null);
      const overflowUnion = computeUnifiedSvgViewBox([
        { minX: -1e308, minY: 0, width: 10, height: 10, unit: 'mm' },
        { minX: 1e308, minY: 0, width: 10, height: 10, unit: 'mm' },
      ]);
      assert.ok(Number.isFinite(overflowUnion.width), 'overflow union viewBox width must stay finite');
    } finally {
      h.cleanup();
    }
  });

  it('Renderer3D preserves zero-reset camera across 0-triangle meshes and empty-vs-empty diffs', () => {
    const h = createRenderer3dTestHarness();
    try {
      const box10 = buildBoxMesh(0, 0, 0, 10, 10, 10);
      const box11 = buildBoxMesh(0, 0, 0, 11, 11, 11);
      const empty = buildEmptyMesh();

      h.renderer.setMesh(box10, false);
      const poseBefore = h.renderer.getCameraPoseSummary();
      assert.ok(poseBefore, 'initial pose must exist');

      // Pass through empty mesh -> slightly resized box: camera distance must NOT reset
      h.renderer.setMesh(empty, true);
      h.renderer.setMesh(box11, true);
      const poseAfterEmpty = h.renderer.getCameraPoseSummary();
      assert.ok(poseAfterEmpty);
      assert.ok(
        Math.abs(poseAfterEmpty.distance - poseBefore.distance) < 1e-3,
        `camera distance should stay preserved across empty mesh (${poseBefore.distance} -> ${poseAfterEmpty.distance})`
      );

      // Empty-vs-empty diff must NOT slam camera to origin
      h.renderer.setDiffMeshes(empty, empty, true, 'overlay');
      const poseAfterEmptyDiff = h.renderer.getCameraPoseSummary();
      assert.ok(poseAfterEmptyDiff);
      assert.ok(
        Math.abs(poseAfterEmptyDiff.distance - poseBefore.distance) < 1e-3,
        `camera distance should stay preserved on empty-vs-empty diff (${poseBefore.distance} -> ${poseAfterEmptyDiff.distance})`
      );
    } finally {
      h.cleanup();
    }
  });

  it('Renderer3D Split Wipe clips Before vs CSG/After via gl.SCISSOR_TEST with zero leak, lazy VBOs, and split-aware surface picking', () => {
    const h = createRenderer3dTestHarness();
    try {
      const unchanged = buildBoxMesh(0, 0, 0, 10, 10, 10);
      const added = buildBoxMesh(10, 0, 0, 16, 10, 10);
      const removed = buildBoxMesh(-6, 0, 0, 0, 10, 10);
      const current = buildBoxMesh(0, 0, 0, 16, 10, 10);
      const head = buildBoxMesh(-6, 0, 0, 10, 10, 10);

      // Split Wipe disabled by default: zero scissor draw calls & zero extra split VBO uploads
      h.gl.resetCreationCounters();
      h.gl.clearDrawCalls();
      h.renderer.setThreeWayDiffMeshes(unchanged, added, removed, current, head, false);
      assert.equal(h.renderer.getSplitWipeState().enabled, false);
      assert.equal(
        h.gl.drawCalls.some((c) => c.scissorTest),
        false,
        'Split Wipe disabled must not enable SCISSOR_TEST'
      );
      const vaosWithoutSplit = h.gl.vaoCreationCount;

      // Enable Split Wipe at ratio 0.40 with rightMode = 'csg' -> lazy-allocates Before VAO only
      h.gl.clearDrawCalls();
      h.renderer.setSplitWipeMode(true, 0.4, 'csg');
      assert.deepEqual(h.renderer.getSplitWipeState(), {
        enabled: true,
        ratio: 0.4,
        rightMode: 'csg',
      });
      assert.ok(
        h.gl.vaoCreationCount > vaosWithoutSplit,
        'Enabling Split Wipe should lazily upload Before VAO'
      );

      // Expect both left-scissor (x = 0) and right-scissor (x > 0) mesh draw calls
      const meshCallsCsg = h.gl.drawCalls.filter((c) => c.programKind === 'mesh');
      const leftCalls = meshCallsCsg.filter((c) => c.scissorTest && c.scissorBox?.[0] === 0);
      const rightCalls = meshCallsCsg.filter(
        (c) => c.scissorTest && (c.scissorBox?.[0] ?? 0) > 0
      );
      assert.ok(leftCalls.length >= 1, 'Expected left scissor pass for Before mesh');
      assert.ok(rightCalls.length >= 2, 'Expected right scissor pass for 3-way CSG channels');
      assert.equal(leftCalls[0].uniforms.uPassMode, 0, 'Left Before side renders cleanly in normal shading');
      assert.ok(
        rightCalls.some((c) => c.uniforms.uPassMode === 1),
        'Right CSG side renders tinted diff channels'
      );
      // Zero SCISSOR_TEST leak after render() completes!
      assert.equal(
        h.gl.enabledCaps.has(h.gl.SCISSOR_TEST),
        false,
        'SCISSOR_TEST must be disabled before render() returns'
      );

      // Switch rightMode to 'after' & move ratio to 0.70 -> right side draws clean After (uPassMode === 0)
      h.gl.clearDrawCalls();
      h.renderer.setSplitWipeRightMode('after');
      h.renderer.setSplitWipeRatio(0.7);
      assert.deepEqual(h.renderer.getSplitWipeState(), {
        enabled: true,
        ratio: 0.7,
        rightMode: 'after',
      });
      const meshCallsAfter = h.gl.drawCalls.filter((c) => c.programKind === 'mesh');
      const rightAfterCalls = meshCallsAfter.filter(
        (c) => c.scissorTest && (c.scissorBox?.[0] ?? 0) > 0
      );
      assert.ok(rightAfterCalls.length >= 1, 'Expected right scissor pass for Clean After mesh');
      assert.ok(
        rightAfterCalls.every((c) => c.uniforms.uPassMode === 0),
        'Right Clean After side must render with clean shading (uPassMode === 0)'
      );
      assert.equal(h.gl.enabledCaps.has(h.gl.SCISSOR_TEST), false);

      // Ratio clamping stays strictly within [0.05, 0.95]
      h.renderer.setSplitWipeRatio(-1);
      assert.equal(h.renderer.getSplitWipeState().ratio, 0.05);
      h.renderer.setSplitWipeRatio(2.5);
      assert.equal(h.renderer.getSplitWipeState().ratio, 0.95);

      // Disabling Split Wipe + clearDiffMode cleans up all GPU resources with zero VAO/VBO leak
      h.renderer.setSplitWipeMode(false);
      h.renderer.clearDiffMode();
      h.renderer.dispose();
      assert.equal(h.gl.liveVaos.size, 0, 'All VAOs (including split VAOs) must be deleted on dispose');
      assert.equal(h.gl.liveBuffers.size, 0, 'All VBOs (including split VBOs) must be deleted on dispose');
    } finally {
      h.cleanup();
    }
  });

  it('Viewer2D Split Wipe synchronizes clipPath inset, pan/zoom transforms, unified viewBox, and XSS sanitization', () => {
    const h = createViewer2dTestHarness();
    try {
      const unchanged = '<svg viewBox="0 0 10 10" width="10mm" height="10mm"><rect width="10" height="10"/></svg>';
      const added = '<svg viewBox="10 0 10 10" width="10mm" height="10mm"><rect x="10" width="10" height="10"/></svg>';
      const removed = '<svg viewBox="-5 0 5 10" width="5mm" height="10mm"><rect x="-5" width="5" height="10"/></svg>';
      const before =
        '<svg viewBox="-5 0 15 10" width="15mm" height="10mm"><script>alert(1)</script><rect x="-5" width="15" height="10" data-split-role="spoof"/></svg>';
      const after = '<svg viewBox="0 0 20 10" width="20mm" height="10mm"><rect x="0" width="20" height="10"/></svg>';

      h.viewer.setDiffSvgs(unchanged, added, removed, undefined, false, before, after);
      assert.equal(h.viewer.getSplitWipeState().enabled, false);

      const primaryPane = h.container.querySelector('.viewer2d-pane-primary');
      const beforePane = h.container.querySelector('.viewer2d-pane-split-before');
      const afterPane = h.container.querySelector('.viewer2d-pane-split-after');
      assert.ok(primaryPane && beforePane && afterPane);
      assert.equal(beforePane.style.display, 'none');
      assert.equal(afterPane.style.display, 'none');

      // Sanitizer stripped <script> and spoofed data-split-role on Before SVG
      const beforeSvg = beforePane.querySelector('svg[data-split-role="before"]');
      assert.ok(beforeSvg);
      assert.equal(beforeSvg.querySelector('script'), null);
      assert.equal(beforeSvg.getAttribute('viewBox'), '-5 0 25 10');

      // Enable Split Wipe at 0.35 in 'csg' right mode
      h.viewer.setSplitWipeMode(true, 0.35, 'csg');
      assert.equal(beforePane.style.display, 'flex');
      assert.equal(beforePane.style.clipPath, 'inset(0 65.00% 0 0)');
      assert.equal(primaryPane.style.display, 'flex');
      assert.equal(primaryPane.style.clipPath, 'inset(0 0 0 35.00%)');
      assert.equal(afterPane.style.display, 'none');

      // Switch right mode to 'after' and nudge ratio to 0.60
      h.viewer.setSplitWipeRightMode('after');
      h.viewer.setSplitWipeRatio(0.6);
      assert.equal(beforePane.style.clipPath, 'inset(0 40.00% 0 0)');
      assert.equal(primaryPane.style.display, 'none');
      assert.equal(afterPane.style.display, 'flex');
      assert.equal(afterPane.style.clipPath, 'inset(0 0 0 60.00%)');

      // Pan & zoom stays synchronized across primary, before, and after stages
      h.container.dispatch('pointerdown', { clientX: 50, clientY: 50, pointerId: 1 });
      h.container.dispatch('pointermove', { clientX: 80, clientY: 70, pointerId: 1 });
      h.container.dispatch('pointerup', { clientX: 80, clientY: 70, pointerId: 1 });
      const primaryStage = h.container.querySelector('.viewer2d-stage');
      const beforeStage = h.container.querySelector('.viewer2d-stage-before');
      const afterStage = h.container.querySelector('.viewer2d-stage-after');
      assert.ok(primaryStage && beforeStage && afterStage);
      assert.equal(beforeStage.style.transform, primaryStage.style.transform);
      assert.equal(afterStage.style.transform, primaryStage.style.transform);
      assert.ok(primaryStage.style.transform.includes('translate(30px, 20px)'));

      // Disable Split Wipe cleanly restores unclipped primary pane
      h.viewer.setSplitWipeMode(false);
      assert.equal(primaryPane.style.display, 'flex');
      assert.equal(primaryPane.style.clipPath, '');
      assert.equal(beforePane.style.display, 'none');
      assert.equal(afterPane.style.display, 'none');
    } finally {
      h.cleanup();
    }
  });

  it('Renderer3D exposes getCameraAngles, orbitBy, animateToAngles (preserving zoom/pan or fitting), and cancelCameraTween', () => {
    const h = createRenderer3dTestHarness();
    try {
      const box = buildBoxMesh(0, 0, 0, 20, 10, 15);
      h.renderer.setMesh(box, false);

      // Default angles match iso (-PI/4, 0.32*PI)
      const initialAngles = h.renderer.getCameraAngles();
      assert.ok(Math.abs(initialAngles.theta - (-Math.PI * 0.25)) < 1e-6);
      assert.ok(Math.abs(initialAngles.phi - (Math.PI * 0.32)) < 1e-6);

      // orbitBy updates theta/phi and clamps phi strictly away from poles
      h.renderer.orbitBy(0.25, 0.15);
      const afterOrbit = h.renderer.getCameraAngles();
      assert.ok(Math.abs(afterOrbit.theta - (initialAngles.theta - 0.25)) < 1e-6);
      assert.ok(Math.abs(afterOrbit.phi - (initialAngles.phi - 0.15)) < 1e-6);

      // Zoom/pan distance preserved when animateToAngles(..., { fit: false }) snaps (synchronous fallback without rAF)
      const poseBeforeSnap = h.renderer.getCameraPoseSummary();
      assert.ok(poseBeforeSnap);
      h.renderer.animateToAngles(0, Math.PI * 0.5, { fit: false, durationMs: 180 });
      const snappedAngles = h.renderer.getCameraAngles();
      const poseAfterSnap = h.renderer.getCameraPoseSummary();
      assert.ok(poseAfterSnap);
      assert.ok(Math.abs(snappedAngles.theta) < 1e-6);
      assert.ok(Math.abs(snappedAngles.phi - Math.PI * 0.5) < 1e-6);
      assert.ok(
        Math.abs(poseAfterSnap.distance - poseBeforeSnap.distance) < 1e-3,
        'animateToAngles with fit=false must preserve camera distance'
      );

      // animateToAngles with fit=true snaps and fits model cleanly; cancelCameraTween is safe to call anytime
      h.renderer.animateToAngles(-Math.PI * 0.25, Math.PI * 0.32, { fit: true, durationMs: 180 });
      assert.doesNotThrow(() => h.renderer.cancelCameraTween());
      const afterHome = h.renderer.getCameraAngles();
      assert.ok(Math.abs(afterHome.theta - (-Math.PI * 0.25)) < 1e-6);
      assert.ok(Math.abs(afterHome.phi - Math.PI * 0.32) < 1e-6);
    } finally {
      h.cleanup();
    }
  });

  it('styles.css defines Fusion ViewCube, narrow-pane layout, HUD stack, and keeps #history-drawer normal-flow across breakpoints', () => {
    const css = readFileSync(STYLES_CSS_PATH, 'utf8');
    const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');

    // Toolbar groups wrap cleanly in narrow panes
    assert.ok(/\.toolbar-group\s*\{[^}]*flex-wrap\s*:\s*wrap/s.test(stripped));

    // Narrow-pane customizer overlays while #history-drawer remains normal-flow flex (NO position: absolute/fixed)
    assert.ok(css.includes('#app.narrow-pane #customizer-drawer'));
    assert.ok(css.includes('#app.narrow-pane .history-drawer'));
    const narrowHistoryMatch = stripped.match(/#app\.narrow-pane\s+\.history-drawer\s*\{([^}]*)\}/);
    assert.ok(narrowHistoryMatch, 'Expected #app.narrow-pane .history-drawer rule');
    assert.equal(
      /position\s*:\s*(absolute|fixed)/i.test(narrowHistoryMatch[1]),
      false,
      '#app.narrow-pane .history-drawer must stay normal-flow (never position: absolute/fixed)'
    );

    const requiredViewCubeSelectors = [
      '.hud-top-left-stack',
      '.viewcube-widget',
      '.vc-stage',
      '.vc-cube',
      '.vc-face',
      '.vc-cell',
      '.vc-home-btn',
      '.vc-roll-bar',
      '.vc-caret-btn',
      '.vc-context-menu',
      '.vc-hover-readout',
      '.viewport-container.vc-compact',
      '.viewport-container.vc-micro',
      '.viewport-container.vp-diff-left',
      '.viewport-container.vp-compact-bottom',
      '.viewport-container.vp-stack-bottom',
      '.shortcuts-backdrop',
      '.shortcuts-card',
      '.sc-row-btn',
      '.toast-pill',
      '--vc-face-bg',
      '--vc-hot-border',
    ];
    for (const sel of requiredViewCubeSelectors) {
      assert.ok(css.includes(sel), `Expected ViewCube/layout hook "${sel}" in styles.css`);
    }
  });

  it('Viewer2D updates measurement features in setDiffSvgs, supports Split Wipe after mode, and detaches listeners on dispose', () => {
    const h = createViewer2dTestHarness();
    try {
      const before = '<svg viewBox="0 0 20 10" width="20mm" height="10mm"><rect x="0" y="0" width="20" height="10"/></svg>';
      const after = '<svg viewBox="0 0 30 15" width="30mm" height="15mm"><rect x="0" y="0" width="30" height="15"/></svg>';
      h.viewer.setDiffSvgs('', after, before, undefined, false, before, after);
      h.viewer.setSplitWipeMode(true, 0.5, 'after');
      h.viewer.setMeasureMode(true);

      // Click two points while primaryPane is hidden ('after' mode) -> should measure using afterPane SVG
      h.container.dispatch('pointerdown', { clientX: 100, clientY: 100, button: 0, pointerId: 1 });
      h.container.dispatch('pointerup', { clientX: 100, clientY: 100, button: 0, pointerId: 1 });
      h.container.dispatch('pointerdown', { clientX: 250, clientY: 100, button: 0, pointerId: 1 });
      h.container.dispatch('pointerup', { clientX: 250, clientY: 100, button: 0, pointerId: 1 });
      const state = h.viewer.getMeasurementState();
      assert.ok(state.p1 && state.p2, 'expected 2D measurement points to register in Split Wipe after mode');
      assert.ok(typeof state.distance === 'number' && state.distance > 0);

      const primaryPane = h.container.querySelector('.viewer2d-pane-primary');
      const afterPane = h.container.querySelector('.viewer2d-pane-split-after');
      assert.ok(primaryPane && afterPane);
      assert.ok(
        afterPane.querySelector('g[data-measure-overlay="true"]'),
        'measure overlay should live inside splitAfterPane in Split Wipe after mode'
      );
      assert.equal(primaryPane.querySelector('g[data-measure-overlay="true"]'), null);

      // Switching Split Wipe right mode to 'csg' migrates overlay back to primaryPane
      h.viewer.setSplitWipeRightMode('csg');
      assert.ok(
        primaryPane.querySelector('g[data-measure-overlay="true"]'),
        'measure overlay must migrate to primaryPane on switch to csg mode'
      );
      assert.equal(afterPane.querySelector('g[data-measure-overlay="true"]'), null);

      // Switching back to 'after' and then disabling Split Wipe migrates cleanly both ways
      h.viewer.setSplitWipeRightMode('after');
      assert.ok(afterPane.querySelector('g[data-measure-overlay="true"]'));
      h.viewer.setSplitWipeMode(false);
      assert.ok(primaryPane.querySelector('g[data-measure-overlay="true"]'));
      assert.equal(afterPane.querySelector('g[data-measure-overlay="true"]'), null);

      // dispose() detaches all container listeners so subsequent pan drags have zero effect
      const stageBefore = h.container.querySelector('.viewer2d-stage');
      assert.ok(stageBefore);
      const transformBefore = stageBefore.style.transform;
      h.viewer.dispose();
      h.container.dispatch('pointerdown', { clientX: 50, clientY: 50, button: 0, pointerId: 2 });
      h.container.dispatch('pointermove', { clientX: 140, clientY: 120, button: 0, pointerId: 2 });
      h.container.dispatch('pointerup', { clientX: 140, clientY: 120, button: 0, pointerId: 2 });
      assert.equal(stageBefore.style.transform, transformBefore, 'disposed Viewer2D must ignore pointer events');
    } finally {
      h.cleanup();
    }
  });

  it('Renderer3D respects measureUnit, clears stale axis-lock fields, pauses on webglcontextlost, and detaches listeners on dispose', () => {
    const h = createRenderer3dTestHarness();
    try {
      const box = buildBoxMesh(0, 0, 0, 25.4, 10, 10);
      h.renderer.setMesh(box, false);

      // Measure unit toggle changes emitted overlay frame activeLine badgeText from mm to in
      const frames: Array<{ badgeText: string | null }> = [];
      h.renderer.setMeasureOverlayCallback((frame) => {
        if (frame) frames.push({ badgeText: frame.activeLine?.badgeText ?? null });
      });
      h.renderer.setMeasureMode(true);
      // Click two points on the box to form a measurement
      h.canvas.dispatch('pointerdown', { clientX: 360, clientY: 300, button: 0, pointerId: 1 });
      h.canvas.dispatch('pointerup', { clientX: 360, clientY: 300, button: 0, pointerId: 1 });
      h.canvas.dispatch('pointerdown', { clientX: 440, clientY: 300, button: 0, pointerId: 1 });
      h.canvas.dispatch('pointerup', { clientX: 440, clientY: 300, button: 0, pointerId: 1 });
      const measBefore = h.renderer.getMeasurementState();
      assert.ok(measBefore.p1 && measBefore.p2 && measBefore.distance !== null);

      frames.length = 0;
      h.renderer.setMeasureUnit('in');
      assert.ok(
        frames.some((f) => typeof f.badgeText === 'string' && f.badgeText.includes('in')),
        'setMeasureUnit("in") must format emitted 3D overlay badge in inches'
      );

      // Switching axisLock clears stale radiusResult/circlePairSpacing/faceAngle
      h.renderer.setMeasureAxisLock('x');
      const measLocked = h.renderer.getMeasurementState();
      assert.equal(measLocked.axisLock, 'x');
      assert.equal(measLocked.radiusResult ?? null, null);
      assert.equal(measLocked.circlePairSpacing ?? null, null);
      assert.equal(measLocked.faceAngle ?? null, null);

      // webglcontextlost prevents WebGL draws until webglcontextrestored
      let prevented = false;
      h.canvas.dispatch('webglcontextlost', {
        preventDefault: () => {
          prevented = true;
        },
      });
      assert.equal(prevented, true, 'webglcontextlost must call preventDefault()');
      const drawsBefore = h.gl.drawCalls.length;
      h.renderer.render();
      assert.equal(h.gl.drawCalls.length, drawsBefore, 'render() must be skipped while WebGL context is lost');
      h.canvas.dispatch('webglcontextrestored', {});
      h.renderer.render();
      assert.ok(h.gl.drawCalls.length > drawsBefore, 'render() must resume after webglcontextrestored');

      // dispose() aborts input listeners so pointer drags no longer orbit camera
      const anglesBefore = h.renderer.getCameraAngles();
      h.renderer.dispose();
      h.canvas.dispatch('pointerdown', { clientX: 100, clientY: 100, button: 0, pointerId: 3 });
      h.canvas.dispatch('pointermove', { clientX: 220, clientY: 180, button: 0, pointerId: 3 });
      h.canvas.dispatch('pointerup', { clientX: 220, clientY: 180, button: 0, pointerId: 3 });
      const anglesAfter = h.renderer.getCameraAngles();
      assert.equal(anglesAfter.theta, anglesBefore.theta);
      assert.equal(anglesAfter.phi, anglesBefore.phi);
    } finally {
      h.cleanup();
    }
  });
});
