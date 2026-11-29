#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const vsixName = `${pkg.name}-${pkg.version}.vsix`;
const vsixPath = join(ROOT, vsixName);

function tryVsce() {
  const localVsce = join(ROOT, 'node_modules', '.bin', 'vsce');
  if (!existsSync(localVsce)) {
    return false;
  }
  console.log('[package] Packaging via @vscode/vsce...');
  execFileSync(localVsce, ['package', '--out', vsixPath], { cwd: ROOT, stdio: 'inherit' });
  return true;
}

function packageFallbackZip() {
  console.log('[package] @vscode/vsce not installed; building VSIX archive directly...');
  const stage = mkdtempSync(join(tmpdir(), 'vsix-stage-'));
  const extDir = join(stage, 'extension');
  mkdirSync(extDir, { recursive: true });

  const itemsToCopy = [
    'package.json',
    'README.md',
    'LICENSE',
    'language-configuration.json',
    'syntaxes',
    'media',
    'dist',
  ];

  for (const item of itemsToCopy) {
    const src = join(ROOT, item);
    if (existsSync(src)) {
      cpSync(src, join(extDir, item), { recursive: true });
    }
  }

  const contentTypesXml = `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension=".json" ContentType="application/json"/>
  <Default Extension=".js" ContentType="application/javascript"/>
  <Default Extension=".css" ContentType="text/css"/>
  <Default Extension=".wasm" ContentType="application/wasm"/>
  <Default Extension=".png" ContentType="image/png"/>
  <Default Extension=".svg" ContentType="image/svg+xml"/>
  <Default Extension=".md" ContentType="text/markdown"/>
  <Default Extension=".vsixmanifest" ContentType="text/xml"/>
</Types>
`;

  const manifestXml = `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">
  <Metadata>
    <Identity Language="en-US" Id="${pkg.name}" Version="${pkg.version}" Publisher="${pkg.publisher}" />
    <DisplayName>${pkg.displayName}</DisplayName>
    <Description xml:space="preserve">${pkg.description}</Description>
    <Tags>${(pkg.keywords || []).join(',')}</Tags>
    <Categories>${(pkg.categories || []).join(',')}</Categories>
    <Icon>extension/${pkg.icon}</Icon>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code"/>
  </Installation>
  <Dependencies/>
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Icons.Default" Path="extension/${pkg.icon}" Addressable="true" />
  </Assets>
</PackageManifest>
`;

  writeFileSync(join(stage, '[Content_Types].xml'), contentTypesXml);
  writeFileSync(join(stage, 'extension.vsixmanifest'), manifestXml);

  if (existsSync(vsixPath)) {
    rmSync(vsixPath);
  }
  execFileSync('zip', ['-qr', vsixPath, '.'], { cwd: stage });
  rmSync(stage, { recursive: true, force: true });
  console.log(`[package] Created ${vsixName}`);
}

if (!existsSync(join(ROOT, 'dist', 'extension.js'))) {
  console.error('[package] Missing dist/extension.js. Run "npm run build" first.');
  process.exit(1);
}

const allowMissingWasm = process.argv.includes('--allow-missing-wasm');
const hasWasmJs = existsSync(join(ROOT, 'dist', 'wasm', 'openscad.js'));
const hasWasmBin = existsSync(join(ROOT, 'dist', 'wasm', 'openscad.wasm'));
if (!allowMissingWasm && (!hasWasmJs || !hasWasmBin)) {
  console.error(
    '[package] Missing dist/wasm/openscad.js or dist/wasm/openscad.wasm. ' +
      'Run "npm run fetch-wasm" first (or pass --allow-missing-wasm for offline test packaging).'
  );
  process.exit(1);
}

if (!tryVsce()) {
  packageFallbackZip();
}
