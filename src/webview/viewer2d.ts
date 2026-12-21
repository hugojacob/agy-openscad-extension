// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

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
  'a',
  'base',
  'use',
]);

function sanitizeSvgElement(root: SVGSVGElement): void {
  const toRemove: Element[] = [];
  const all = [root, ...Array.from(root.querySelectorAll('*'))];

  for (const el of all) {
    if (FORBIDDEN_SVG_TAGS.has(el.localName.toLowerCase())) {
      toRemove.push(el);
      continue;
    }
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      // Strip all ASCII control characters & whitespace before checking URI schemes
      const normalizedVal = attr.value.replace(/[\u0000-\u0020]+/g, '').toLowerCase();
      if (name.startsWith('on') || name === 'style') {
        el.removeAttribute(attr.name);
        continue;
      }
      if (
        (name === 'href' || name === 'xlink:href' || name === 'src') &&
        !normalizedVal.startsWith('#')
      ) {
        el.removeAttribute(attr.name);
      }
    }
  }

  for (const el of toRemove) {
    el.remove();
  }
}

/**
 * Interactive 2D SVG pan/zoom viewer for 2D OpenSCAD models (automatic fallback
 * when OpenSCAD reports the top-level object is 2D).
 */
export class Viewer2D {
  private readonly container: HTMLElement;
  private svgHost: HTMLDivElement;
  private scale = 1;
  private offsetX = 0;
  private offsetY = 0;
  private dragging = false;
  private lastX = 0;
  private lastY = 0;

  constructor(container: HTMLElement) {
    this.container = container;
    this.svgHost = document.createElement('div');
    this.svgHost.className = 'viewer2d-stage';
    this.container.appendChild(this.svgHost);
    this.bindEvents();
  }

  public setSvg(svgText: string, preserveView: boolean): void {
    const parser = new DOMParser();
    const parsedDoc = parser.parseFromString(svgText, 'image/svg+xml');
    const parseError = parsedDoc.querySelector('parsererror');
    const rootEl = parsedDoc.documentElement;

    if (parseError || !rootEl || rootEl.localName.toLowerCase() !== 'svg') {
      throw new Error('OpenSCAD returned invalid SVG output.');
    }

    const svgEl = rootEl as unknown as SVGSVGElement;
    sanitizeSvgElement(svgEl);

    const imported = document.importNode(svgEl, true);
    imported.style.display = 'block';
    imported.style.overflow = 'visible';

    // Ensure high-contrast stroke/fill on dark VS Code themes with non-scaling stroke
    const shapes = imported.querySelectorAll('path, polygon, circle, rect, polyline, line, ellipse');
    shapes.forEach((el) => {
      if (!el.getAttribute('fill') || el.getAttribute('fill') === 'lightgray') {
        el.setAttribute('fill', 'rgba(249, 215, 44, 0.85)');
      }
      el.setAttribute('stroke', '#38bdf8');
      el.setAttribute('vector-effect', 'non-scaling-stroke');
    });

    this.svgHost.replaceChildren(imported);

    if (!preserveView) {
      this.fitToView();
    } else {
      this.applyTransform();
    }
  }

  public fitToView(): void {
    this.offsetX = 0;
    this.offsetY = 0;
    const svg = this.svgHost.querySelector('svg');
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
      const bg = getComputedStyle(document.body).getPropertyValue('--vscode-editor-background') || '#1e1e1e';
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

  private applyTransform(): void {
    this.svgHost.style.transform = `translate(${this.offsetX}px, ${this.offsetY}px) scale(${this.scale})`;
  }

  private endDrag(pointerId: number): void {
    this.dragging = false;
    if (this.container.hasPointerCapture(pointerId)) {
      this.container.releasePointerCapture(pointerId);
    }
  }

  private bindEvents(): void {
    this.container.addEventListener('pointerdown', (e) => {
      this.dragging = true;
      this.lastX = e.clientX;
      this.lastY = e.clientY;
      this.container.setPointerCapture(e.pointerId);
    });

    this.container.addEventListener('pointermove', (e) => {
      if (!this.dragging) {
        return;
      }
      this.offsetX += e.clientX - this.lastX;
      this.offsetY += e.clientY - this.lastY;
      this.lastX = e.clientX;
      this.lastY = e.clientY;
      this.applyTransform();
    });

    this.container.addEventListener('pointerup', (e) => {
      this.endDrag(e.pointerId);
    });

    this.container.addEventListener('pointercancel', (e) => {
      this.endDrag(e.pointerId);
    });

    this.container.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const factor = e.deltaY > 0 ? 0.88 : 1.14;
        this.scale = Math.max(0.1, Math.min(50, this.scale * factor));
        this.applyTransform();
      },
      { passive: false }
    );
  }
}
