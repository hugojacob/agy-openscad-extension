// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

export type HostThemeKind = 'light' | 'dark';

/**
 * Complete set of 13 CSS custom properties bridging Antigravity Light/Dark host themes
 * onto styles.css (5 base surface/text/border tokens + 8 button/input/widget/panel tokens).
 */
export const LIGHT_THEME_CSS_TOKENS: Readonly<Record<string, string>> = {
  '--vscode-editor-background': '#ffffff',
  '--vscode-editor-foreground': '#1e293b',
  '--vscode-sideBar-background': '#f8fafc',
  '--vscode-editorGroupHeader-tabsBackground': '#f1f5f9',
  '--vscode-panel-border': '#cbd5e1',
  '--vscode-button-secondaryBackground': '#e2e8f0',
  '--vscode-button-secondaryForeground': '#0f172a',
  '--vscode-button-secondaryHoverBackground': '#cbd5e1',
  '--vscode-editorWidget-background': '#ffffff',
  '--vscode-input-background': '#ffffff',
  '--vscode-input-foreground': '#0f172a',
  '--vscode-input-border': '#cbd5e1',
  '--vscode-panel-background': '#f8fafc',
};

export const DARK_THEME_CSS_TOKENS: Readonly<Record<string, string>> = {
  '--vscode-editor-background': '#1e1e1e',
  '--vscode-editor-foreground': '#d4d4d4',
  '--vscode-sideBar-background': '#252526',
  '--vscode-editorGroupHeader-tabsBackground': '#252526',
  '--vscode-panel-border': '#3c3c3c',
  '--vscode-button-secondaryBackground': '#3a3d41',
  '--vscode-button-secondaryForeground': '#cccccc',
  '--vscode-button-secondaryHoverBackground': '#45494e',
  '--vscode-editorWidget-background': '#252526',
  '--vscode-input-background': '#3c3c3c',
  '--vscode-input-foreground': '#cccccc',
  '--vscode-input-border': '#555555',
  '--vscode-panel-background': '#1e1e1e',
};

/**
 * Resolves the complete CSS variable map for an Antigravity hostContext update.
 * Base Light/Dark tokens are applied first, then any host-supplied CSS variables overlay them.
 */
export function resolveHostThemeCssVars(
  theme: unknown,
  hostVars?: Record<string, string>
): Record<string, string> {
  const resolved: Record<string, string> = {};

  if (theme === 'light') {
    Object.assign(resolved, LIGHT_THEME_CSS_TOKENS);
  } else if (theme === 'dark') {
    Object.assign(resolved, DARK_THEME_CSS_TOKENS);
  }

  if (hostVars && typeof hostVars === 'object') {
    for (const [k, v] of Object.entries(hostVars)) {
      if (k.startsWith('--') && typeof v === 'string') {
        resolved[k] = v;
      }
    }
    if (hostVars['--color-background-primary'] && !hostVars['--vscode-editor-background']) {
      resolved['--vscode-editor-background'] = hostVars['--color-background-primary'];
      if (!hostVars['--vscode-input-background']) {
        resolved['--vscode-input-background'] = hostVars['--color-background-primary'];
      }
    }
    if (hostVars['--color-background-secondary']) {
      if (!hostVars['--vscode-sideBar-background']) {
        resolved['--vscode-sideBar-background'] = hostVars['--color-background-secondary'];
      }
      if (!hostVars['--vscode-editorGroupHeader-tabsBackground']) {
        resolved['--vscode-editorGroupHeader-tabsBackground'] =
          hostVars['--color-background-secondary'];
      }
      if (!hostVars['--vscode-panel-background']) {
        resolved['--vscode-panel-background'] = hostVars['--color-background-secondary'];
      }
      if (!hostVars['--vscode-editorWidget-background']) {
        resolved['--vscode-editorWidget-background'] = hostVars['--color-background-secondary'];
      }
    }
    if (hostVars['--color-text-primary']) {
      if (!hostVars['--vscode-editor-foreground']) {
        resolved['--vscode-editor-foreground'] = hostVars['--color-text-primary'];
      }
      if (!hostVars['--vscode-input-foreground']) {
        resolved['--vscode-input-foreground'] = hostVars['--color-text-primary'];
      }
      if (!hostVars['--vscode-button-secondaryForeground']) {
        resolved['--vscode-button-secondaryForeground'] = hostVars['--color-text-primary'];
      }
    }
    if (hostVars['--color-border-primary']) {
      if (!hostVars['--vscode-panel-border']) {
        resolved['--vscode-panel-border'] = hostVars['--color-border-primary'];
      }
      if (!hostVars['--vscode-input-border']) {
        resolved['--vscode-input-border'] = hostVars['--color-border-primary'];
      }
    }
  }

  return resolved;
}

/**
 * Returns theme-adaptive RGBA wireframe edge color for LINE_FS uColorOverride
 * (0 ms theme swap with zero VBO rebuilds).
 */
export function computeThemeEdgeColor(isLightTheme: boolean): [number, number, number, number] {
  return isLightTheme ? [0.12, 0.16, 0.22, 0.72] : [0.88, 0.92, 0.97, 0.68];
}

export interface XRayPalette {
  /** Fresnel silhouette rim RGB color (0..1) */
  rimColor: [number, number, number];
  /** Head-on translucent core alpha (fresnel = 0, 0..1) */
  baseAlpha: number;
  /** Grazing-angle Fresnel silhouette alpha (fresnel = 1, 0..1) */
  rimAlpha: number;
}

export interface DiffSolidPalette {
  unchanged: [number, number, number, number];
  added: [number, number, number, number];
  removed: [number, number, number, number];
  unchangedEdge: [number, number, number];
  addedEdge: [number, number, number];
  removedEdge: [number, number, number];
}

export interface DiffXRayPalettes {
  unchanged: XRayPalette;
  added: XRayPalette;
  removed: XRayPalette;
}

/**
 * Returns theme-adaptive X-Ray Fresnel rim RGB color, core alpha, and rim alpha so
 * translucent shells stay crisp over both dark and light viewport backgrounds.
 */
export function computeXRayPalette(isLightTheme: boolean): XRayPalette {
  return isLightTheme
    ? { rimColor: [0.06, 0.42, 0.78], baseAlpha: 0.26, rimAlpha: 0.81 }
    : { rimColor: [0.42, 0.86, 1.0], baseAlpha: 0.22, rimAlpha: 0.77 };
}

/**
 * Returns theme-calibrated 3-channel solid diff colors (muted neutral slate unchanged,
 * solid emerald added, translucent ghost crimson removed) and matching edge colors.
 */
export function computeDiffSolidPalette(isLightTheme: boolean): DiffSolidPalette {
  if (isLightTheme) {
    return {
      unchanged: [0.46, 0.5, 0.56, 1.0],
      added: [0.09, 0.64, 0.33, 1.0],
      removed: [0.84, 0.16, 0.22, 0.42],
      unchangedEdge: [0.18, 0.22, 0.28],
      addedEdge: [0.04, 0.34, 0.17],
      removedEdge: [0.56, 0.08, 0.12],
    };
  }
  return {
    unchanged: [0.56, 0.6, 0.66, 1.0],
    added: [0.18, 0.82, 0.44, 1.0],
    removed: [0.94, 0.28, 0.32, 0.38],
    unchangedEdge: [0.8, 0.84, 0.9],
    addedEdge: [0.58, 0.96, 0.72],
    removedEdge: [1.0, 0.58, 0.6],
  };
}

/**
 * Returns theme-calibrated 3-color semantic Fresnel X-Ray palettes for Diff X-Ray mode:
 * faint neutral glass core for unchanged, glowing emerald Fresnel for added,
 * and glowing crimson Fresnel for removed.
 */
export function computeDiffXRayPalettes(isLightTheme: boolean): DiffXRayPalettes {
  if (isLightTheme) {
    return {
      unchanged: { rimColor: [0.3, 0.36, 0.44], baseAlpha: 0.12, rimAlpha: 0.44 },
      added: { rimColor: [0.04, 0.56, 0.28], baseAlpha: 0.28, rimAlpha: 0.86 },
      removed: { rimColor: [0.78, 0.1, 0.16], baseAlpha: 0.28, rimAlpha: 0.86 },
    };
  }
  return {
    unchanged: { rimColor: [0.64, 0.7, 0.78], baseAlpha: 0.1, rimAlpha: 0.38 },
    added: { rimColor: [0.24, 0.96, 0.56], baseAlpha: 0.24, rimAlpha: 0.84 },
    removed: { rimColor: [1.0, 0.34, 0.38], baseAlpha: 0.24, rimAlpha: 0.84 },
  };
}

/**
 * Mirrors MESH_FS Stage 6 clamped Fresnel term:
 * `pow(clamp(1.0 - abs(dot(N, V)), 0.0, 1.0), 2.2)`
 * Guarded against float32 head-on |dot(N, V)| > 1.0 and non-finite inputs so pow() never yields NaN.
 */
export function computeClampedFresnel(dotNV: number): number {
  if (!Number.isFinite(dotNV)) {
    return 0;
  }
  const base = Math.max(0, Math.min(1, 1 - Math.abs(dotNV)));
  return Math.pow(base, 2.2);
}
