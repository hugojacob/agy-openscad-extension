// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeClampedFresnel,
  computeDiffSolidPalette,
  computeDiffXRayPalettes,
  computeThemeEdgeColor,
  computeXRayPalette,
  DARK_THEME_CSS_TOKENS,
  LIGHT_THEME_CSS_TOKENS,
  resolveHostThemeCssVars,
} from '../src/shared/viewerTheme.ts';

const REQUIRED_EIGHT_LIGHT_DARK_TOKENS = [
  '--vscode-button-secondaryBackground',
  '--vscode-button-secondaryForeground',
  '--vscode-button-secondaryHoverBackground',
  '--vscode-editorWidget-background',
  '--vscode-input-background',
  '--vscode-input-foreground',
  '--vscode-input-border',
  '--vscode-panel-background',
];

test('resolveHostThemeCssVars populates all 13 Light and Dark CSS tokens including all 8 button/input/widget/panel tokens', () => {
  const light = resolveHostThemeCssVars('light');
  const dark = resolveHostThemeCssVars('dark');

  assert.equal(Object.keys(LIGHT_THEME_CSS_TOKENS).length, 13);
  assert.equal(Object.keys(DARK_THEME_CSS_TOKENS).length, 13);

  for (const token of REQUIRED_EIGHT_LIGHT_DARK_TOKENS) {
    assert.ok(light[token], `Light theme missing ${token}`);
    assert.ok(dark[token], `Dark theme missing ${token}`);
    assert.notEqual(
      light[token],
      dark[token],
      `Expected distinct Light vs Dark value for ${token}`
    );
  }

  assert.equal(light['--vscode-editor-background'], '#ffffff');
  assert.equal(dark['--vscode-editor-background'], '#1e1e1e');
});

test('resolveHostThemeCssVars overlays host styles.variables without clobbering explicit --vscode-* overrides', () => {
  const resolved = resolveHostThemeCssVars('light', {
    '--color-background-primary': '#fefefe',
    '--color-background-secondary': '#f4f6f8',
    '--color-text-primary': '#111827',
    '--color-border-primary': '#d1d5db',
    '--vscode-input-background': '#fffbeb',
    'not-a-css-var': 'ignored',
  });

  assert.equal(resolved['--vscode-editor-background'], '#fefefe');
  assert.equal(resolved['--vscode-sideBar-background'], '#f4f6f8');
  assert.equal(resolved['--vscode-panel-background'], '#f4f6f8');
  assert.equal(resolved['--vscode-editorWidget-background'], '#f4f6f8');
  assert.equal(resolved['--vscode-editor-foreground'], '#111827');
  assert.equal(resolved['--vscode-panel-border'], '#d1d5db');
  // Explicit --vscode-input-background override takes precedence over mapped --color-background-primary
  assert.equal(resolved['--vscode-input-background'], '#fffbeb');
  assert.equal(resolved['not-a-css-var'], undefined);
});

test('computeThemeEdgeColor and computeXRayPalette adapt contrast cleanly for Dark and Light viewports', () => {
  const darkEdge = computeThemeEdgeColor(false);
  const lightEdge = computeThemeEdgeColor(true);

  const lum = ([r, g, b]: [number, number, number]): number => 0.2126 * r + 0.7152 * g + 0.0722 * b;

  // Dark background needs bright light edges; light background needs dark charcoal edges
  assert.ok(lum([darkEdge[0], darkEdge[1], darkEdge[2]]) > 0.75);
  assert.ok(lum([lightEdge[0], lightEdge[1], lightEdge[2]]) < 0.25);
  assert.ok(darkEdge[3] > 0.5 && lightEdge[3] > 0.5);

  const darkXray = computeXRayPalette(false);
  const lightXray = computeXRayPalette(true);
  assert.ok(lum(darkXray.rimColor) > lum(lightXray.rimColor));
  assert.ok(darkXray.baseAlpha >= 0.14 && darkXray.baseAlpha <= 0.5);
  assert.ok(lightXray.baseAlpha >= 0.14 && lightXray.baseAlpha <= 0.5);
});

test('computeClampedFresnel matches grazing/head-on bounds and never yields NaN on float32 overshoot', () => {
  assert.equal(computeClampedFresnel(1.0), 0);
  assert.equal(computeClampedFresnel(-1.0), 0);
  assert.equal(computeClampedFresnel(0.0), 1);

  // Float32 overshoot |dot(N, V)| > 1.0 must clamp cleanly instead of returning NaN
  const overshootPos = computeClampedFresnel(1.000002);
  const overshootNeg = computeClampedFresnel(-1.000002);
  assert.equal(Number.isNaN(overshootPos), false);
  assert.equal(Number.isNaN(overshootNeg), false);
  assert.equal(overshootPos, 0);
  assert.equal(overshootNeg, 0);

  // Regression C2-D2: non-finite inputs (NaN, ±Infinity) return clean finite 0
  assert.equal(computeClampedFresnel(Number.NaN), 0);
  assert.equal(computeClampedFresnel(Number.POSITIVE_INFINITY), 0);
  assert.equal(computeClampedFresnel(Number.NEGATIVE_INFINITY), 0);

  // Monotonically increases as surface tilts from head-on toward silhouette
  assert.ok(computeClampedFresnel(0.8) < computeClampedFresnel(0.5));
  assert.ok(computeClampedFresnel(0.5) < computeClampedFresnel(0.2));
});

test('computeXRayPalette preserves backward-compatible +0.55 Fresnel alpha ramp via rimAlpha', () => {
  const darkXray = computeXRayPalette(false);
  const lightXray = computeXRayPalette(true);

  assert.ok(darkXray.rimAlpha > darkXray.baseAlpha && darkXray.rimAlpha <= 0.9);
  assert.ok(lightXray.rimAlpha > lightXray.baseAlpha && lightXray.rimAlpha <= 0.9);
  assert.ok(Math.abs(darkXray.rimAlpha - darkXray.baseAlpha - 0.55) < 1e-6);
  assert.ok(Math.abs(lightXray.rimAlpha - lightXray.baseAlpha - 0.55) < 1e-6);
});

test('computeDiffSolidPalette calibrates opaque unchanged/added, ghost removed, and theme-adaptive edges for Dark and Light', () => {
  const lum = ([r, g, b]: readonly number[]): number => 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const dark = computeDiffSolidPalette(false);
  const light = computeDiffSolidPalette(true);

  for (const pal of [dark, light]) {
    for (const key of ['unchanged', 'added', 'removed'] as const) {
      assert.equal(pal[key].length, 4);
      for (const c of pal[key]) {
        assert.ok(c >= 0 && c <= 1, `${key} component out of [0,1]: ${c}`);
      }
    }
    for (const key of ['unchangedEdge', 'addedEdge', 'removedEdge'] as const) {
      assert.equal(pal[key].length, 3);
      for (const c of pal[key]) {
        assert.ok(c >= 0 && c <= 1, `${key} component out of [0,1]: ${c}`);
      }
    }

    // Semantic hue & opacity invariants
    assert.equal(pal.unchanged[3], 1);
    assert.ok(
      Math.max(pal.unchanged[0], pal.unchanged[1], pal.unchanged[2]) -
        Math.min(pal.unchanged[0], pal.unchanged[1], pal.unchanged[2]) <=
        0.15
    );
    assert.equal(pal.added[3], 1);
    assert.ok(pal.added[1] > pal.added[0] + 0.35 && pal.added[1] > pal.added[2] + 0.25);
    assert.ok(pal.removed[3] >= 0.35 && pal.removed[3] <= 0.45);
    assert.ok(pal.removed[0] > pal.removed[1] + 0.5 && pal.removed[0] > pal.removed[2] + 0.5);
  }

  // Dark palette should be brighter than Light palette across all 6 color channels
  for (const key of [
    'unchanged',
    'added',
    'removed',
    'unchangedEdge',
    'addedEdge',
    'removedEdge',
  ] as const) {
    assert.ok(
      lum(dark[key]) > lum(light[key]),
      `Expected dark.${key} luminance (${lum(dark[key])}) > light.${key} (${lum(light[key])})`
    );
  }
  assert.ok(lum(dark.unchangedEdge) > 0.6 && lum(dark.addedEdge) > 0.6 && lum(dark.removedEdge) > 0.6);
  assert.ok(lum(light.unchangedEdge) < 0.35 && lum(light.addedEdge) < 0.35 && lum(light.removedEdge) < 0.35);

  // Fresh copies returned on each invocation (caller mutation does not leak)
  dark.added[0] = 0.99;
  assert.notEqual(computeDiffSolidPalette(false).added[0], 0.99);
});

test('computeDiffXRayPalettes calibrates 3-color semantic Fresnel palettes for Dark and Light viewports', () => {
  const lum = ([r, g, b]: readonly number[]): number => 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const dark = computeDiffXRayPalettes(false);
  const light = computeDiffXRayPalettes(true);

  for (const pal of [dark, light]) {
    for (const key of ['unchanged', 'added', 'removed'] as const) {
      const ch = pal[key];
      assert.equal(ch.rimColor.length, 3);
      for (const c of ch.rimColor) {
        assert.ok(c >= 0 && c <= 1, `${key}.rimColor out of [0,1]: ${c}`);
      }
      assert.ok(ch.baseAlpha > 0 && ch.baseAlpha < ch.rimAlpha && ch.rimAlpha <= 0.9);
    }

    // Neutral unchanged, green added, red removed
    assert.ok(
      Math.max(...pal.unchanged.rimColor) - Math.min(...pal.unchanged.rimColor) <= 0.16
    );
    assert.ok(pal.added.rimColor[1] > pal.added.rimColor[0] + 0.45);
    assert.ok(pal.removed.rimColor[0] > pal.removed.rimColor[1] + 0.55);

    // Faint neutral glass core + emphasized added/removed channels
    assert.ok(pal.unchanged.baseAlpha >= 0.1 && pal.unchanged.baseAlpha <= 0.14);
    assert.ok(pal.unchanged.baseAlpha < pal.added.baseAlpha);
    assert.ok(pal.unchanged.baseAlpha < pal.removed.baseAlpha);
    assert.ok(pal.unchanged.rimAlpha < pal.added.rimAlpha);
    assert.ok(pal.unchanged.rimAlpha < pal.removed.rimAlpha);

    // Fresnel alpha blending stays bounded, monotonic, and NaN-free on float32 overshoot
    for (const key of ['unchanged', 'added', 'removed'] as const) {
      const ch = pal[key];
      const blendAlpha = (dotNV: number): number => {
        const f = computeClampedFresnel(dotNV);
        return ch.baseAlpha + (ch.rimAlpha - ch.baseAlpha) * f;
      };
      const aHeadOn = blendAlpha(1.0);
      const aMid = blendAlpha(0.5);
      const aGrazing = blendAlpha(0.0);
      const aOvershoot = blendAlpha(1.00001);
      assert.equal(Number.isNaN(aOvershoot), false);
      assert.ok(Math.abs(aHeadOn - ch.baseAlpha) < 1e-6);
      assert.ok(Math.abs(aGrazing - ch.rimAlpha) < 1e-6);
      assert.ok(Math.abs(aOvershoot - ch.baseAlpha) < 1e-6);
      assert.ok(aHeadOn < aMid && aMid < aGrazing);
    }
  }

  // Dark rims brighter than Light rims; Light core opacity >= Dark core opacity
  for (const key of ['unchanged', 'added', 'removed'] as const) {
    assert.ok(lum(dark[key].rimColor) > lum(light[key].rimColor));
    assert.ok(light[key].baseAlpha >= dark[key].baseAlpha);
  }

  // Fresh copies returned on each invocation
  dark.removed.rimColor[0] = 0.11;
  assert.notEqual(computeDiffXRayPalettes(false).removed.rimColor[0], 0.11);
});
