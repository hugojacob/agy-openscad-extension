// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import { DEFAULT_DIFF_LAYER_VISIBILITY } from '../shared/iterationHistory.ts';
import type { DiffChannelRole, DiffLayerVisibility, SplitWipeRightMode } from '../shared/protocol.ts';
import type {
  DetectedCircleFeature,
  KeptMeasurement,
  MeasureAxisLock,
  MeasureSnapKind,
} from '../shared/cadMeasure.ts';
import {
  svgMeasApplyAxisLock,
  svgMeasExtractFeatures,
  svgMeasSnapPoint,
  type SvgCircleFeature,
  type SvgMeasureFeatures,
  type Vec2,
} from '../shared/svgMeasure.ts';
import type { MeasureHoverState, MeasurementState } from './renderer3d.ts';

const FORBIDDEN_SVG_TAGS = new Set([
  'script',
  'foreignobject',
  'iframe',
  'object',
  'embed',
  'style',
  'link',
  'meta',
  'animate',
  'set',
  'animatemotion',
  'animatetransform',
  'animatecolor',
  'discard',
  'handler',
  'image',
  'feimage',
  'a',
  'base',
  'use',
]);

const SVG_DIFF_NAMESPACE = 'http://www.w3.org/2000/svg';
const SVG_DIFF_LAYER_ORDER: readonly DiffChannelRole[] = ['unchanged', 'removed', 'added'];
const SVG_DIFF_SHAPE_SELECTOR = 'path, polygon, circle, rect, polyline, line, ellipse';
const VALID_SVG_LENGTH_UNITS = new Set(['', 'px', 'mm', 'cm', 'in', 'pt', 'pc']);
const FORBIDDEN_SVG_ATTR_LOCALS = new Set([
  'base',
  'srcset',
  'poster',
  'action',
  'formaction',
  'ping',
  'data-diff-layer',
  'data-diff-svg',
  'data-split-role',
  'data-orig-fill',
]);

export interface SvgViewBox {
  minX: number;
  minY: number;
  width: number;
  height: number;
  unit: string;
}

export interface SvgDiffChannelStyle {
  fill: string;
  stroke: string;
  strokeWidth: string;
}

export interface SvgDiffLayerPalette {
  unchanged: SvgDiffChannelStyle;
  added: SvgDiffChannelStyle;
  removed: SvgDiffChannelStyle;
}

export function parseViewer2dSvgLength(raw: string | null): { value: number; unit: string } | null {
  if (!raw) {
    return null;
  }
  const match = raw.match(/^\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*([a-z%]*)\s*$/i);
  if (!match) {
    return null;
  }
  const value = Number(match[1]);
  const unit = (match[2] ?? '').toLowerCase();
  if (!Number.isFinite(value) || value <= 0 || !VALID_SVG_LENGTH_UNITS.has(unit)) {
    return null;
  }
  return { value, unit };
}

export function parseSvgViewBox(
  viewBoxAttr: string | null,
  widthAttr?: string | null,
  heightAttr?: string | null
): SvgViewBox | null {
  const wLen = parseViewer2dSvgLength(widthAttr ?? null);
  const hLen = parseViewer2dSvgLength(heightAttr ?? null);
  const unit = wLen?.unit || hLen?.unit || 'mm';

  if (viewBoxAttr) {
    const parts = viewBoxAttr
      .trim()
      .split(/[\s,]+/)
      .filter((p) => p.length > 0);
    if (parts.length === 4) {
      const minX = Number(parts[0]);
      const minY = Number(parts[1]);
      const w = Number(parts[2]);
      const h = Number(parts[3]);
      if (
        Number.isFinite(minX) &&
        Number.isFinite(minY) &&
        Number.isFinite(w) &&
        Number.isFinite(h) &&
        w >= 0 &&
        h >= 0 &&
        (w > 0 || h > 0)
      ) {
        return {
          minX,
          minY,
          width: Math.max(w, 1e-3),
          height: Math.max(h, 1e-3),
          unit,
        };
      }
    }
  }

  if (wLen && hLen) {
    return {
      minX: 0,
      minY: 0,
      width: wLen.value,
      height: hLen.value,
      unit,
    };
  }

  return null;
}

export function computeUnifiedSvgViewBox(boxes: readonly (SvgViewBox | null)[]): SvgViewBox {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let unit = '';

  for (const box of boxes) {
    if (
      !box ||
      !Number.isFinite(box.minX) ||
      !Number.isFinite(box.minY) ||
      !Number.isFinite(box.width) ||
      !Number.isFinite(box.height) ||
      box.width <= 0 ||
      box.height <= 0
    ) {
      continue;
    }
    const right = box.minX + box.width;
    const bottom = box.minY + box.height;
    if (!Number.isFinite(right) || !Number.isFinite(bottom)) {
      continue;
    }
    if (box.minX < minX) minX = box.minX;
    if (box.minY < minY) minY = box.minY;
    if (right > maxX) maxX = right;
    if (bottom > maxY) maxY = bottom;
    if (!unit && box.unit && VALID_SVG_LENGTH_UNITS.has(box.unit.toLowerCase())) {
      unit = box.unit.toLowerCase();
    }
  }

  const width = maxX - minX;
  const height = maxY - minY;
  if (
    !Number.isFinite(minX) ||
    !Number.isFinite(minY) ||
    !Number.isFinite(maxX) ||
    !Number.isFinite(maxY) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height)
  ) {
    return { minX: 0, minY: 0, width: 100, height: 100, unit: 'mm' };
  }

  return {
    minX,
    minY,
    width: Math.max(1e-3, width),
    height: Math.max(1e-3, height),
    unit: unit || 'mm',
  };
}

export function computeSvgDiffLayerPalette(isLightTheme: boolean): SvgDiffLayerPalette {
  if (isLightTheme) {
    return {
      unchanged: { fill: 'rgba(100, 116, 139, 0.28)', stroke: '#475569', strokeWidth: '1.25' },
      removed: { fill: 'rgba(214, 41, 56, 0.28)', stroke: '#dc2626', strokeWidth: '1.6' },
      added: { fill: 'rgba(23, 163, 84, 0.34)', stroke: '#15803d', strokeWidth: '1.75' },
    };
  }
  return {
    unchanged: { fill: 'rgba(143, 153, 168, 0.36)', stroke: '#94a3b8', strokeWidth: '1.25' },
    removed: { fill: 'rgba(240, 71, 82, 0.34)', stroke: '#f87171', strokeWidth: '1.6' },
    added: { fill: 'rgba(46, 209, 112, 0.44)', stroke: '#4ade80', strokeWidth: '1.75' },
  };
}

function parseViewer2dCssColorToRgb(cssColor: string): [number, number, number] {
  const trimmed = cssColor.trim();
  if (trimmed.startsWith('#')) {
    const hex = trimmed.slice(1);
    if (hex.length === 3) {
      return [
        parseInt(hex[0] + hex[0], 16) / 255,
        parseInt(hex[1] + hex[1], 16) / 255,
        parseInt(hex[2] + hex[2], 16) / 255,
      ];
    }
    if (hex.length >= 6) {
      return [
        parseInt(hex.slice(0, 2), 16) / 255,
        parseInt(hex.slice(2, 4), 16) / 255,
        parseInt(hex.slice(4, 6), 16) / 255,
      ];
    }
  }
  const rgbMatch = trimmed.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
  if (rgbMatch) {
    return [
      parseInt(rgbMatch[1], 10) / 255,
      parseInt(rgbMatch[2], 10) / 255,
      parseInt(rgbMatch[3], 10) / 255,
    ];
  }
  return [0.118, 0.118, 0.118];
}

function detectViewer2dLightTheme(): boolean {
  if (typeof getComputedStyle !== 'function' || typeof document === 'undefined' || !document.body) {
    return false;
  }
  const computed = getComputedStyle(document.body);
  const bgStr =
    (computed.backgroundColor && computed.backgroundColor !== 'rgba(0, 0, 0, 0)'
      ? computed.backgroundColor
      : computed.getPropertyValue('--vscode-editor-background').trim()) || '#1e1e1e';
  const rgb = parseViewer2dCssColorToRgb(bgStr);
  const luminance = 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
  return luminance > 0.5;
}

function formatViewer2dSvgNum(n: number): string {
  if (Math.abs(n) < 1e-9) {
    return '0';
  }
  return String(Number(n.toFixed(6)));
}

function decodeViewer2dCssEscapes(raw: string): string {
  return raw.replace(/\\([0-9a-fA-F]{1,6})[\t\n\f\r ]?|\\([\s\S])/g, (_m, hex?: string, ch?: string) => {
    if (hex) {
      const cp = parseInt(hex, 16);
      if (cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
        return '\ufffd';
      }
      return String.fromCodePoint(cp);
    }
    return ch ?? '';
  });
}

function findDirectDiffLayer(svg: Element, role: DiffChannelRole): Element | null {
  for (const child of Array.from(svg.children)) {
    if (child.localName.toLowerCase() === 'g' && child.getAttribute('data-diff-layer') === role) {
      return child;
    }
  }
  return null;
}

function sanitizeSvgElement(root: SVGSVGElement): void {
  const toRemove: Element[] = [];
  const all = [root, ...Array.from(root.querySelectorAll('*'))];

  for (const el of all) {
    if (el.namespaceURI && el.namespaceURI !== SVG_DIFF_NAMESPACE) {
      if (el !== root) {
        toRemove.push(el);
      }
      continue;
    }
    if (FORBIDDEN_SVG_TAGS.has(el.localName.toLowerCase())) {
      toRemove.push(el);
      continue;
    }
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      const localAttr = (attr.localName || (name.includes(':') ? name.slice(name.lastIndexOf(':') + 1) : name)).toLowerCase();
      const decodedVal = decodeViewer2dCssEscapes(attr.value);
      // Strip all ASCII control characters & whitespace before checking URI schemes and CSS URL functions
      const normalizedVal = decodedVal.replace(/[\u0000-\u0020]+/g, '').toLowerCase();
      if (
        name.startsWith('on') ||
        localAttr.startsWith('on') ||
        name === 'style' ||
        localAttr === 'style' ||
        FORBIDDEN_SVG_ATTR_LOCALS.has(localAttr)
      ) {
        el.removeAttribute(attr.name);
        continue;
      }
      if ((localAttr === 'href' || localAttr === 'src') && !normalizedVal.startsWith('#')) {
        el.removeAttribute(attr.name);
        continue;
      }
      if (
        /url\((?!['"]?#)/i.test(normalizedVal) ||
        /(?:-webkit-)?image-set\(|cross-fade\(|(?<![a-z-])src\(/i.test(normalizedVal) ||
        /(?:javascript|vbscript|data):/i.test(normalizedVal)
      ) {
        el.removeAttribute(attr.name);
      }
    }
  }

  for (const el of toRemove) {
    el.remove();
  }
}

function applyDiffStyleToSvgSubtree(
  group: Element,
  style: SvgDiffChannelStyle,
  captureOriginalFill = false
): void {
  const shapes = group.querySelectorAll(SVG_DIFF_SHAPE_SELECTOR);
  shapes.forEach((el) => {
    const tag = el.localName.toLowerCase();
    let origFill = captureOriginalFill ? null : el.getAttribute('data-orig-fill');
    if (origFill === null) {
      origFill = (el.getAttribute('fill') ?? '').trim().toLowerCase();
      el.setAttribute('data-orig-fill', origFill);
    }

    el.setAttribute('stroke', style.stroke);
    el.setAttribute('stroke-width', style.strokeWidth);
    el.setAttribute('vector-effect', 'non-scaling-stroke');

    if (tag === 'line' || tag === 'polyline') {
      el.setAttribute('fill', 'none');
      return;
    }

    if (tag === 'path') {
      const d = el.getAttribute('d') ?? '';
      if (/[zZ]/.test(d) || (origFill !== '' && origFill !== 'none')) {
        el.setAttribute('fill', style.fill);
        el.setAttribute('fill-rule', 'evenodd');
      } else {
        el.setAttribute('fill', 'none');
      }
      return;
    }

    // polygon, circle, rect, ellipse
    if (origFill === 'none') {
      el.setAttribute('fill', 'none');
    } else {
      el.setAttribute('fill', style.fill);
      if (tag === 'polygon') {
        el.setAttribute('fill-rule', 'evenodd');
      }
    }
  });
}

function parseAndSanitizeViewer2dSvg(
  rawSvg: string,
  errorMsg: string
): { svgEl: SVGSVGElement; viewBox: SvgViewBox | null } {
  const parser = new DOMParser();
  const parsedDoc = parser.parseFromString(rawSvg, 'image/svg+xml');
  const parseError = parsedDoc.querySelector('parsererror');
  const rootEl = parsedDoc.documentElement;
  if (
    parseError ||
    !rootEl ||
    rootEl.localName.toLowerCase() !== 'svg' ||
    (rootEl.namespaceURI && rootEl.namespaceURI !== SVG_DIFF_NAMESPACE)
  ) {
    throw new Error(errorMsg);
  }
  const svgEl = rootEl as unknown as SVGSVGElement;
  sanitizeSvgElement(svgEl);
  const viewBox = parseSvgViewBox(
    svgEl.getAttribute('viewBox'),
    svgEl.getAttribute('width'),
    svgEl.getAttribute('height')
  );
  return { svgEl, viewBox };
}

function styleViewer2dNeutralSvgShapes(root: Element, forceNeutralFill = false): void {
  const shapes = root.querySelectorAll(SVG_DIFF_SHAPE_SELECTOR);
  shapes.forEach((el) => {
    const tag = el.localName.toLowerCase();
    const fill = (el.getAttribute('fill') ?? '').trim().toLowerCase();
    if (tag === 'line' || tag === 'polyline') {
      el.setAttribute('fill', 'none');
    } else if (forceNeutralFill || !fill || fill === 'lightgray') {
      el.setAttribute('fill', 'rgba(249, 215, 44, 0.85)');
    }
    el.setAttribute('stroke', '#38bdf8');
    el.setAttribute('vector-effect', 'non-scaling-stroke');
  });
}

function buildUnifiedSplitSideSvg(
  role: 'before' | 'after',
  unified: SvgViewBox,
  sourceEl: SVGSVGElement | null,
  fallbackGroups: readonly Element[]
): SVGSVGElement {
  const sideSvg = document.createElementNS(SVG_DIFF_NAMESPACE, 'svg') as unknown as SVGSVGElement;
  sideSvg.setAttribute('xmlns', SVG_DIFF_NAMESPACE);
  sideSvg.setAttribute('version', '1.1');
  sideSvg.setAttribute('class', 'viewer2d-split-svg');
  sideSvg.setAttribute('data-split-role', role);
  const vbMinX = formatViewer2dSvgNum(unified.minX);
  const vbMinY = formatViewer2dSvgNum(unified.minY);
  const vbW = formatViewer2dSvgNum(unified.width);
  const vbH = formatViewer2dSvgNum(unified.height);
  sideSvg.setAttribute('viewBox', `${vbMinX} ${vbMinY} ${vbW} ${vbH}`);
  sideSvg.setAttribute('width', `${vbW}${unified.unit}`);
  sideSvg.setAttribute('height', `${vbH}${unified.unit}`);
  sideSvg.style.display = 'block';
  sideSvg.style.overflow = 'visible';

  if (sourceEl) {
    for (const child of Array.from(sourceEl.children)) {
      if (child.localName.toLowerCase() === 'title') {
        continue;
      }
      sideSvg.appendChild(document.importNode(child, true));
    }
  } else {
    for (const grp of fallbackGroups) {
      const cloned = document.importNode(grp, true) as Element;
      cloned.removeAttribute('data-diff-layer');
      cloned.removeAttribute('display');
      sideSvg.appendChild(cloned);
    }
  }

  styleViewer2dNeutralSvgShapes(sideSvg, !sourceEl);
  return sideSvg;
}

/**
 * Interactive 2D SVG pan/zoom viewer for 2D OpenSCAD models (automatic fallback
 * when OpenSCAD reports the top-level object is 2D), including 3-layer boolean diffs
 * and synchronized Split Wipe comparison.
 */
export class Viewer2D {
  private readonly container: HTMLElement;
  private readonly inputAbort = new AbortController();
  private primaryPane: HTMLDivElement;
  private svgHost: HTMLDivElement;
  private splitBeforePane: HTMLDivElement;
  private splitBeforeHost: HTMLDivElement;
  private splitAfterPane: HTMLDivElement;
  private splitAfterHost: HTMLDivElement;
  private scale = 1;
  private offsetX = 0;
  private offsetY = 0;
  private dragging = false;
  private dragMoved = false;
  private downX = 0;
  private downY = 0;
  private lastX = 0;
  private lastY = 0;
  private isDiffModeActive = false;
  private diffLayerVisibility: DiffLayerVisibility = { ...DEFAULT_DIFF_LAYER_VISIBILITY };
  private splitWipeEnabled = false;
  private splitWipeRatio = 0.5;
  private splitWipeRightMode: SplitWipeRightMode = 'csg';
  private hasSplitBeforeSvg = false;
  private hasSplitAfterSvg = false;
  private isLightTheme = false;
  private themeOverride: boolean | null = null;

  // 2D SVG measurement parity (Issue #67 / F8)
  private measureMode = false;
  private measureAxisLock: MeasureAxisLock = 'free';
  private measureSnapEnabled = true;
  private measureFeatures: SvgMeasureFeatures = {
    vertices: [],
    midpoints: [],
    circles: [],
    unitToMm: 1,
  };
  private beforeMeasureFeatures: SvgMeasureFeatures | null = null;
  private afterMeasureFeatures: SvgMeasureFeatures | null = null;
  private measureP1Svg: Vec2 | null = null;
  private measureP2SvgRaw: Vec2 | null = null;
  private measureP2SvgEff: Vec2 | null = null;
  private measureState: MeasurementState = {
    p1: null,
    p2: null,
    distance: null,
    mode: '2pt',
    axisLock: 'free',
    snapEnabled: true,
  };
  private keptMeasurements: KeptMeasurement[] = [];
  private onMeasureChange?: (state: MeasurementState) => void;
  private onMeasureHover?: (hover: MeasureHoverState | null) => void;

  constructor(container: HTMLElement) {
    this.container = container;

    this.primaryPane = document.createElement('div');
    this.primaryPane.className = 'viewer2d-pane viewer2d-pane-primary';
    this.svgHost = document.createElement('div');
    this.svgHost.className = 'viewer2d-stage';
    this.primaryPane.appendChild(this.svgHost);

    this.splitBeforePane = document.createElement('div');
    this.splitBeforePane.className = 'viewer2d-pane viewer2d-pane-split-before';
    this.splitBeforePane.style.display = 'none';
    this.splitBeforeHost = document.createElement('div');
    this.splitBeforeHost.className = 'viewer2d-stage-before';
    this.splitBeforePane.appendChild(this.splitBeforeHost);

    this.splitAfterPane = document.createElement('div');
    this.splitAfterPane.className = 'viewer2d-pane viewer2d-pane-split-after';
    this.splitAfterPane.style.display = 'none';
    this.splitAfterHost = document.createElement('div');
    this.splitAfterHost.className = 'viewer2d-stage-after';
    this.splitAfterPane.appendChild(this.splitAfterHost);

    this.container.appendChild(this.primaryPane);
    this.container.appendChild(this.splitBeforePane);
    this.container.appendChild(this.splitAfterPane);

    this.isLightTheme = detectViewer2dLightTheme();
    this.bindEvents();
  }

  public isDiffMode(): boolean {
    return this.isDiffModeActive;
  }

  public getDiffLayerVisibility(): DiffLayerVisibility {
    return { ...this.diffLayerVisibility };
  }

  public setDiffLayerVisibility(vis: Partial<DiffLayerVisibility>): void {
    if (!vis || typeof vis !== 'object') {
      return;
    }
    if (typeof vis.unchanged === 'boolean') {
      this.diffLayerVisibility.unchanged = vis.unchanged;
    }
    if (typeof vis.added === 'boolean') {
      this.diffLayerVisibility.added = vis.added;
    }
    if (typeof vis.removed === 'boolean') {
      this.diffLayerVisibility.removed = vis.removed;
    }
    this.applyDiffLayerVisibility();
  }

  public setSplitWipeMode(
    enabled: boolean,
    ratio?: number,
    rightMode?: SplitWipeRightMode
  ): void {
    this.splitWipeEnabled = Boolean(enabled);
    if (typeof ratio === 'number' && Number.isFinite(ratio)) {
      this.splitWipeRatio = Math.max(0.05, Math.min(0.95, ratio));
    }
    if (rightMode === 'csg' || rightMode === 'after') {
      this.splitWipeRightMode = rightMode;
    }
    this.applySplitWipeLayout();
    this.renderMeasureSvgOverlay();
  }

  public setSplitWipeRatio(ratio: number): void {
    if (!Number.isFinite(ratio)) {
      return;
    }
    this.splitWipeRatio = Math.max(0.05, Math.min(0.95, ratio));
    this.applySplitWipeLayout();
  }

  public setSplitWipeRightMode(rightMode: SplitWipeRightMode): void {
    this.splitWipeRightMode = rightMode === 'after' ? 'after' : 'csg';
    this.applySplitWipeLayout();
    this.renderMeasureSvgOverlay();
  }

  public getSplitWipeState(): {
    enabled: boolean;
    ratio: number;
    rightMode: SplitWipeRightMode;
  } {
    return {
      enabled: this.splitWipeEnabled,
      ratio: this.splitWipeRatio,
      rightMode: this.splitWipeRightMode,
    };
  }

  private applySplitWipeLayout(): void {
    const active = this.splitWipeEnabled && this.isDiffModeActive && this.hasSplitBeforeSvg;
    if (!active) {
      this.primaryPane.style.display = 'flex';
      this.primaryPane.style.clipPath = '';
      this.splitBeforePane.style.display = 'none';
      this.splitBeforePane.style.clipPath = '';
      this.splitAfterPane.style.display = 'none';
      this.splitAfterPane.style.clipPath = '';
      this.renderMeasureSvgOverlay();
      return;
    }

    const leftPct = (this.splitWipeRatio * 100).toFixed(2);
    const rightClip = ((1 - this.splitWipeRatio) * 100).toFixed(2);

    this.splitBeforePane.style.display = 'flex';
    this.splitBeforePane.style.clipPath = `inset(0 ${rightClip}% 0 0)`;

    if (this.splitWipeRightMode === 'after' && this.hasSplitAfterSvg) {
      this.primaryPane.style.display = 'none';
      this.primaryPane.style.clipPath = '';
      this.splitAfterPane.style.display = 'flex';
      this.splitAfterPane.style.clipPath = `inset(0 0 0 ${leftPct}%)`;
    } else {
      this.splitAfterPane.style.display = 'none';
      this.splitAfterPane.style.clipPath = '';
      this.primaryPane.style.display = 'flex';
      this.primaryPane.style.clipPath = `inset(0 0 0 ${leftPct}%)`;
    }
    this.renderMeasureSvgOverlay();
  }

  public refreshThemeColors(isLightThemeOverride?: boolean): void {
    if (typeof isLightThemeOverride === 'boolean') {
      this.themeOverride = isLightThemeOverride;
      this.isLightTheme = isLightThemeOverride;
    } else {
      this.themeOverride = null;
      this.isLightTheme = detectViewer2dLightTheme();
    }
    if (!this.isDiffModeActive) {
      return;
    }
    const svg = this.svgHost.querySelector('svg[data-diff-svg="true"]');
    if (!svg) {
      return;
    }
    const palette = computeSvgDiffLayerPalette(this.isLightTheme);
    for (const role of SVG_DIFF_LAYER_ORDER) {
      const layer = findDirectDiffLayer(svg, role);
      if (layer) {
        applyDiffStyleToSvgSubtree(layer, palette[role], false);
      }
    }
  }

  public setLightTheme(isLight: boolean): void {
    this.refreshThemeColors(isLight);
  }

  public setSvg(svgText: string, preserveView: boolean): void {
    const { svgEl } = parseAndSanitizeViewer2dSvg(svgText, 'OpenSCAD returned invalid SVG output.');

    const imported = document.importNode(svgEl, true);
    imported.style.display = 'block';
    imported.style.overflow = 'visible';

    // Ensure high-contrast stroke/fill on dark VS Code themes with non-scaling stroke
    const shapes = imported.querySelectorAll(SVG_DIFF_SHAPE_SELECTOR);
    shapes.forEach((el) => {
      if (!el.getAttribute('fill') || el.getAttribute('fill') === 'lightgray') {
        el.setAttribute('fill', 'rgba(249, 215, 44, 0.85)');
      }
      el.setAttribute('stroke', '#38bdf8');
      el.setAttribute('vector-effect', 'non-scaling-stroke');
    });

    this.isDiffModeActive = false;
    this.hasSplitBeforeSvg = false;
    this.hasSplitAfterSvg = false;
    this.beforeMeasureFeatures = null;
    this.afterMeasureFeatures = null;
    this.diffLayerVisibility = { ...DEFAULT_DIFF_LAYER_VISIBILITY };
    this.svgHost.replaceChildren(imported);
    this.splitBeforeHost.replaceChildren();
    this.splitAfterHost.replaceChildren();
    this.updateMeasureFeaturesFromSvg(svgText);
    this.applySplitWipeLayout();
    this.renderMeasureSvgOverlay();

    if (!preserveView) {
      this.fitToView();
    } else {
      this.applyTransform();
    }
  }

  public setDiffSvgs(
    unchangedSvg: string,
    addedSvg: string,
    removedSvg: string,
    layerVis?: Partial<DiffLayerVisibility>,
    preserveView = false,
    beforeSvg?: string,
    afterSvg?: string
  ): void {
    const rawByRole: Record<DiffChannelRole, string> = {
      unchanged: unchangedSvg,
      removed: removedSvg,
      added: addedSvg,
    };

    const parsedChannels: Array<{
      role: DiffChannelRole;
      svgEl: SVGSVGElement | null;
      viewBox: SvgViewBox | null;
    }> = [];

    for (const role of SVG_DIFF_LAYER_ORDER) {
      const trimmed = (rawByRole[role] ?? '').trim();
      if (!trimmed) {
        parsedChannels.push({ role, svgEl: null, viewBox: null });
        continue;
      }
      const parsed = parseAndSanitizeViewer2dSvg(
        trimmed,
        'OpenSCAD returned invalid 2D diff SVG output.'
      );
      parsedChannels.push({ role, svgEl: parsed.svgEl, viewBox: parsed.viewBox });
    }

    const trimmedBefore = (beforeSvg ?? '').trim();
    const parsedBefore = trimmedBefore
      ? parseAndSanitizeViewer2dSvg(trimmedBefore, 'OpenSCAD returned invalid 2D diff SVG output.')
      : null;
    const trimmedAfter = (afterSvg ?? '').trim();
    const parsedAfter = trimmedAfter
      ? parseAndSanitizeViewer2dSvg(trimmedAfter, 'OpenSCAD returned invalid 2D diff SVG output.')
      : null;

    this.isLightTheme = this.themeOverride ?? detectViewer2dLightTheme();
    if (layerVis && typeof layerVis === 'object') {
      if (typeof layerVis.unchanged === 'boolean') {
        this.diffLayerVisibility.unchanged = layerVis.unchanged;
      }
      if (typeof layerVis.added === 'boolean') {
        this.diffLayerVisibility.added = layerVis.added;
      }
      if (typeof layerVis.removed === 'boolean') {
        this.diffLayerVisibility.removed = layerVis.removed;
      }
    }

    const unified = computeUnifiedSvgViewBox([
      ...parsedChannels.map((c) => c.viewBox),
      parsedBefore?.viewBox ?? null,
      parsedAfter?.viewBox ?? null,
    ]);
    const palette = computeSvgDiffLayerPalette(this.isLightTheme);

    const compositeSvg = document.createElementNS(SVG_DIFF_NAMESPACE, 'svg') as unknown as SVGSVGElement;
    compositeSvg.setAttribute('xmlns', SVG_DIFF_NAMESPACE);
    compositeSvg.setAttribute('version', '1.1');
    compositeSvg.setAttribute('class', 'viewer2d-diff-svg');
    compositeSvg.setAttribute('data-diff-svg', 'true');
    const vbMinX = formatViewer2dSvgNum(unified.minX);
    const vbMinY = formatViewer2dSvgNum(unified.minY);
    const vbW = formatViewer2dSvgNum(unified.width);
    const vbH = formatViewer2dSvgNum(unified.height);
    compositeSvg.setAttribute('viewBox', `${vbMinX} ${vbMinY} ${vbW} ${vbH}`);
    compositeSvg.setAttribute('width', `${vbW}${unified.unit}`);
    compositeSvg.setAttribute('height', `${vbH}${unified.unit}`);
    compositeSvg.style.display = 'block';
    compositeSvg.style.overflow = 'visible';

    const groupsByRole: Partial<Record<DiffChannelRole, Element>> = {};
    for (const channel of parsedChannels) {
      const group = document.createElementNS(SVG_DIFF_NAMESPACE, 'g');
      group.setAttribute('data-diff-layer', channel.role);
      if (channel.svgEl) {
        for (const child of Array.from(channel.svgEl.children)) {
          if (child.localName.toLowerCase() === 'title') {
            continue;
          }
          group.appendChild(document.importNode(child, true));
        }
        applyDiffStyleToSvgSubtree(group, palette[channel.role], true);
      }
      groupsByRole[channel.role] = group;
      compositeSvg.appendChild(group);
    }

    const beforeFallbackGroups = [groupsByRole.unchanged, groupsByRole.removed].filter(
      (g): g is Element => Boolean(g)
    );
    const afterFallbackGroups = [groupsByRole.unchanged, groupsByRole.added].filter(
      (g): g is Element => Boolean(g)
    );
    const splitBeforeSvg = buildUnifiedSplitSideSvg(
      'before',
      unified,
      parsedBefore?.svgEl ?? null,
      beforeFallbackGroups
    );
    const splitAfterSvg = buildUnifiedSplitSideSvg(
      'after',
      unified,
      parsedAfter?.svgEl ?? null,
      afterFallbackGroups
    );

    this.isDiffModeActive = true;
    this.hasSplitBeforeSvg = true;
    this.hasSplitAfterSvg = true;
    this.svgHost.replaceChildren(compositeSvg);
    this.splitBeforeHost.replaceChildren(splitBeforeSvg);
    this.splitAfterHost.replaceChildren(splitAfterSvg);
    const beforeMeasureSourceSvg =
      trimmedBefore || (removedSvg ?? '').trim() || (unchangedSvg ?? '').trim();
    const afterMeasureSourceSvg =
      trimmedAfter ||
      (addedSvg ?? '').trim() ||
      (unchangedSvg ?? '').trim() ||
      beforeMeasureSourceSvg;
    this.beforeMeasureFeatures = beforeMeasureSourceSvg
      ? svgMeasExtractFeatures(beforeMeasureSourceSvg)
      : null;
    this.afterMeasureFeatures = afterMeasureSourceSvg
      ? svgMeasExtractFeatures(afterMeasureSourceSvg)
      : null;
    this.updateMeasureFeaturesFromSvg(afterMeasureSourceSvg);
    this.applyDiffLayerVisibility();
    this.applySplitWipeLayout();
    this.renderMeasureSvgOverlay();

    if (!preserveView) {
      this.fitToView();
    } else {
      this.applyTransform();
    }
  }

  private applyDiffLayerVisibility(): void {
    const svg = this.svgHost.querySelector('svg[data-diff-svg="true"]');
    if (!svg) {
      return;
    }
    for (const role of SVG_DIFF_LAYER_ORDER) {
      const layer = findDirectDiffLayer(svg, role);
      if (!layer) {
        continue;
      }
      if (this.diffLayerVisibility[role]) {
        layer.removeAttribute('display');
      } else {
        layer.setAttribute('display', 'none');
      }
    }
  }

  public fitToView(): void {
    this.offsetX = 0;
    this.offsetY = 0;
    const svg =
      this.primaryPane.style.display === 'none'
        ? (this.splitAfterHost.querySelector('svg') ?? this.splitBeforeHost.querySelector('svg'))
        : this.svgHost.querySelector('svg');
    const cRect = this.container.getBoundingClientRect();
    if (svg && cRect.width > 0 && cRect.height > 0) {
      const sRect = svg.getBoundingClientRect();
      // Divide out current scale to obtain intrinsic SVG rendered size
      const baseW = sRect.width / Math.max(this.scale, 1e-4);
      const baseH = sRect.height / Math.max(this.scale, 1e-4);
      if (baseW > 0 && baseH > 0) {
        const fit = Math.min((cRect.width * 0.85) / baseW, (cRect.height * 0.85) / baseH);
        this.scale = Math.max(0.1, Math.min(50, fit));
      } else {
        this.scale = 1;
      }
    } else {
      this.scale = 1;
    }
    this.applyTransform();
  }

  public async capturePngBase64(maxWidth = 1280): Promise<string> {
    const svg = this.svgHost.querySelector('svg');
    if (!svg) {
      throw new Error('No 2D SVG model is currently displayed.');
    }
    const serialized = new XMLSerializer().serializeToString(svg);
    const blob = new Blob([serialized], { type: 'image/svg+xml;charset=utf-8' });
    let url: string;
    try {
      url = URL.createObjectURL(blob);
    } catch {
      throw new Error('SVG snapshot rasterization is blocked by sandbox CSP.');
    }
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const image = new Image();
        image.onload = () => resolve(image);
        image.onerror = () =>
          reject(new Error('Failed to rasterize SVG to PNG (possibly blocked by sandbox CSP).'));
        image.src = url;
      });
      const safeMax = Math.max(1, Math.round(maxWidth));
      const rawW = Math.max(1, img.naturalWidth || Math.min(1024, safeMax));
      const rawH = Math.max(1, img.naturalHeight || Math.min(1024, safeMax));
      const maxDim = Math.max(rawW, rawH);
      const minDim = Math.min(rawW, rawH);
      let scaleFactor = 1;
      if (maxDim > safeMax) {
        scaleFactor = safeMax / maxDim;
      } else if (maxDim < 256 && minDim > 0) {
        scaleFactor = Math.min(256 / maxDim, safeMax / maxDim);
      }
      const width = Math.max(1, Math.min(safeMax, Math.round(rawW * scaleFactor)));
      const height = Math.max(1, Math.min(safeMax, Math.round(rawH * scaleFactor)));
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        throw new Error('Failed to create 2D canvas context for PNG export.');
      }
      const fallbackBg = this.isLightTheme ? '#ffffff' : '#1e1e1e';
      let bg = fallbackBg;
      if (this.themeOverride === null && typeof getComputedStyle === 'function' && typeof document !== 'undefined' && document.body) {
        const computed = getComputedStyle(document.body);
        const cssBg = computed.getPropertyValue('--vscode-editor-background').trim();
        bg =
          cssBg ||
          (computed.backgroundColor && computed.backgroundColor !== 'rgba(0, 0, 0, 0)'
            ? computed.backgroundColor
            : fallbackBg);
      }
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, width, height);
      ctx.drawImage(img, 0, 0, width, height);
      try {
        return canvas.toDataURL('image/png').replace(/^data:image\/png;base64,/, '');
      } catch {
        throw new Error('Canvas PNG export was blocked by sandbox security policy.');
      }
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  public setOnMeasureChange(cb: ((state: MeasurementState) => void) | undefined): void {
    this.onMeasureChange = cb;
  }

  public setOnMeasureHover(cb: ((hover: MeasureHoverState | null) => void) | undefined): void {
    this.onMeasureHover = cb;
  }

  public setMeasureMode(enabled: boolean, clearExisting = true): void {
    this.measureMode = enabled;
    this.container.style.cursor = enabled ? 'crosshair' : 'grab';
    if (!enabled) {
      this.onMeasureHover?.(null);
      if (clearExisting) {
        this.clearMeasurement();
      }
    } else {
      this.measureState = {
        ...this.measureState,
        mode: '2pt',
        axisLock: this.measureAxisLock,
        snapEnabled: this.measureSnapEnabled,
      };
      this.onMeasureChange?.(this.measureState);
    }
  }

  public setMeasureAxisLock(axis: MeasureAxisLock): void {
    const safeAxis: MeasureAxisLock = axis === 'z' ? 'free' : axis;
    this.measureAxisLock = safeAxis;
    if (this.measureP1Svg && this.measureP2SvgRaw) {
      const locked = svgMeasApplyAxisLock(
        this.measureP1Svg,
        this.measureP2SvgRaw,
        safeAxis,
        this.measureFeatures.unitToMm
      );
      this.measureP2SvgEff = locked.p2SvgEffective;
      this.measureState = {
        ...this.measureState,
        axisLock: safeAxis,
        p2: [locked.p2ScadEffective[0], locked.p2ScadEffective[1], 0],
        distance: locked.distanceMm,
      };
      this.renderMeasureSvgOverlay();
      this.onMeasureChange?.(this.measureState);
    } else {
      this.measureState = { ...this.measureState, axisLock: safeAxis };
      this.onMeasureChange?.(this.measureState);
    }
  }

  public getMeasureAxisLock(): MeasureAxisLock {
    return this.measureAxisLock;
  }

  public setMeasureSnapEnabled(enabled: boolean): void {
    this.measureSnapEnabled = enabled;
    this.measureState = { ...this.measureState, snapEnabled: enabled };
    this.onMeasureChange?.(this.measureState);
  }

  public getMeasureSnapEnabled(): boolean {
    return this.measureSnapEnabled;
  }

  public getMeasurementState(): MeasurementState {
    return this.measureState;
  }

  public setKeptMeasurements(kept: readonly KeptMeasurement[]): void {
    this.keptMeasurements = kept.filter((m) => Boolean(m.is2d));
    this.renderMeasureSvgOverlay();
  }

  public clearMeasurement(): void {
    this.measureP1Svg = null;
    this.measureP2SvgRaw = null;
    this.measureP2SvgEff = null;
    this.measureState = {
      p1: null,
      p2: null,
      distance: null,
      mode: '2pt',
      axisLock: this.measureAxisLock,
      snapEnabled: this.measureSnapEnabled,
    };
    this.renderMeasureSvgOverlay();
    this.onMeasureChange?.(this.measureState);
  }

  public updateMeasureFeaturesFromSvg(svgText: string): void {
    this.measureFeatures = svgMeasExtractFeatures(svgText);
    this.measureP1Svg = null;
    this.measureP2SvgRaw = null;
    this.measureP2SvgEff = null;
    this.measureState = {
      p1: null,
      p2: null,
      distance: null,
      mode: '2pt',
      axisLock: this.measureAxisLock,
      snapEnabled: this.measureSnapEnabled,
    };
  }

  private toDetectedCircle3d(c: SvgCircleFeature | undefined): DetectedCircleFeature | null {
    if (!c) return null;
    return {
      id: c.id,
      center: [c.scadCenter[0], c.scadCenter[1], 0],
      normal: [0, 0, 1],
      radius: c.radiusMm,
      diameter: c.diameterMm,
      segments: c.segments,
      lowResolution: c.lowResolution,
      flatToFlatErrorPct: (1 - Math.cos(Math.PI / c.segments)) * 100,
      rimPoints: [],
    };
  }

  private getActiveOverlaySvg(): SVGSVGElement | null {
    if (this.primaryPane.style.display === 'none') {
      return (
        (this.splitAfterHost.querySelector('svg') as SVGSVGElement | null) ??
        (this.splitBeforeHost.querySelector('svg') as SVGSVGElement | null)
      );
    }
    return this.svgHost.querySelector('svg') as SVGSVGElement | null;
  }

  private clientToSvgCoords(clientX: number, clientY: number): { svgX: number; svgY: number; unitsPerPx: number } | null {
    const svg = this.getActiveOverlaySvg();
    if (!svg || typeof svg.getBoundingClientRect !== 'function') return null;
    const rect = svg.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const vb = parseSvgViewBox(
      svg.getAttribute('viewBox'),
      svg.getAttribute('width'),
      svg.getAttribute('height')
    );
    if (!vb || vb.width <= 0 || vb.height <= 0) return null;
    const svgX = vb.minX + ((clientX - rect.left) / rect.width) * vb.width;
    const svgY = vb.minY + ((clientY - rect.top) / rect.height) * vb.height;
    const unitsPerPx = Math.max(vb.width / rect.width, vb.height / rect.height);
    return { svgX, svgY, unitsPerPx };
  }

  private getMeasureFeaturesAtClientX(clientX: number): SvgMeasureFeatures {
    if (this.splitWipeEnabled && this.isDiffModeActive && this.hasSplitBeforeSvg) {
      const rect = this.container.getBoundingClientRect();
      if (rect.width > 0) {
        const normX = (clientX - rect.left) / rect.width;
        if (normX < this.splitWipeRatio) {
          return this.beforeMeasureFeatures ?? this.measureFeatures;
        }
        return this.afterMeasureFeatures ?? this.measureFeatures;
      }
    }
    return this.measureFeatures;
  }

  private renderMeasureSvgOverlay(): void {
    for (const host of [this.svgHost, this.splitBeforeHost, this.splitAfterHost]) {
      const hostSvg = host.querySelector('svg');
      const existing = hostSvg?.querySelector('g[data-measure-overlay="true"]');
      if (existing && existing.parentNode) {
        existing.parentNode.removeChild(existing);
      }
    }
    const svg = this.getActiveOverlaySvg();
    if (!svg || typeof document === 'undefined' || typeof document.createElementNS !== 'function') {
      return;
    }
    if (!this.measureP1Svg && this.keptMeasurements.length === 0) {
      return;
    }

    const svgNS = 'http://www.w3.org/2000/svg';
    const g = document.createElementNS(svgNS, 'g');
    g.setAttribute('data-measure-overlay', 'true');
    g.setAttribute('pointer-events', 'none');

    const mkLine = (x1: number, y1: number, x2: number, y2: number, stroke: string, dash?: string) => {
      const l = document.createElementNS(svgNS, 'line');
      l.setAttribute('x1', x1.toFixed(3));
      l.setAttribute('y1', y1.toFixed(3));
      l.setAttribute('x2', x2.toFixed(3));
      l.setAttribute('y2', y2.toFixed(3));
      l.setAttribute('stroke', stroke);
      l.setAttribute('stroke-width', '1.8');
      l.setAttribute('vector-effect', 'non-scaling-stroke');
      if (dash) l.setAttribute('stroke-dasharray', dash);
      return l;
    };

    const u = Math.max(1e-6, this.measureFeatures.unitToMm);
    // Kept M1..M5 2D measurements (burned into SVG snapshots!)
    for (const km of this.keptMeasurements) {
      if (!km.p2) continue;
      const x1 = km.p1[0] / u;
      const y1 = -km.p1[1] / u;
      const x2 = km.p2[0] / u;
      const y2 = -km.p2[1] / u;
      g.appendChild(mkLine(x1, y1, x2, y2, this.isLightTheme ? '#0284c7' : '#38bdf8', '4 3'));
      const txt = document.createElementNS(svgNS, 'text');
      txt.setAttribute('x', ((x1 + x2) * 0.5).toFixed(3));
      txt.setAttribute('y', ((y1 + y2) * 0.5).toFixed(3));
      txt.setAttribute('fill', this.isLightTheme ? '#0f172a' : '#f8fafc');
      txt.setAttribute('font-size', '3');
      txt.setAttribute('font-family', 'monospace');
      txt.textContent = `${km.id}: ${km.label}`;
      g.appendChild(txt);
    }

    // Active 2D measurement + Red ΔX / Green ΔY orthogonal guides
    if (this.measureP1Svg && this.measureP2SvgEff) {
      const [x1, y1] = this.measureP1Svg;
      const [x2, y2] = this.measureP2SvgEff;
      if (Math.abs(x2 - x1) > 1e-4) {
        g.appendChild(mkLine(x1, y1, x2, y1, this.isLightTheme ? '#dc2626' : '#f87171', '3 2'));
      }
      if (Math.abs(y2 - y1) > 1e-4) {
        g.appendChild(mkLine(x2, y1, x2, y2, this.isLightTheme ? '#16a34a' : '#4ade80', '3 2'));
      }
      g.appendChild(mkLine(x1, y1, x2, y2, this.isLightTheme ? '#0284c7' : '#00e5ff'));
    }

    svg.appendChild(g);

    // Dual-pane mirror: while Split Wipe is active, mirror the overlay group into splitBeforeHost
    // so measurements remain continuous across the vertical wipe divider.
    if (this.splitWipeEnabled && this.isDiffModeActive && this.hasSplitBeforeSvg) {
      const splitBeforeSvg = this.splitBeforeHost.querySelector('svg') as SVGSVGElement | null;
      if (splitBeforeSvg && splitBeforeSvg !== svg && typeof g.cloneNode === 'function') {
        splitBeforeSvg.appendChild(g.cloneNode(true));
      }
    }
  }

  private handleMeasureClick(clientX: number, clientY: number): void {
    const mapped = this.clientToSvgCoords(clientX, clientY);
    if (!mapped) return;
    const activeFeatures = this.getMeasureFeaturesAtClientX(clientX);
    const snapped = svgMeasSnapPoint(
      mapped.svgX,
      mapped.svgY,
      activeFeatures,
      mapped.unitsPerPx,
      this.measureSnapEnabled
    );

    if (!this.measureP1Svg || this.measureP2SvgEff) {
      this.measureP1Svg = snapped.svgPoint;
      this.measureP2SvgRaw = null;
      this.measureP2SvgEff = null;
      this.measureState = {
        p1: [snapped.scadPoint[0], snapped.scadPoint[1], 0],
        p2: null,
        distance: null,
        mode: '2pt',
        axisLock: this.measureAxisLock,
        snapEnabled: this.measureSnapEnabled,
        snap1: snapped.snapKind as MeasureSnapKind,
        snap2: null,
        circle1: this.toDetectedCircle3d(snapped.circle),
        circle2: null,
      };
    } else {
      const locked = svgMeasApplyAxisLock(
        this.measureP1Svg,
        snapped.svgPoint,
        this.measureAxisLock,
        activeFeatures.unitToMm
      );
      this.measureP2SvgRaw = snapped.svgPoint;
      this.measureP2SvgEff = locked.p2SvgEffective;
      this.measureState = {
        p1: [locked.p1Scad[0], locked.p1Scad[1], 0],
        p2: [locked.p2ScadEffective[0], locked.p2ScadEffective[1], 0],
        p2Raw: [snapped.scadPoint[0], snapped.scadPoint[1], 0],
        distance: locked.distanceMm,
        mode: '2pt',
        axisLock: this.measureAxisLock,
        snapEnabled: this.measureSnapEnabled,
        snap1: this.measureState.snap1 ?? 'surface',
        snap2: snapped.snapKind as MeasureSnapKind,
        circle1: this.measureState.circle1 ?? null,
        circle2: this.toDetectedCircle3d(snapped.circle),
      };
      this.onMeasureHover?.(null);
    }

    this.renderMeasureSvgOverlay();
    this.onMeasureChange?.(this.measureState);
  }

  private handleMeasureHover(clientX: number, clientY: number): void {
    const mapped = this.clientToSvgCoords(clientX, clientY);
    if (!mapped) {
      this.onMeasureHover?.(null);
      return;
    }
    const activeFeatures = this.getMeasureFeaturesAtClientX(clientX);
    const snapped = svgMeasSnapPoint(
      mapped.svgX,
      mapped.svgY,
      activeFeatures,
      mapped.unitsPerPx,
      this.measureSnapEnabled
    );
    const cRect = this.container.getBoundingClientRect();
    let liveDistance: number | null = null;
    if (this.measureP1Svg && !this.measureP2SvgEff) {
      liveDistance = svgMeasApplyAxisLock(
        this.measureP1Svg,
        snapped.svgPoint,
        this.measureAxisLock,
        activeFeatures.unitToMm
      ).distanceMm;
    }
    this.onMeasureHover?.({
      point: [snapped.scadPoint[0], snapped.scadPoint[1], 0],
      screenX: clientX - cRect.left,
      screenY: clientY - cRect.top,
      snapKind: snapped.snapKind,
      mode: '2pt',
      liveDistance,
      circle: this.toDetectedCircle3d(snapped.circle),
    });
  }

  private applyTransform(): void {
    const transform = `translate(${this.offsetX}px, ${this.offsetY}px) scale(${this.scale})`;
    this.svgHost.style.transform = transform;
    this.splitBeforeHost.style.transform = transform;
    this.splitAfterHost.style.transform = transform;
  }

  private endDrag(pointerId: number): void {
    this.dragging = false;
    if (this.container.hasPointerCapture(pointerId)) {
      this.container.releasePointerCapture(pointerId);
    }
  }

  public dispose(): void {
    this.inputAbort.abort();
    this.svgHost.replaceChildren();
    this.splitBeforeHost.replaceChildren();
    this.splitAfterHost.replaceChildren();
  }

  private bindEvents(): void {
    const signal = this.inputAbort.signal;
    this.container.addEventListener(
      'pointerdown',
      (e) => {
        this.dragging = true;
        this.dragMoved = false;
        this.downX = e.clientX;
        this.downY = e.clientY;
        this.lastX = e.clientX;
        this.lastY = e.clientY;
        this.container.setPointerCapture(e.pointerId);
      },
      { signal }
    );

    this.container.addEventListener(
      'pointermove',
      (e) => {
        if (!this.dragging) {
          if (this.measureMode) {
            this.handleMeasureHover(e.clientX, e.clientY);
          }
          return;
        }
        if (!this.dragMoved && Math.hypot(e.clientX - this.downX, e.clientY - this.downY) > 4) {
          this.dragMoved = true;
        }
        if (!this.measureMode || this.dragMoved) {
          this.offsetX += e.clientX - this.lastX;
          this.offsetY += e.clientY - this.lastY;
          this.applyTransform();
        }
        this.lastX = e.clientX;
        this.lastY = e.clientY;
      },
      { signal }
    );

    this.container.addEventListener(
      'pointerleave',
      () => {
        if (this.measureMode) {
          this.onMeasureHover?.(null);
        }
      },
      { signal }
    );

    this.container.addEventListener(
      'pointerup',
      (e) => {
        const wasClick = !this.dragMoved && e.button === 0;
        this.endDrag(e.pointerId);
        if (wasClick && this.measureMode) {
          this.handleMeasureClick(e.clientX, e.clientY);
        }
      },
      { signal }
    );

    this.container.addEventListener(
      'pointercancel',
      (e) => {
        this.endDrag(e.pointerId);
      },
      { signal }
    );

    this.container.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const factor = e.deltaY > 0 ? 0.88 : 1.14;
        this.scale = Math.max(0.1, Math.min(50, this.scale * factor));
        this.applyTransform();
      },
      { passive: false, signal }
    );
  }
}
