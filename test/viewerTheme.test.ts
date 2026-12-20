// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeClampedFresnel,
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

  // Monotonically increases as surface tilts from head-on toward silhouette
  assert.ok(computeClampedFresnel(0.8) < computeClampedFresnel(0.5));
  assert.ok(computeClampedFresnel(0.5) < computeClampedFresnel(0.2));
});
