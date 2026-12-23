// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import type { CameraPreset } from './protocol.ts';

export type ViewportMode = '3d' | '2d';

export interface ViewportShortcutTargetInfo {
  readonly tagName?: string;
  readonly isContentEditable?: boolean;
}

export interface ViewportShortcutKeyEvent {
  readonly key: string;
  readonly code?: string;
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
  readonly altKey?: boolean;
  readonly shiftKey?: boolean;
  readonly target?: ViewportShortcutTargetInfo | null;
}

export interface ViewportShortcutContext {
  readonly measureActive?: boolean;
  /** True only when the 3D canvas/viewport itself has focus (prevents WCAG 2.1.2 iframe Tab focus trap) */
  readonly isCanvasFocused?: boolean;
}

export type ViewportShortcutAction =
  | { readonly type: 'preset'; readonly preset: CameraPreset }
  | { readonly type: 'fit' }
  | { readonly type: 'toggleProjection' }
  | { readonly type: 'toggleGrid' }
  | { readonly type: 'toggleAxes' }
  | { readonly type: 'toggleEdges' }
  | { readonly type: 'toggleXRay' }
  | { readonly type: 'toggleMeasure' }
  | { readonly type: 'cycleMeasureSubMode' }
  | { readonly type: 'cycleMeasureAxis'; readonly reverse: boolean }
  | { readonly type: 'toggleMeasureLoupe' }
  | { readonly type: 'toggleSection' }
  | { readonly type: 'toggleHelp' }
  | { readonly type: 'escape' };

export interface ViewportShortcutDescriptor {
  readonly section: 'camera' | 'tools';
  readonly label: string;
  readonly keys: readonly string[];
  readonly action: ViewportShortcutAction;
  readonly supports2d: boolean;
}

export const VIEWPORT_SHORTCUT_CATALOG: readonly ViewportShortcutDescriptor[] = [
  { section: 'camera', label: 'Isometric', keys: ['1', 'Num 0'], action: { type: 'preset', preset: 'iso' }, supports2d: false },
  { section: 'camera', label: 'Top (+Z)', keys: ['2', 'Num 7'], action: { type: 'preset', preset: 'top' }, supports2d: false },
  { section: 'camera', label: 'Front (-Y)', keys: ['3', 'Num 1'], action: { type: 'preset', preset: 'front' }, supports2d: false },
  { section: 'camera', label: 'Right (+X)', keys: ['4', 'Num 3'], action: { type: 'preset', preset: 'right' }, supports2d: false },
  { section: 'camera', label: 'Left (-X)', keys: ['5'], action: { type: 'preset', preset: 'left' }, supports2d: false },
  { section: 'camera', label: 'Back (+Y)', keys: ['6'], action: { type: 'preset', preset: 'back' }, supports2d: false },
  { section: 'camera', label: 'Bottom (-Z)', keys: ['7'], action: { type: 'preset', preset: 'bottom' }, supports2d: false },
  { section: 'camera', label: 'Fit Model (2D & 3D)', keys: ['F', 'R'], action: { type: 'fit' }, supports2d: true },
  { section: 'camera', label: 'Persp / Ortho', keys: ['P', 'Num 5'], action: { type: 'toggleProjection' }, supports2d: false },
  { section: 'tools', label: 'Toggle Grid', keys: ['G'], action: { type: 'toggleGrid' }, supports2d: false },
  { section: 'tools', label: 'Toggle XYZ Axes', keys: ['A'], action: { type: 'toggleAxes' }, supports2d: false },
  { section: 'tools', label: 'Toggle Edges', keys: ['E'], action: { type: 'toggleEdges' }, supports2d: false },
  { section: 'tools', label: 'Toggle X-Ray Fresnel', keys: ['X'], action: { type: 'toggleXRay' }, supports2d: false },
  { section: 'tools', label: 'Measure Tool (2D & 3D)', keys: ['M', 'W'], action: { type: 'toggleMeasure' }, supports2d: true },
  { section: 'tools', label: 'Measure Axis Lock (Canvas)', keys: ['Tab'], action: { type: 'cycleMeasureAxis', reverse: false }, supports2d: true },
  { section: 'tools', label: 'Slice Plane (Wave 2A #7)', keys: ['S'], action: { type: 'toggleSection' }, supports2d: false },
  { section: 'tools', label: 'Shortcuts Help', keys: ['?'], action: { type: 'toggleHelp' }, supports2d: true },
  { section: 'tools', label: 'Cancel / Close / Exit Tool', keys: ['Esc'], action: { type: 'escape' }, supports2d: true },
];

export function isEditableShortcutTarget(target: ViewportShortcutTargetInfo | null | undefined): boolean {
  if (!target) return false;
  if (target.isContentEditable) return true;
  const tag = typeof target.tagName === 'string' ? target.tagName.toUpperCase() : '';
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

/**
 * Pure, DOM-free CAD viewport shortcut resolver.
 * - Ignores Ctrl/Cmd/Alt modified keystrokes and editable input targets.
 * - Filters 3D-only camera/display shortcuts out when in 2D SVG mode (F, R, M, Tab-on-canvas, ?, Esc work in 2D).
 * - Isolates Blender/CAD Numpad aliases (Numpad0/1/3/5/7) with a strict Numpad guard
 *   so unassigned Numpad keys (e.g. Numpad2/Numpad4) never fall through to top-row 1-7.
 * - Contextual `W` cycles Measure 2-Pt / Wall / Ang only when `context.measureActive` is true in 3D.
 * - Contextual `Tab`/`Shift+Tab` cycles Measure Axis Lock only when `context.measureActive`
 *   AND `context.isCanvasFocused` are both true (preventing iframe WCAG keyboard traps).
 */
export function resolveViewportShortcut(
  event: ViewportShortcutKeyEvent,
  mode: ViewportMode,
  context?: ViewportShortcutContext
): ViewportShortcutAction | null {
  if (event.ctrlKey || event.metaKey || event.altKey) {
    return null;
  }
  if (isEditableShortcutTarget(event.target)) {
    return null;
  }

  const key = event.key;
  const code = event.code ?? '';

  if (key === 'Escape') {
    return { type: 'escape' };
  }
  if (key === '?') {
    return { type: 'toggleHelp' };
  }

  const low = key.toLowerCase();
  if (low === 'f' || low === 'r') {
    return { type: 'fit' };
  }
  if (low === 'm') {
    return { type: 'toggleMeasure' };
  }
  if (context?.measureActive && key === 'Tab' && context.isCanvasFocused) {
    return { type: 'cycleMeasureAxis', reverse: Boolean(event.shiftKey) };
  }

  if (mode !== '3d') {
    return null;
  }

  // Contextual 3D Measure shortcuts (only when Measure mode is active)
  if (context?.measureActive && low === 'w') {
    return { type: 'cycleMeasureSubMode' };
  }
  if (context?.measureActive && low === 'l') {
    return { type: 'toggleMeasureLoupe' };
  }

  // Check Blender/CAD Numpad aliases before top-row digits and block unassigned Numpad keys
  // from falling through to key === '1'..'7'.
  if (code.startsWith('Numpad')) {
    if (code === 'Numpad0') return { type: 'preset', preset: 'iso' };
    if (code === 'Numpad7') return { type: 'preset', preset: 'top' };
    if (code === 'Numpad1') return { type: 'preset', preset: 'front' };
    if (code === 'Numpad3') return { type: 'preset', preset: 'right' };
    if (code === 'Numpad5') return { type: 'toggleProjection' };
    return null;
  }

  // Standard top-row 1-7 camera presets + P projection toggle
  if (key === '1') return { type: 'preset', preset: 'iso' };
  if (key === '2') return { type: 'preset', preset: 'top' };
  if (key === '3') return { type: 'preset', preset: 'front' };
  if (key === '4') return { type: 'preset', preset: 'right' };
  if (key === '5') return { type: 'preset', preset: 'left' };
  if (key === '6') return { type: 'preset', preset: 'back' };
  if (key === '7') return { type: 'preset', preset: 'bottom' };
  if (low === 'p') return { type: 'toggleProjection' };

  if (low === 'g') return { type: 'toggleGrid' };
  if (low === 'a') return { type: 'toggleAxes' };
  if (low === 'e') return { type: 'toggleEdges' };
  if (low === 'x') return { type: 'toggleXRay' };
  if (low === 'm') return { type: 'toggleMeasure' };
  if (low === 's') return { type: 'toggleSection' };

  return null;
}
