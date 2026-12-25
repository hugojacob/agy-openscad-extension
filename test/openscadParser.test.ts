// Copyright (c) 2026 Hugo Drumond Jacob
// SPDX-License-Identifier: MIT
// Licensed under the MIT License. See LICENSE for details.

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyCustomizerValuesToSource,
  extractDependencies,
  extractOpenScadViewName,
  formatOpenScadValue,
  normalizeVirtualPath,
  parseCustomizerParameters,
  parseOpenScadLogLine,
} from '../src/shared/openscadParser.ts';

test('extractDependencies finds include, use, import, and surface while ignoring comments and string literals', () => {
  const src = `
    // include <ignored_line.scad>
    /* use <ignored_block.scad> */
    echo("include <fake_in_string.scad>");
    include <params.scad>
    use <lib/gears.scad>
    import("assets/bracket.stl");
    import(center = true, convexity = 5, file = "assets/logo.svg");
    surface(invert = true, file = "data/heightmap.png");
    include <params.scad> // duplicate should be deduplicated
  `;

  const deps = extractDependencies(src);
  assert.deepEqual(deps, [
    { kind: 'include', path: 'params.scad' },
    { kind: 'use', path: 'lib/gears.scad' },
    { kind: 'import', path: 'assets/bracket.stl' },
    { kind: 'import', path: 'assets/logo.svg' },
    { kind: 'surface', path: 'data/heightmap.png' },
  ]);
});

test('parseCustomizerParameters handles block comments, string semicolons, escaped quotes, quoted numeric enums, and invalid range hints', () => {
  const src = `
/*
  Multi-line license header with { braces } and module fake() {}
  commented_out = 123;
*/
/* [Dimensions] */
// Overall width in mm
width = 40; // [10:2:120]
height = 25.5; // [5:100]
bad_range = 10; // [10:0:5]
empty_colon = 10; // [:20]
size_vec = [1e1, 2.5e0, 30]; // [1:50]

/* [Options] */
rounded = true;
quality = "high"; // [low:Draft, medium:Standard, high:Fine]
quoted_num_enum = "1"; // ["1":One, "2":Two]
teeth = 12; // [8, 12, 16, 24]
label = "Part; \\"A\\"\\\\1";

/* [Hidden] */
internal_secret = 99;

module box() {
  local_var = 5;
  cube([width, height, 10]);
}
`;

  const params = parseCustomizerParameters(src);
  assert.equal(params.length, 10);

  assert.deepEqual(params[0], {
    name: 'width',
    section: 'Dimensions',
    description: 'Overall width in mm',
    type: 'number',
    value: 40,
    line: 8,
    min: 10,
    step: 2,
    max: 120,
  });

  // Invalid range hints should fall back to plain number (no broken slider min/max/step)
  assert.equal(params[2].name, 'bad_range');
  assert.equal(params[2].min, undefined);
  assert.equal(params[2].max, undefined);

  assert.equal(params[3].name, 'empty_colon');
  assert.equal(params[3].min, undefined);

  assert.equal(params[4].type, 'vector');
  assert.deepEqual(params[4].value, [10, 2.5, 30]);

  // Quoted numeric enum must remain string type
  assert.equal(params[7].name, 'quoted_num_enum');
  assert.equal(params[7].type, 'enum');
  assert.equal(params[7].options?.[0].value, '1');
  assert.equal(typeof params[7].options?.[0].value, 'string');

  // Unescaped string with semicolon, quotes, and backslash
  assert.equal(params[9].name, 'label');
  assert.equal(params[9].value, 'Part; "A"\\1');
});

test('applyCustomizerValuesToSource handles block comments, string semicolons, and escaped quotes cleanly', () => {
  const src = [
    '/* width = 1; */',
    'width = 40; // [10:2:120]',
    'rounded = true;',
    'label = "Old; \\"val\\""; // keep comment',
    'vec = [1, 2, 3];',
    'module part() {',
    '  width = 999;',
    '}',
  ].join('\n');

  const updated = applyCustomizerValuesToSource(src, {
    width: 80,
    rounded: false,
    label: 'New; "Quoted"',
    vec: [4, 5, 6],
  });

  const lines = updated.split('\n');
  assert.equal(lines[0], '/* width = 1; */');
  assert.equal(lines[1], 'width = 80; // [10:2:120]');
  assert.equal(lines[2], 'rounded = false;');
  assert.equal(lines[3], 'label = "New; \\"Quoted\\""; // keep comment');
  assert.equal(lines[4], 'vec = [4, 5, 6];');
  assert.equal(lines[6], '  width = 999;');
});

test('normalizeVirtualPath normalizes relative paths and blocks traversal escaping root', () => {
  assert.equal(normalizeVirtualPath('/work/lib/part.scad'), 'lib/part.scad');
  assert.equal(normalizeVirtualPath('./sub/../main.scad'), 'main.scad');
  assert.equal(normalizeVirtualPath('../../etc/passwd'), null);
  assert.equal(normalizeVirtualPath('   '), null);
});

test('formatOpenScadValue formats primitives and vectors safely', () => {
  assert.equal(formatOpenScadValue(42), '42');
  assert.equal(formatOpenScadValue(true), 'true');
  assert.equal(formatOpenScadValue('a\\b"c'), '"a\\\\b\\"c"');
  assert.equal(formatOpenScadValue([1, 2.5, 3]), '[1, 2.5, 3]');
});

test('parseOpenScadLogLine extracts severity, normalized file path, and 1-based line number', () => {
  const warn = parseOpenScadLogLine(
    'WARNING: Ignoring unknown variable "foo" in file /work/./lib/part.scad, line 17'
  );
  assert.deepEqual(warn, {
    severity: 'warning',
    message: 'WARNING: Ignoring unknown variable "foo" in file /work/./lib/part.scad, line 17',
    file: 'lib/part.scad',
    line: 17,
  });

  const err = parseOpenScadLogLine(
    'ERROR: Parser error: syntax error in file "./main.scad", line 4'
  );
  assert.equal(err?.severity, 'error');
  assert.equal(err?.file, 'main.scad');
  assert.equal(err?.line, 4);

  const echo = parseOpenScadLogLine('ECHO: "width =", 40');
  assert.equal(echo?.severity, 'echo');
  assert.equal(echo?.line, undefined);
});

test('extractOpenScadViewName extracts active view from overrides, Customizer params, or top-level source while ignoring comments and locals', () => {
  const src = `
    /* [View] */
    // view = "commented_out";
    view = "print_plate"; // [print_plate:Print Plate, assembled:Assembled]
    module helper() {
      view = "local_ignored";
    }
  `;
  assert.equal(extractOpenScadViewName(src), 'print_plate');
  assert.equal(extractOpenScadViewName(src, { view: 'assembled' }), 'assembled');
  assert.equal(extractOpenScadViewName(src, { view: 'lid / top!' }), 'lid_top');

  // Fallback to view_mode when view is absent
  assert.equal(extractOpenScadViewName('view_mode = "exploded";\ncube(10);'), 'exploded');

  // Top-level view declared after module/Hidden is still detected, but module-local is ignored
  assert.equal(
    extractOpenScadViewName('module a() { view = "inner"; }\nview = "outer_view";\ncube(1);'),
    'outer_view'
  );
  assert.equal(
    extractOpenScadViewName('module a() { view = "inner"; }\ncube(1);'),
    undefined
  );

  // Model without any view variable returns undefined
  assert.equal(extractOpenScadViewName('cube([10, 20, 30]);'), undefined);
});

