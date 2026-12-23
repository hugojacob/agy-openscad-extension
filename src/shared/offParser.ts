// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import type { BoundingBox } from './protocol.ts';

export interface ParsedMesh {
  /** Flat-shaded triangle vertex positions: [x0, y0, z0, x1, y1, z1, ...] */
  positions: Float32Array;
  /** Per-vertex normals matching positions */
  normals: Float32Array;
  /** Per-vertex RGBA colors (0..1) matching positions */
  colors: Float32Array;
  /** Deduplicated line segment pairs for wireframe/edge overlay: [x0, y0, z0, x1, y1, z1, ...] */
  edgePositions: Float32Array;
  /** Deduplicated mesh vertices [x0, y0, z0, ...] retained from OFF vertex table */
  uniqueVertices?: Float32Array;
  /** Per-triangle vertex indices [i0, i1, i2, ...] indexing into uniqueVertices */
  triangleVertexIndices?: Uint32Array;
  /** Deduplicated undirected polygon boundary edge vertex index pairs [lo, hi, ...] */
  boundaryEdgeIndices?: Uint32Array;
  triangleCount: number;
  vertexCount: number;
  bounds: BoundingBox;
}

/** Default OpenSCAD warm yellow-gold color when no per-face color() is specified */
const DEFAULT_COLOR: [number, number, number, number] = [0.976, 0.843, 0.173, 1.0];

interface TokenWithLine {
  value: string;
  line: number;
}

/**
 * Parses an ASCII OFF / COFF / NOFF / STOFF mesh produced by OpenSCAD `--export-format=off`.
 * Handles optional per-vertex attributes (ST, C, N, 4), arbitrary whitespace/wrapping,
 * per-face RGB/RGBA colors (0..255 or 0..1), n-gon fan triangulation, flat normals,
 * deduplicated wireframe edges, and exact bounding box metrics.
 */
export function parseOffMesh(offText: string): ParsedMesh {
  const tokens: TokenWithLine[] = [];
  const rawLines = offText.split(/\r?\n/);

  for (let lineIdx = 0; lineIdx < rawLines.length; lineIdx++) {
    const rawLine = rawLines[lineIdx];
    const commentIdx = rawLine.indexOf('#');
    const cleaned = (commentIdx >= 0 ? rawLine.slice(0, commentIdx) : rawLine).trim();
    if (!cleaned) {
      continue;
    }
    const parts = cleaned.split(/\s+/);
    for (const p of parts) {
      if (p) {
        tokens.push({ value: p, line: lineIdx });
      }
    }
  }

  if (tokens.length === 0) {
    throw new Error('Empty OFF mesh data');
  }

  let cursor = 0;
  const headerRaw = tokens[cursor].value;
  const headerMatch = headerRaw.match(/^(ST)?(C)?(N)?(4)?(n)?OFF(\d.*)?$/i);
  if (!headerMatch) {
    throw new Error(`Invalid OFF header: "${headerRaw}"`);
  }

  const hasTex = Boolean(headerMatch[1]);
  const hasVertColor = Boolean(headerMatch[2]);
  const hasVertNormal = Boolean(headerMatch[3]);
  const hasHomogeneous = Boolean(headerMatch[4]);
  const hasNDim = Boolean(headerMatch[5]);

  if (headerMatch[6]) {
    tokens[cursor] = { value: headerMatch[6], line: tokens[cursor].line };
  } else {
    cursor++;
  }

  let coordCount = hasHomogeneous ? 4 : 3;
  if (hasNDim) {
    if (cursor >= tokens.length) {
      throw new Error('Truncated nOFF dimension header');
    }
    const ndim = parseInt(tokens[cursor++].value, 10);
    if (!Number.isInteger(ndim) || ndim < 3) {
      throw new Error(`Unsupported nOFF dimension: ${ndim}`);
    }
    coordCount = ndim;
  }

  if (cursor + 3 > tokens.length) {
    throw new Error('Truncated OFF header counts');
  }

  const numVertices = parseInt(tokens[cursor++].value, 10);
  const numFaces = parseInt(tokens[cursor++].value, 10);
  // numEdges (unused)
  cursor++;

  if (
    !Number.isInteger(numVertices) ||
    !Number.isInteger(numFaces) ||
    numVertices < 0 ||
    numFaces < 0
  ) {
    throw new Error('Invalid OFF vertex/face counts');
  }

  const extraFloatsPerVertex =
    (coordCount - 3) + (hasVertNormal ? 3 : 0) + (hasVertColor ? 4 : 0) + (hasTex ? 2 : 0);
  const floatsPerVertex = 3 + extraFloatsPerVertex;

  const vertices = new Float64Array(numVertices * 3);
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  for (let i = 0; i < numVertices; i++) {
    if (cursor + floatsPerVertex > tokens.length) {
      throw new Error(`Truncated OFF vertex data at vertex ${i}`);
    }
    const x = parseFloat(tokens[cursor].value);
    const y = parseFloat(tokens[cursor + 1].value);
    const z = parseFloat(tokens[cursor + 2].value);
    cursor += floatsPerVertex;

    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      throw new Error(`Invalid non-finite vertex coordinate at vertex ${i}`);
    }

    vertices[i * 3] = x;
    vertices[i * 3 + 1] = y;
    vertices[i * 3 + 2] = z;

    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }

  const posList: number[] = [];
  const normList: number[] = [];
  const colorList: number[] = [];
  const edgeList: number[] = [];
  const boundaryEdgeIdxList: number[] = [];
  const triIdxList: number[] = [];
  const seenEdges = new Set<string>();

  for (let f = 0; f < numFaces && cursor < tokens.length; f++) {
    const faceLine = tokens[cursor].line;
    const n = parseInt(tokens[cursor++].value, 10);
    if (!Number.isInteger(n) || n < 3 || cursor + n > tokens.length) {
      while (cursor < tokens.length && tokens[cursor].line === faceLine) {
        cursor++;
      }
      continue;
    }

    const faceIndices: number[] = [];
    for (let k = 0; k < n; k++) {
      faceIndices.push(parseInt(tokens[cursor++].value, 10));
    }

    // Consume optional trailing per-face color tokens on the same line
    const colorTokens: string[] = [];
    while (cursor < tokens.length && tokens[cursor].line === faceLine) {
      colorTokens.push(tokens[cursor++].value);
    }

    // Parse optional per-face color (RGB or RGBA)
    let r = DEFAULT_COLOR[0];
    let g = DEFAULT_COLOR[1];
    let b = DEFAULT_COLOR[2];
    let a = DEFAULT_COLOR[3];
    if (colorTokens.length >= 3) {
      const cr = parseFloat(colorTokens[0]);
      const cg = parseFloat(colorTokens[1]);
      const cb = parseFloat(colorTokens[2]);
      const ca = colorTokens.length >= 4 ? parseFloat(colorTokens[3]) : undefined;

      if (
        Number.isFinite(cr) &&
        Number.isFinite(cg) &&
        Number.isFinite(cb) &&
        (ca === undefined || Number.isFinite(ca))
      ) {
        const allIntegerSyntax =
          !colorTokens[0].includes('.') &&
          !colorTokens[1].includes('.') &&
          !colorTokens[2].includes('.') &&
          (colorTokens.length < 4 || !colorTokens[3].includes('.'));
        const isByteRange =
          cr > 1 || cg > 1 || cb > 1 || (ca !== undefined && ca > 1) || allIntegerSyntax;

        if (isByteRange) {
          r = clamp01(cr / 255);
          g = clamp01(cg / 255);
          b = clamp01(cb / 255);
          a = ca !== undefined ? clamp01(ca / 255) : 1.0;
        } else {
          r = clamp01(cr);
          g = clamp01(cg);
          b = clamp01(cb);
          a = ca !== undefined ? clamp01(ca) : 1.0;
        }
      }
    }

    const isValidIndex = (idx: number): boolean =>
      Number.isInteger(idx) && idx >= 0 && idx < numVertices;

    // Collect deduplicated undirected polygon boundary edges for wireframe overlay
    for (let k = 0; k < n; k++) {
      const i0 = faceIndices[k];
      const i1 = faceIndices[(k + 1) % n];
      if (!isValidIndex(i0) || !isValidIndex(i1)) {
        continue;
      }
      const lo = i0 < i1 ? i0 : i1;
      const hi = i0 < i1 ? i1 : i0;
      const edgeKey = `${lo}:${hi}`;
      if (seenEdges.has(edgeKey)) {
        continue;
      }
      seenEdges.add(edgeKey);
      boundaryEdgeIdxList.push(lo, hi);
      edgeList.push(
        vertices[i0 * 3],
        vertices[i0 * 3 + 1],
        vertices[i0 * 3 + 2],
        vertices[i1 * 3],
        vertices[i1 * 3 + 1],
        vertices[i1 * 3 + 2]
      );
    }

    // Fan-triangulate polygon: (v0, v[k], v[k+1])
    const i0 = faceIndices[0];
    if (!isValidIndex(i0)) {
      continue;
    }
    const x0 = vertices[i0 * 3];
    const y0 = vertices[i0 * 3 + 1];
    const z0 = vertices[i0 * 3 + 2];

    for (let k = 1; k < n - 1; k++) {
      const i1 = faceIndices[k];
      const i2 = faceIndices[k + 1];
      if (!isValidIndex(i1) || !isValidIndex(i2)) {
        continue;
      }
      const x1 = vertices[i1 * 3];
      const y1 = vertices[i1 * 3 + 1];
      const z1 = vertices[i1 * 3 + 2];
      const x2 = vertices[i2 * 3];
      const y2 = vertices[i2 * 3 + 1];
      const z2 = vertices[i2 * 3 + 2];

      // Flat face normal: normalize((v1 - v0) x (v2 - v0))
      const ux = x1 - x0;
      const uy = y1 - y0;
      const uz = z1 - z0;
      const vx = x2 - x0;
      const vy = y2 - y0;
      const vz = z2 - z0;
      let nx = uy * vz - uz * vy;
      let ny = uz * vx - ux * vz;
      let nz = ux * vy - uy * vx;
      const len = Math.hypot(nx, ny, nz);
      if (len > 1e-12) {
        nx /= len;
        ny /= len;
        nz /= len;
      } else {
        nx = 0;
        ny = 0;
        nz = 1;
      }

      posList.push(x0, y0, z0, x1, y1, z1, x2, y2, z2);
      normList.push(nx, ny, nz, nx, ny, nz, nx, ny, nz);
      colorList.push(r, g, b, a, r, g, b, a, r, g, b, a);
      triIdxList.push(i0, i1, i2);
    }
  }

  if (!Number.isFinite(minX)) {
    minX = minY = minZ = 0;
    maxX = maxY = maxZ = 0;
  }

  const sizeX = maxX - minX;
  const sizeY = maxY - minY;
  const sizeZ = maxZ - minZ;
  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const cz = (minZ + maxZ) * 0.5;
  const radius = Math.max(0.5, Math.hypot(sizeX, sizeY, sizeZ) * 0.5);

  return {
    positions: new Float32Array(posList),
    normals: new Float32Array(normList),
    colors: new Float32Array(colorList),
    edgePositions: new Float32Array(edgeList),
    uniqueVertices: new Float32Array(vertices),
    triangleVertexIndices: new Uint32Array(triIdxList),
    boundaryEdgeIndices: new Uint32Array(boundaryEdgeIdxList),
    triangleCount: posList.length / 9,
    vertexCount: numVertices,
    bounds: {
      min: [minX, minY, minZ],
      max: [maxX, maxY, maxZ],
      size: [sizeX, sizeY, sizeZ],
      center: [cx, cy, cz],
      radius,
    },
  };
}

function clamp01(v: number): number {
  if (!Number.isFinite(v)) {
    return 1;
  }
  return v < 0 ? 0 : v > 1 ? 1 : v;
}
