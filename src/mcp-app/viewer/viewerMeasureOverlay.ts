// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import { formatMeasureLength } from '../../shared/cadMeasure.ts';
import type { MeasureHoverState, MeasureOverlayFrame } from '../../webview/renderer3d.ts';
import { vdom } from './viewerDom.ts';
import { vstate } from './viewerState.ts';

export function formatSnapBadge(kind: string | null | undefined): string {
  if (kind === 'vertex') return 'Vtx';
  if (kind === 'midpoint') return 'Mid';
  if (kind === 'center') return 'Cen';
  if (kind === 'rim') return 'Rim';
  if (kind === 'face_center') return 'Fac';
  if (kind === 'surface') return 'Surf';
  return '';
}

export function getSnapMarkerColor(kind: string, isLight: boolean): string {
  if (kind === 'vertex') return isLight ? '#0284c7' : '#38bdf8';
  if (kind === 'midpoint') return isLight ? '#d97706' : '#fbbf24';
  if (kind === 'center') return isLight ? '#db2777' : '#ec4899';
  if (kind === 'rim') return isLight ? '#db2777' : '#f472b6';
  if (kind === 'face_center') return isLight ? '#059669' : '#10b981';
  return isLight ? '#475569' : '#cbd5e1';
}


export function appendMeasureSvgNode(
  parent: SVGElement,
  tag: string,
  attrs: Record<string, string | number>
): SVGElement {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  parent.appendChild(el);
  return el;
}

export function renderMeasureLoupe(
  frame: MeasureOverlayFrame,
  isLight: boolean,
  svg: SVGSVGElement
): void {
  if (!vdom.measureLoupeCanvas) return;
  const cursor = frame.cursor;
  if (!frame.settings.loupeEnabled || !cursor || frame.isDragging || frame.width <= 0 || frame.height <= 0) {
    vdom.measureLoupeCanvas.classList.add('hidden');
    return;
  }
  const cx = cursor.x;
  const cy = cursor.y;
  const size = 148;
  const r = size / 2;
  const lx = cx > frame.width - 210 ? cx - 108 : cx + 108;
  const ly = cy < 165 ? cy + 92 : cy - 86;
  const ang = Math.atan2(ly - cy, lx - cx);
  appendMeasureSvgNode(svg, 'line', {
    x1: cx.toFixed(1),
    y1: cy.toFixed(1),
    x2: (lx - Math.cos(ang) * r).toFixed(1),
    y2: (ly - Math.sin(ang) * r).toFixed(1),
    stroke: frame.subMode === 'wall' ? '#ec4899' : isLight ? '#0284c7' : '#38bdf8',
    'stroke-width': '1.3',
    'stroke-dasharray': '3 3',
    opacity: '0.78',
  });

  vdom.measureLoupeCanvas.classList.remove('hidden');
  vdom.measureLoupeCanvas.style.left = `${(lx - r).toFixed(1)}px`;
  vdom.measureLoupeCanvas.style.top = `${(ly - r).toFixed(1)}px`;

  const ctx = vdom.measureLoupeCanvas.getContext('2d');
  if (!ctx) return;
  const zoom = frame.settings.loupeZoom;
  const dprX = vdom.canvas3d.width / Math.max(1, frame.width);
  const dprY = vdom.canvas3d.height / Math.max(1, frame.height);
  const srcW = (size / zoom) * dprX;
  const srcH = (size / zoom) * dprY;

  ctx.clearRect(0, 0, size, size);
  ctx.save();
  ctx.beginPath();
  ctx.arc(r, r, r - 2, 0, Math.PI * 2);
  ctx.clip();
  ctx.fillStyle = isLight ? '#f8fafc' : '#0f172a';
  ctx.fillRect(0, 0, size, size);
  try {
    ctx.drawImage(
      vdom.canvas3d,
      cx * dprX - srcW * 0.5,
      cy * dprY - srcH * 0.5,
      srcW,
      srcH,
      0,
      0,
      size,
      size
    );
  } catch {
    // Ignore transient zero-sized canvas frames
  }

  // Magnified highlighted circle rims inside the loupe
  for (const rim of frame.circleRims) {
    if (!rim.highlighted && !rim.radiusActive) continue;
    if (rim.points.length < 3) continue;
    ctx.beginPath();
    for (let i = 0; i < rim.points.length; i++) {
      const pt = rim.points[i];
      const dx = r + (pt[0] - cx) * zoom;
      const dy = r + (pt[1] - cy) * zoom;
      if (i === 0) ctx.moveTo(dx, dy);
      else ctx.lineTo(dx, dy);
    }
    ctx.closePath();
    ctx.strokeStyle = isLight ? '#db2777' : '#f43f5e';
    ctx.lineWidth = Math.max(1.8, Math.min(3.5, frame.settings.lineWidth * 0.85));
    ctx.stroke();
  }

  // Magnified snap candidates inside the loupe
  for (const cand of frame.candidates) {
    const dx = r + (cand.x - cx) * zoom;
    const dy = r + (cand.y - cy) * zoom;
    if (dx < -14 || dx > size + 14 || dy < -14 || dy > size + 14) continue;
    const col = getSnapMarkerColor(cand.kind, isLight);
    ctx.save();
    ctx.globalAlpha = Math.max(0.55, cand.opacity);
    ctx.beginPath();
    ctx.arc(dx, dy, cand.locked ? 7.2 : 5.2, 0, Math.PI * 2);
    ctx.fillStyle = isLight ? '#ffffff' : '#0f172a';
    ctx.fill();
    ctx.beginPath();
    ctx.arc(dx, dy, cand.locked ? 5.0 : 3.6, 0, Math.PI * 2);
    ctx.fillStyle = col;
    ctx.fill();
    ctx.strokeStyle = isLight ? '#0f172a' : '#ffffff';
    ctx.lineWidth = 1.2;
    ctx.stroke();
    ctx.restore();
  }

  // Precision center crosshair
  ctx.strokeStyle = isLight ? 'rgba(255,255,255,0.85)' : 'rgba(15,23,42,0.85)';
  ctx.lineWidth = 2.6;
  ctx.beginPath();
  ctx.moveTo(r - 11, r);
  ctx.lineTo(r + 11, r);
  ctx.moveTo(r, r - 11);
  ctx.lineTo(r, r + 11);
  ctx.stroke();
  ctx.strokeStyle = isLight ? '#0284c7' : '#38bdf8';
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  ctx.moveTo(r - 10, r);
  ctx.lineTo(r + 10, r);
  ctx.moveTo(r, r - 10);
  ctx.lineTo(r, r + 10);
  ctx.stroke();

  // Zoom pill inside bottom of loupe
  ctx.fillStyle = isLight ? 'rgba(241,245,249,0.92)' : 'rgba(15,23,42,0.86)';
  ctx.beginPath();
  ctx.roundRect(r - 22, size - 22, 44, 15, 7);
  ctx.fill();
  ctx.fillStyle = isLight ? '#0284c7' : '#38bdf8';
  ctx.font = 'bold 9.5px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(`${zoom.toFixed(1)}×`, r, size - 14.5);

  ctx.restore();

  // Outer bezel ring
  ctx.beginPath();
  ctx.arc(r, r, r - 1.5, 0, Math.PI * 2);
  ctx.strokeStyle = isLight ? '#0284c7' : '#38bdf8';
  ctx.lineWidth = 2;
  ctx.stroke();
}

export function renderMeasureOverlayFrame(frame: MeasureOverlayFrame | null): void {
  if (!vdom.measureOverlay || !vdom.measureReticleSvg) return;
  if (vstate.currentMode !== '3d') {
    if (vdom.measureLoupeCanvas) vdom.measureLoupeCanvas.classList.add('hidden');
    return;
  }
  const hasActiveLine = Boolean(frame?.activeLine);
  const hasCandidates = Boolean(frame && frame.candidates.length > 0);
  const hasRims = Boolean(frame && frame.circleRims.length > 0);
  const hasEdges = Boolean(frame && frame.hoveredFaceEdges.length > 0);
  if (!frame || (!vstate.measureMode && !hasActiveLine)) {
    vdom.measureReticleSvg.textContent = '';
    if (vdom.measureLoupeCanvas) vdom.measureLoupeCanvas.classList.add('hidden');
    if (!vstate.measureMode) {
      vdom.measureOverlay.classList.add('hidden');
      if (vdom.measureHoverPill) vdom.measureHoverPill.classList.add('hidden');
    }
    return;
  }
  if (!hasActiveLine && !hasCandidates && !hasRims && !hasEdges && !frame.cursor) {
    vdom.measureReticleSvg.textContent = '';
    if (vdom.measureLoupeCanvas) vdom.measureLoupeCanvas.classList.add('hidden');
    return;
  }

  vdom.measureOverlay.classList.remove('hidden');
  vdom.measureReticleSvg.textContent = '';

  const isLight =
    document.documentElement.dataset.theme === 'light' ||
    Boolean(document.body?.classList.contains('theme-light'));
  const halo = isLight ? '#ffffff' : '#0f172a';
  const lw = frame.settings.lineWidth;

  // 1. Face Auto-Reveal hovered face edges
  if (frame.hoveredFaceEdges.length > 0) {
    const faceStroke = isLight ? 'rgba(2, 132, 199, 0.42)' : 'rgba(56, 189, 248, 0.36)';
    for (const seg of frame.hoveredFaceEdges) {
      appendMeasureSvgNode(vdom.measureReticleSvg, 'line', {
        x1: seg[0].toFixed(1),
        y1: seg[1].toFixed(1),
        x2: seg[2].toFixed(1),
        y2: seg[3].toFixed(1),
        stroke: faceStroke,
        'stroke-width': '1.25',
        'stroke-linecap': 'round',
      });
    }
  }

  // 2. Highlighted 3D Circle Borders (Rim)
  for (const rim of frame.circleRims) {
    const segs =
      rim.segments && rim.segments.length > 0
        ? rim.segments
        : rim.points.length >= 3
          ? [rim.points]
          : [];
    const tag = rim.closed === false ? 'polyline' : 'polygon';
    for (const seg of segs) {
      if (seg.length < (tag === 'polygon' ? 3 : 2)) continue;
      const ptsAttr = seg.map((p) => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ');
      if (rim.highlighted || rim.radiusActive) {
        appendMeasureSvgNode(vdom.measureReticleSvg, tag, {
          points: ptsAttr,
          fill: 'none',
          stroke: halo,
          'stroke-width': (Math.max(2.0, lw * 0.9) + 2.4).toFixed(1),
          'stroke-linejoin': 'round',
          opacity: '0.88',
        });
        appendMeasureSvgNode(vdom.measureReticleSvg, tag, {
          points: ptsAttr,
          fill: 'none',
          stroke: isLight ? '#db2777' : '#f43f5e',
          'stroke-width': Math.max(2.0, lw * 0.9).toFixed(1),
          'stroke-linejoin': 'round',
        });
      } else if (rim.onHoveredFace) {
        appendMeasureSvgNode(vdom.measureReticleSvg, tag, {
          points: ptsAttr,
          fill: 'none',
          stroke: isLight ? 'rgba(219, 39, 119, 0.55)' : 'rgba(244, 114, 182, 0.55)',
          'stroke-width': '1.4',
          'stroke-dasharray': '4 3',
          'stroke-linejoin': 'round',
        });
      }
    }
  }

  // 3. 4-Tier Snap Candidates (Vtx / Mid / Cen / Rim / Fac)
  for (const cand of frame.candidates) {
    const col = getSnapMarkerColor(cand.kind, isLight);
    const x = cand.x;
    const y = cand.y;
    const sc = cand.scale;
    const op = cand.opacity.toFixed(2);

    if (cand.kind === 'vertex') {
      const r = (4.2 * sc).toFixed(1);
      appendMeasureSvgNode(vdom.measureReticleSvg, 'circle', {
        cx: x.toFixed(1),
        cy: y.toFixed(1),
        r,
        fill: col,
        stroke: halo,
        'stroke-width': cand.locked ? '2.2' : '1.6',
        opacity: op,
      });
    } else if (cand.kind === 'midpoint') {
      const s = 4.8 * sc;
      appendMeasureSvgNode(vdom.measureReticleSvg, 'polygon', {
        points: `${x.toFixed(1)},${(y - s).toFixed(1)} ${(x + s).toFixed(1)},${y.toFixed(1)} ${x.toFixed(1)},${(y + s).toFixed(1)} ${(x - s).toFixed(1)},${y.toFixed(1)}`,
        fill: col,
        stroke: halo,
        'stroke-width': cand.locked ? '2.0' : '1.5',
        opacity: op,
      });
    } else if (cand.kind === 'center') {
      const rOut = (5.6 * sc).toFixed(1);
      const rIn = (2.1 * sc).toFixed(1);
      appendMeasureSvgNode(vdom.measureReticleSvg, 'circle', {
        cx: x.toFixed(1),
        cy: y.toFixed(1),
        r: rOut,
        fill: 'none',
        stroke: halo,
        'stroke-width': '3.0',
        opacity: op,
      });
      appendMeasureSvgNode(vdom.measureReticleSvg, 'circle', {
        cx: x.toFixed(1),
        cy: y.toFixed(1),
        r: rOut,
        fill: 'none',
        stroke: col,
        'stroke-width': '1.6',
        opacity: op,
      });
      appendMeasureSvgNode(vdom.measureReticleSvg, 'circle', {
        cx: x.toFixed(1),
        cy: y.toFixed(1),
        r: rIn,
        fill: col,
        opacity: op,
      });
    } else if (cand.kind === 'rim') {
      const r = (4.6 * sc).toFixed(1);
      appendMeasureSvgNode(vdom.measureReticleSvg, 'circle', {
        cx: x.toFixed(1),
        cy: y.toFixed(1),
        r,
        fill: col,
        stroke: halo,
        'stroke-width': '2.2',
        opacity: op,
      });
    } else if (cand.kind === 'face_center') {
      const half = 4.4 * sc;
      appendMeasureSvgNode(vdom.measureReticleSvg, 'rect', {
        x: (x - half).toFixed(1),
        y: (y - half).toFixed(1),
        width: (half * 2).toFixed(1),
        height: (half * 2).toFixed(1),
        rx: '1.5',
        fill: isLight ? 'rgba(255,255,255,0.88)' : 'rgba(15,23,42,0.85)',
        stroke: halo,
        'stroke-width': '2.8',
        opacity: op,
      });
      appendMeasureSvgNode(vdom.measureReticleSvg, 'rect', {
        x: (x - half).toFixed(1),
        y: (y - half).toFixed(1),
        width: (half * 2).toFixed(1),
        height: (half * 2).toFixed(1),
        rx: '1.5',
        fill: 'none',
        stroke: col,
        'stroke-width': '1.6',
        opacity: op,
      });
      const cr = 2.6 * sc;
      appendMeasureSvgNode(vdom.measureReticleSvg, 'path', {
        d: `M ${(x - cr).toFixed(1)} ${y.toFixed(1)} L ${(x + cr).toFixed(1)} ${y.toFixed(1)} M ${x.toFixed(1)} ${(y - cr).toFixed(1)} L ${x.toFixed(1)} ${(y + cr).toFixed(1)}`,
        stroke: col,
        'stroke-width': '1.5',
        'stroke-linecap': 'round',
        opacity: op,
      });
    }
  }

  // 4. Optional Cursor-to-Snap Tether
  if (frame.settings.showTether && frame.cursor && frame.lockedSnap) {
    const tdx = frame.lockedSnap.x - frame.cursor.x;
    const tdy = frame.lockedSnap.y - frame.cursor.y;
    if (Math.hypot(tdx, tdy) > 6) {
      const col = getSnapMarkerColor(frame.lockedSnap.kind, isLight);
      appendMeasureSvgNode(vdom.measureReticleSvg, 'line', {
        x1: frame.cursor.x.toFixed(1),
        y1: frame.cursor.y.toFixed(1),
        x2: frame.lockedSnap.x.toFixed(1),
        y2: frame.lockedSnap.y.toFixed(1),
        stroke: halo,
        'stroke-width': '3.0',
        'stroke-dasharray': '3 3',
        opacity: '0.7',
      });
      appendMeasureSvgNode(vdom.measureReticleSvg, 'line', {
        x1: frame.cursor.x.toFixed(1),
        y1: frame.cursor.y.toFixed(1),
        x2: frame.lockedSnap.x.toFixed(1),
        y2: frame.lockedSnap.y.toFixed(1),
        stroke: col,
        'stroke-width': '1.4',
        'stroke-dasharray': '3 3',
      });
    }
  }

  // 5. Active Measurement Line & Badge (drawn on top of snap dots with true 1.0-5.0 px Line Width)
  const line = frame.activeLine;
  if (line) {
    const strokeCol =
      line.kind === 'radius'
        ? isLight
          ? '#db2777'
          : '#f43f5e'
        : line.kind === 'wall'
          ? isLight
            ? '#be185d'
            : '#f472b6'
          : line.kind === 'angle'
            ? isLight
              ? '#0284c7'
              : '#38bdf8'
            : isLight
              ? '#0284c7'
              : '#38bdf8';
    const dash = line.preview ? '6 4' : '';

    const reticleSvg = vdom.measureReticleSvg;
    const drawStyledSegment = (
      x1: number,
      y1: number,
      x2: number,
      y2: number,
      widthPx: number,
      col: string,
      dashArr = ''
    ) => {
      const haloAttrs: Record<string, string | number> = {
        x1: x1.toFixed(1),
        y1: y1.toFixed(1),
        x2: x2.toFixed(1),
        y2: y2.toFixed(1),
        stroke: halo,
        'stroke-width': (widthPx + 2.6).toFixed(1),
        'stroke-linecap': 'round',
        opacity: '0.88',
      };
      const mainAttrs: Record<string, string | number> = {
        x1: x1.toFixed(1),
        y1: y1.toFixed(1),
        x2: x2.toFixed(1),
        y2: y2.toFixed(1),
        stroke: col,
        'stroke-width': widthPx.toFixed(1),
        'stroke-linecap': 'round',
      };
      if (dashArr) {
        haloAttrs['stroke-dasharray'] = dashArr;
        mainAttrs['stroke-dasharray'] = dashArr;
      }
      appendMeasureSvgNode(reticleSvg, 'line', haloAttrs);
      appendMeasureSvgNode(reticleSvg, 'line', mainAttrs);
    };

    if (line.kind === 'angle' && line.apex) {
      drawStyledSegment(line.apex[0], line.apex[1], line.p1[0], line.p1[1], lw, strokeCol);
      if (line.p2) {
        drawStyledSegment(line.apex[0], line.apex[1], line.p2[0], line.p2[1], lw, strokeCol, dash);
      }
      const arcSegs =
        line.arcSegments && line.arcSegments.length > 0
          ? line.arcSegments
          : line.arcPoints && line.arcPoints.length >= 2
            ? [line.arcPoints]
            : [];
      for (const seg of arcSegs) {
        if (seg.length < 2) continue;
        const arcPts = seg.map((p) => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ');
        appendMeasureSvgNode(vdom.measureReticleSvg, 'polyline', {
          points: arcPts,
          fill: 'none',
          stroke: halo,
          'stroke-width': (Math.max(1.5, lw * 0.8) + 2.2).toFixed(1),
          'stroke-linecap': 'round',
          'stroke-linejoin': 'round',
          opacity: '0.85',
        });
        appendMeasureSvgNode(vdom.measureReticleSvg, 'polyline', {
          points: arcPts,
          fill: 'none',
          stroke: isLight ? '#d97706' : '#fbbf24',
          'stroke-width': Math.max(1.5, lw * 0.8).toFixed(1),
          'stroke-linecap': 'round',
          'stroke-linejoin': 'round',
        });
      }
      const endR = Math.max(3.6, lw * 1.15);
      for (const pt of [line.p1, line.apex, ...(line.p2 ? [line.p2] : [])]) {
        appendMeasureSvgNode(vdom.measureReticleSvg, 'circle', {
          cx: pt[0].toFixed(1),
          cy: pt[1].toFixed(1),
          r: endR.toFixed(1),
          fill: strokeCol,
          stroke: halo,
          'stroke-width': '1.8',
        });
      }
    } else if (line.p2) {
      drawStyledSegment(line.p1[0], line.p1[1], line.p2[0], line.p2[1], lw, strokeCol, dash);
      const endR = Math.max(3.8, lw * 1.2);
      for (const pt of [line.p1, line.p2]) {
        appendMeasureSvgNode(vdom.measureReticleSvg, 'circle', {
          cx: pt[0].toFixed(1),
          cy: pt[1].toFixed(1),
          r: endR.toFixed(1),
          fill: strokeCol,
          stroke: halo,
          'stroke-width': '1.8',
        });
      }
    } else {
      const endR = Math.max(4.0, lw * 1.2);
      appendMeasureSvgNode(vdom.measureReticleSvg, 'circle', {
        cx: line.p1[0].toFixed(1),
        cy: line.p1[1].toFixed(1),
        r: endR.toFixed(1),
        fill: strokeCol,
        stroke: halo,
        'stroke-width': '1.8',
      });
    }

    if (line.badgeAnchor && line.badgeText) {
      const bx = Math.max(44, Math.min(frame.width - 44, line.badgeAnchor[0]));
      const by = Math.max(18, Math.min(frame.height - 18, line.badgeAnchor[1]));
      const textLen = Math.max(46, line.badgeText.length * 6.8 + 14);
      appendMeasureSvgNode(vdom.measureReticleSvg, 'rect', {
        x: (bx - textLen * 0.5).toFixed(1),
        y: (by - 10).toFixed(1),
        width: textLen.toFixed(1),
        height: '20',
        rx: '10',
        fill: isLight ? 'rgba(255, 255, 255, 0.94)' : 'rgba(15, 23, 42, 0.92)',
        stroke: strokeCol,
        'stroke-width': '1.3',
      });
      const txt = appendMeasureSvgNode(vdom.measureReticleSvg, 'text', {
        x: bx.toFixed(1),
        y: (by + 3.5).toFixed(1),
        'text-anchor': 'middle',
        fill: isLight ? '#0f172a' : '#f8fafc',
        'font-size': '10.5',
        'font-weight': '700',
        'font-family': 'ui-monospace, SFMono-Regular, Menlo, monospace',
      });
      txt.textContent = line.badgeText;
    }
  }

  // 6. Precision Loupe (3D only)
  renderMeasureLoupe(frame, isLight, vdom.measureReticleSvg);
}

export function renderMeasureReticleSvg(hover: MeasureHoverState | null): void {
  if (!vdom.measureOverlay || !vdom.measureReticleSvg || !vdom.measureHoverPill) return;
  if (!hover || !vstate.measureMode) {
    vdom.measureHoverPill.classList.add('hidden');
    if (vstate.currentMode === '2d') {
      vdom.measureOverlay.classList.add('hidden');
      vdom.measureReticleSvg.textContent = '';
    }
    return;
  }

  vdom.measureOverlay.classList.remove('hidden');
  const x = hover.screenX;
  const y = hover.screenY;

  // In 2D mode, render the 2D SVG reticle here; in 3D mode, renderMeasureOverlayFrame owns #measure-reticle-svg.
  if (vstate.currentMode === '2d') {
    vdom.measureReticleSvg.textContent = '';
    const svgNS = 'http://www.w3.org/2000/svg';
    const isLight =
      document.documentElement.dataset.theme === 'light' ||
      Boolean(document.body?.classList.contains('theme-light'));
    const halo = isLight ? '#ffffff' : '#0f172a';
    if (hover.snapKind === 'vertex') {
      const col = isLight ? '#0284c7' : '#38bdf8';
      const bg = document.createElementNS(svgNS, 'circle');
      bg.setAttribute('cx', x.toFixed(1));
      bg.setAttribute('cy', y.toFixed(1));
      bg.setAttribute('r', '6');
      bg.setAttribute('fill', col);
      bg.setAttribute('stroke', halo);
      bg.setAttribute('stroke-width', '2');
      vdom.measureReticleSvg.appendChild(bg);
    } else if (hover.snapKind === 'midpoint') {
      const col = isLight ? '#d97706' : '#fbbf24';
      const poly = document.createElementNS(svgNS, 'polygon');
      poly.setAttribute(
        'points',
        `${x.toFixed(1)},${(y - 7).toFixed(1)} ${(x + 7).toFixed(1)},${y.toFixed(1)} ${x.toFixed(1)},${(y + 7).toFixed(1)} ${(x - 7).toFixed(1)},${y.toFixed(1)}`
      );
      poly.setAttribute('fill', col);
      poly.setAttribute('stroke', halo);
      poly.setAttribute('stroke-width', '1.8');
      vdom.measureReticleSvg.appendChild(poly);
    } else if (hover.snapKind === 'center') {
      const col = isLight ? '#db2777' : '#ec4899';
      const outer = document.createElementNS(svgNS, 'circle');
      outer.setAttribute('cx', x.toFixed(1));
      outer.setAttribute('cy', y.toFixed(1));
      outer.setAttribute('r', '7.5');
      outer.setAttribute('fill', 'none');
      outer.setAttribute('stroke', halo);
      outer.setAttribute('stroke-width', '3');
      const ring = document.createElementNS(svgNS, 'circle');
      ring.setAttribute('cx', x.toFixed(1));
      ring.setAttribute('cy', y.toFixed(1));
      ring.setAttribute('r', '7.5');
      ring.setAttribute('fill', 'none');
      ring.setAttribute('stroke', col);
      ring.setAttribute('stroke-width', '1.8');
      const dot = document.createElementNS(svgNS, 'circle');
      dot.setAttribute('cx', x.toFixed(1));
      dot.setAttribute('cy', y.toFixed(1));
      dot.setAttribute('r', '2.5');
      dot.setAttribute('fill', col);
      vdom.measureReticleSvg.append(outer, ring, dot);
    } else {
      const col = isLight ? '#475569' : '#cbd5e1';
      const outer = document.createElementNS(svgNS, 'circle');
      outer.setAttribute('cx', x.toFixed(1));
      outer.setAttribute('cy', y.toFixed(1));
      outer.setAttribute('r', '5.5');
      outer.setAttribute('fill', 'none');
      outer.setAttribute('stroke', halo);
      outer.setAttribute('stroke-width', '2.8');
      const ring = document.createElementNS(svgNS, 'circle');
      ring.setAttribute('cx', x.toFixed(1));
      ring.setAttribute('cy', y.toFixed(1));
      ring.setAttribute('r', '5.5');
      ring.setAttribute('fill', 'none');
      ring.setAttribute('stroke', col);
      ring.setAttribute('stroke-width', '1.5');
      vdom.measureReticleSvg.append(outer, ring);
    }
  }

  // Format cursor tooltip pill
  const parts: string[] = [];
  if (hover.mode === 'wall') {
    const src = hover.wallSourceLabel ? ` (${hover.wallSourceLabel})` : '';
    if (hover.wallResult) {
      parts.push(`Wall${src}: ${formatMeasureLength(hover.wallResult.thickness, vstate.measureUnit)}`);
    } else {
      parts.push(`Wall${src}: —`);
    }
  } else {
    parts.push(formatSnapBadge(hover.snapKind));
    if (hover.radiusResult) {
      parts.push(`R ${formatMeasureLength(hover.radiusResult.radius, vstate.measureUnit)}`);
    } else if (hover.circle) {
      parts.push(
        hover.snapKind === 'rim'
          ? `R ${formatMeasureLength(hover.circle.radius, vstate.measureUnit)}`
          : `Ø${formatMeasureLength(hover.circle.diameter, vstate.measureUnit)}`
      );
    } else if (hover.snapKind === 'face_center') {
      parts.push('Surface Center');
    }
    if (hover.anglePlaneLabel) {
      parts.push(hover.anglePlaneLabel);
    } else if (!hover.radiusResult && hover.liveDistance !== null) {
      parts.push(formatMeasureLength(hover.liveDistance, vstate.measureUnit));
    }
  }
  vdom.measureHoverPill.textContent = parts.filter(Boolean).join(' · ');
  vdom.measureHoverPill.classList.remove('hidden');

  const vpW = Math.max(120, vdom.viewportContainer.clientWidth);
  const vpH = Math.max(120, vdom.viewportContainer.clientHeight);
  const pillW = Math.max(64, vdom.measureHoverPill.offsetWidth || 96);
  const pillH = Math.max(20, vdom.measureHoverPill.offsetHeight || 22);
  const loupeActive = vstate.currentMode === '3d' && vstate.measureVisualSettings.loupeEnabled;
  const clampedX = Math.max(8, Math.min(vpW - pillW - 8, x + 14));
  const rawY = loupeActive ? y + 18 : y - pillH - 10;
  const clampedY = Math.max(8, Math.min(vpH - pillH - 8, rawY));
  vdom.measureHoverPill.style.transform = `translate(${clampedX.toFixed(0)}px, ${clampedY.toFixed(0)}px)`;
}

export function handleMeasureHover(hover: MeasureHoverState | null): void {
  renderMeasureReticleSvg(hover);
}
