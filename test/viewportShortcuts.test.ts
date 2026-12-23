// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  VIEWPORT_SHORTCUT_CATALOG,
  isEditableShortcutTarget,
  resolveViewportShortcut,
} from '../src/shared/viewportShortcuts.ts';

describe('CAD Viewport Keyboard Shortcut Resolver', () => {
  it('resolves all top-row 1-7 presets, F/R fit, P projection, display toggles, S slice reservation, ? help, and Esc in 3D mode', () => {
    assert.deepEqual(resolveViewportShortcut({ key: '1', code: 'Digit1' }, '3d'), { type: 'preset', preset: 'iso' });
    assert.deepEqual(resolveViewportShortcut({ key: '2', code: 'Digit2' }, '3d'), { type: 'preset', preset: 'top' });
    assert.deepEqual(resolveViewportShortcut({ key: '3', code: 'Digit3' }, '3d'), { type: 'preset', preset: 'front' });
    assert.deepEqual(resolveViewportShortcut({ key: '4', code: 'Digit4' }, '3d'), { type: 'preset', preset: 'right' });
    assert.deepEqual(resolveViewportShortcut({ key: '5', code: 'Digit5' }, '3d'), { type: 'preset', preset: 'left' });
    assert.deepEqual(resolveViewportShortcut({ key: '6', code: 'Digit6' }, '3d'), { type: 'preset', preset: 'back' });
    assert.deepEqual(resolveViewportShortcut({ key: '7', code: 'Digit7' }, '3d'), { type: 'preset', preset: 'bottom' });

    assert.deepEqual(resolveViewportShortcut({ key: 'f', code: 'KeyF' }, '3d'), { type: 'fit' });
    assert.deepEqual(resolveViewportShortcut({ key: 'R', code: 'KeyR', shiftKey: true }, '3d'), { type: 'fit' });
    assert.deepEqual(resolveViewportShortcut({ key: 'p', code: 'KeyP' }, '3d'), { type: 'toggleProjection' });
    assert.deepEqual(resolveViewportShortcut({ key: 'g', code: 'KeyG' }, '3d'), { type: 'toggleGrid' });
    assert.deepEqual(resolveViewportShortcut({ key: 'a', code: 'KeyA' }, '3d'), { type: 'toggleAxes' });
    assert.deepEqual(resolveViewportShortcut({ key: 'e', code: 'KeyE' }, '3d'), { type: 'toggleEdges' });
    assert.deepEqual(resolveViewportShortcut({ key: 'x', code: 'KeyX' }, '3d'), { type: 'toggleXRay' });
    assert.deepEqual(resolveViewportShortcut({ key: 'm', code: 'KeyM' }, '3d'), { type: 'toggleMeasure' });
    assert.deepEqual(resolveViewportShortcut({ key: 's', code: 'KeyS' }, '3d'), { type: 'toggleSection' });
    assert.deepEqual(resolveViewportShortcut({ key: '?', code: 'Slash', shiftKey: true }, '3d'), { type: 'toggleHelp' });
    assert.deepEqual(resolveViewportShortcut({ key: 'Escape', code: 'Escape' }, '3d'), { type: 'escape' });

    // W is intentionally left unbound globally (reserved for contextual Measure 2-Pt/Wall in Wave 2A #4)
    assert.equal(resolveViewportShortcut({ key: 'w', code: 'KeyW' }, '3d'), null);
    assert.equal(resolveViewportShortcut({ key: 'W', code: 'KeyW', shiftKey: true }, '3d'), null);
  });

  it('maps Blender/CAD Numpad aliases (0/7/1/3/5) and strictly blocks unassigned Numpad keys from falling through to top-row 1-7', () => {
    assert.deepEqual(resolveViewportShortcut({ key: '0', code: 'Numpad0' }, '3d'), { type: 'preset', preset: 'iso' });
    assert.deepEqual(resolveViewportShortcut({ key: '7', code: 'Numpad7' }, '3d'), { type: 'preset', preset: 'top' });
    assert.deepEqual(resolveViewportShortcut({ key: '1', code: 'Numpad1' }, '3d'), { type: 'preset', preset: 'front' });
    assert.deepEqual(resolveViewportShortcut({ key: '3', code: 'Numpad3' }, '3d'), { type: 'preset', preset: 'right' });
    assert.deepEqual(resolveViewportShortcut({ key: '5', code: 'Numpad5' }, '3d'), { type: 'toggleProjection' });

    // Critical guard: unassigned Numpad digits MUST return null rather than falling through to key==='2'/'4'/'6'
    assert.equal(resolveViewportShortcut({ key: '2', code: 'Numpad2' }, '3d'), null);
    assert.equal(resolveViewportShortcut({ key: '4', code: 'Numpad4' }, '3d'), null);
    assert.equal(resolveViewportShortcut({ key: '6', code: 'Numpad6' }, '3d'), null);
    assert.equal(resolveViewportShortcut({ key: '8', code: 'Numpad8' }, '3d'), null);
    assert.equal(resolveViewportShortcut({ key: '9', code: 'Numpad9' }, '3d'), null);
    assert.equal(resolveViewportShortcut({ key: '.', code: 'NumpadDecimal' }, '3d'), null);
  });

  it('filters 3D-only shortcuts in 2D SVG mode while keeping F, R, M, Tab-on-canvas, ?, and Esc active', () => {
    assert.deepEqual(resolveViewportShortcut({ key: 'f', code: 'KeyF' }, '2d'), { type: 'fit' });
    assert.deepEqual(resolveViewportShortcut({ key: 'r', code: 'KeyR' }, '2d'), { type: 'fit' });
    assert.deepEqual(resolveViewportShortcut({ key: 'm', code: 'KeyM' }, '2d'), { type: 'toggleMeasure' });
    assert.deepEqual(
      resolveViewportShortcut({ key: 'Tab', code: 'Tab' }, '2d', { measureActive: true, isCanvasFocused: true }),
      { type: 'cycleMeasureAxis', reverse: false }
    );
    assert.deepEqual(resolveViewportShortcut({ key: '?', code: 'Slash', shiftKey: true }, '2d'), { type: 'toggleHelp' });
    assert.deepEqual(resolveViewportShortcut({ key: 'Escape', code: 'Escape' }, '2d'), { type: 'escape' });

    for (const ev of [
      { key: '1', code: 'Digit1' },
      { key: '2', code: 'Digit2' },
      { key: '7', code: 'Numpad7' },
      { key: 'p', code: 'KeyP' },
      { key: 'g', code: 'KeyG' },
      { key: 'a', code: 'KeyA' },
      { key: 'e', code: 'KeyE' },
      { key: 'x', code: 'KeyX' },
      { key: 's', code: 'KeyS' },
    ]) {
      assert.equal(
        resolveViewportShortcut(ev, '2d'),
        null,
        `3D shortcut ${ev.key}/${ev.code} must be inactive in 2D mode`
      );
    }
  });

  it('blocks shortcuts when Ctrl/Meta/Alt modifiers are held or when focus is inside editable inputs', () => {
    assert.equal(resolveViewportShortcut({ key: 'f', ctrlKey: true }, '3d'), null);
    assert.equal(resolveViewportShortcut({ key: 'r', metaKey: true }, '3d'), null);
    assert.equal(resolveViewportShortcut({ key: '1', altKey: true }, '3d'), null);
    assert.equal(resolveViewportShortcut({ key: 'Escape', ctrlKey: true }, '3d'), null);

    assert.equal(isEditableShortcutTarget({ tagName: 'INPUT' }), true);
    assert.equal(isEditableShortcutTarget({ tagName: 'textarea' }), true);
    assert.equal(isEditableShortcutTarget({ tagName: 'SELECT' }), true);
    assert.equal(isEditableShortcutTarget({ tagName: 'DIV', isContentEditable: true }), true);
    assert.equal(isEditableShortcutTarget({ tagName: 'CANVAS', isContentEditable: false }), false);
    assert.equal(isEditableShortcutTarget(null), false);

    assert.equal(resolveViewportShortcut({ key: '1', target: { tagName: 'INPUT' } }, '3d'), null);
    assert.equal(resolveViewportShortcut({ key: 'x', target: { tagName: 'TEXTAREA' } }, '3d'), null);
    assert.equal(resolveViewportShortcut({ key: 'f', target: { tagName: 'SELECT' } }, '3d'), null);
    assert.equal(
      resolveViewportShortcut({ key: '?', target: { tagName: 'DIV', isContentEditable: true } }, '3d'),
      null
    );
    assert.deepEqual(
      resolveViewportShortcut({ key: '1', target: { tagName: 'CANVAS', isContentEditable: false } }, '3d'),
      { type: 'preset', preset: 'iso' }
    );
  });

  it('exposes complete help catalog aligned with supported 2D and 3D actions', () => {
    assert.ok(VIEWPORT_SHORTCUT_CATALOG.length >= 16);
    const supports2dTypes = new Set(
      VIEWPORT_SHORTCUT_CATALOG.filter((item) => item.supports2d).map((item) => item.action.type)
    );
    assert.deepEqual(
      supports2dTypes,
      new Set(['fit', 'toggleMeasure', 'cycleMeasureAxis', 'toggleHelp', 'escape'])
    );
  });

  it('activates contextual W and canvas-focused Tab/Shift+Tab only when Measure mode is active without trapping non-canvas focus', () => {
    // W toggles 2-Pt / Wall only when measureActive is true
    assert.deepEqual(
      resolveViewportShortcut({ key: 'w', code: 'KeyW' }, '3d', { measureActive: true }),
      { type: 'cycleMeasureSubMode' }
    );
    assert.equal(
      resolveViewportShortcut({ key: 'w', code: 'KeyW' }, '3d', { measureActive: false }),
      null
    );

    // Tab / Shift+Tab cycle axis lock ONLY when BOTH measureActive AND isCanvasFocused are true
    assert.deepEqual(
      resolveViewportShortcut({ key: 'Tab', code: 'Tab' }, '3d', {
        measureActive: true,
        isCanvasFocused: true,
      }),
      { type: 'cycleMeasureAxis', reverse: false }
    );
    assert.deepEqual(
      resolveViewportShortcut({ key: 'Tab', code: 'Tab', shiftKey: true }, '3d', {
        measureActive: true,
        isCanvasFocused: true,
      }),
      { type: 'cycleMeasureAxis', reverse: true }
    );
    // Focus on button/drawer (isCanvasFocused: false) MUST NOT trap Tab!
    assert.equal(
      resolveViewportShortcut({ key: 'Tab', code: 'Tab', target: { tagName: 'BUTTON' } }, '3d', {
        measureActive: true,
        isCanvasFocused: false,
      }),
      null
    );
    // Global X stays strictly X-Ray even while Measure is active!
    assert.deepEqual(
      resolveViewportShortcut({ key: 'x', code: 'KeyX' }, '3d', {
        measureActive: true,
        isCanvasFocused: true,
      }),
      { type: 'toggleXRay' }
    );

    // Mark 7: L toggles Precision Loupe ONLY when 3D Measure mode is active
    assert.deepEqual(
      resolveViewportShortcut({ key: 'l', code: 'KeyL' }, '3d', { measureActive: true }),
      { type: 'toggleMeasureLoupe' }
    );
    assert.equal(
      resolveViewportShortcut({ key: 'l', code: 'KeyL' }, '3d', { measureActive: false }),
      null
    );
    assert.equal(
      resolveViewportShortcut({ key: 'l', code: 'KeyL' }, '2d', { measureActive: true }),
      null
    );
  });
});

