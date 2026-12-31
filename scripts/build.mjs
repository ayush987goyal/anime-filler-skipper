#!/usr/bin/env node
/**
 * Zero-dependency build script producing:
 *   1. dist/chrome/                      (Chrome / Brave / Edge MV3 unpacked extension)
 *   2. dist/firefox/                     (Firefox MV3 unpacked extension)
 *   3. dist/anime-filler-skipper.user.js (Tampermonkey / Violentmonkey userscript)
 *
 * All three targets are compiled from the same ES module sources under src/.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const bundledIndex = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'index.json'), 'utf8'));
const bundledMappings = JSON.parse(fs.readFileSync(path.join(ROOT, 'mappings', 'crunchyroll.json'), 'utf8'));

/**
 * Simple deterministic topological bundler for our local ES modules.
 * Resolves static `import ... from './...'` edges, strips local import/export keywords,
 * and emits them in dependency order inside an IIFE.
 */
function bundleLocalEsm(entryFile, { prefixCode = '', banner = '' } = {}) {
  const visited = new Set();
  const ordered = [];

  function walk(absPath) {
    const resolved = path.resolve(absPath);
    if (visited.has(resolved)) return;
    visited.add(resolved);

    const code = fs.readFileSync(resolved, 'utf8');
    const importRe = /^\s*import\s+[\s\S]*?\s+from\s+['"](\.[^'"]+)['"];?\s*$/gm;
    let m;
    while ((m = importRe.exec(code)) !== null) {
      const depPath = path.resolve(path.dirname(resolved), m[1]);
      walk(depPath);
    }

    const stripped = code
      .replace(/^\s*import\s+[\s\S]*?\s+from\s+['"]\.[^'"]+['"];?\s*$/gm, '')
      .replace(/^export\s+(?=(?:async\s+)?(?:function|const|let|var|class)\b)/gm, '');

    const rel = path.relative(ROOT, resolved);
    ordered.push(`  // --- ${rel} ---\n${stripped.trim()}`);
  }

  walk(entryFile);

  const injectedData = [
    `  const __AFS_GET_BUNDLED_INDEX__ = (() => { let v; return () => (v ??= JSON.parse(${JSON.stringify(JSON.stringify(bundledIndex))})); })();`,
    `  const __AFS_GET_BUNDLED_MAPPINGS__ = (() => { let v; return () => (v ??= JSON.parse(${JSON.stringify(JSON.stringify(bundledMappings))})); })();`,
  ].join('\n');

  const body = [injectedData, prefixCode, ...ordered].filter(Boolean).join('\n\n');
  return `${banner}(function () {\n  'use strict';\n\n${body}\n})();\n`;
}

function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

function syntaxCheck(filePath) {
  execFileSync(process.execPath, ['--check', filePath], { stdio: 'inherit' });
}

function buildExtensionTarget(targetName, manifestSrc) {
  const outDir = path.join(DIST, targetName);
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  // Manifest (sync version with package.json)
  const manifest = JSON.parse(fs.readFileSync(manifestSrc, 'utf8'));
  manifest.version = pkg.version;
  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');

  // Static files
  copyDir(path.join(ROOT, 'icons'), path.join(outDir, 'icons'));
  copyDir(path.join(ROOT, 'src', 'extension', 'popup'), path.join(outDir, 'popup'));
  fs.copyFileSync(
    path.join(ROOT, 'src', 'extension', 'background.js'),
    path.join(outDir, 'background.js')
  );
  fs.copyFileSync(
    path.join(ROOT, 'src', 'adapters', 'crunchyroll', 'main-world.js'),
    path.join(outDir, 'main-world.js')
  );

  // Bundled content script
  const contentBundle = bundleLocalEsm(path.join(ROOT, 'src', 'extension', 'content.js'));
  fs.writeFileSync(path.join(outDir, 'content.js'), contentBundle, 'utf8');

  syntaxCheck(path.join(outDir, 'background.js'));
  syntaxCheck(path.join(outDir, 'main-world.js'));
  syntaxCheck(path.join(outDir, 'content.js'));
  syntaxCheck(path.join(outDir, 'popup', 'popup.js'));

  console.log(`[build] Built dist/${targetName}/`);
}

function buildUserscript() {
  const mainWorldRaw = fs.readFileSync(
    path.join(ROOT, 'src', 'adapters', 'crunchyroll', 'main-world.js'),
    'utf8'
  );

  // Defense-in-depth top-frame guard + capture unpatched fetch inside this private IIFE
  // closure BEFORE patching page fetch, so adapter.js's cmsGetJson never self-intercepts
  // when unsafeWindow shares window.fetch.
  const mainWorldPrefix = [
    `  // Defense-in-depth top-frame guard alongside @noframes`,
    `  try {`,
    `    if (typeof window !== 'undefined' && window.self !== window.top) return;`,
    `  } catch (_) {`,
    `    return;`,
    `  }`,
    `  const __AFS_PAGE_WINDOW__ = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;`,
    `  const __AFS_UNPATCHED_FETCH__ =`,
    `    typeof window.fetch === 'function'`,
    `      ? window.fetch.bind(window)`,
    `      : typeof __AFS_PAGE_WINDOW__.fetch === 'function'`,
    `        ? __AFS_PAGE_WINDOW__.fetch.bind(__AFS_PAGE_WINDOW__)`,
    `        : null;`,
    `  // --- Inline Crunchyroll passive fetch/route hook on page window ---`,
    `  (function (window) {`,
    mainWorldRaw,
    `  })(__AFS_PAGE_WINDOW__);`,
  ].join('\n');

  const releaseScriptUrl =
    'https://github.com/ayush987goyal/anime-filler-skipper/releases/latest/download/anime-filler-skipper.user.js';

  const banner = `// ==UserScript==
// @name         Anime Filler Skipper (Crunchyroll)
// @namespace    https://github.com/ayush987goyal/anime-filler-skipper
// @version      ${pkg.version}
// @description  Automatically skip pure anime filler episodes on Crunchyroll in 1 hop (keeps Manga Canon & Mixed episodes), with Watch Anyway toast and status badges.
// @author       Ayush Goyal
// @license      MIT
// @homepageURL  https://github.com/ayush987goyal/anime-filler-skipper
// @supportURL   https://github.com/ayush987goyal/anime-filler-skipper/issues
// @downloadURL  ${releaseScriptUrl}
// @updateURL    ${releaseScriptUrl}
// @match        https://www.crunchyroll.com/*
// @run-at       document-start
// @noframes
// @connect      cdn.jsdelivr.net
// @grant        unsafeWindow
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_registerMenuCommand
// @grant        GM_xmlhttpRequest
// ==/UserScript==

`;

  const outPath = path.join(DIST, 'anime-filler-skipper.user.js');
  const bundle = bundleLocalEsm(path.join(ROOT, 'src', 'userscript', 'entry.js'), {
    prefixCode: mainWorldPrefix,
    banner,
  });
  fs.writeFileSync(outPath, bundle, 'utf8');
  syntaxCheck(outPath);
  console.log(`[build] Built dist/anime-filler-skipper.user.js (${(bundle.length / 1024).toFixed(1)} KB)`);
}

fs.mkdirSync(DIST, { recursive: true });
buildExtensionTarget('chrome', path.join(ROOT, 'src', 'extension', 'manifest.chrome.json'));
buildExtensionTarget('firefox', path.join(ROOT, 'src', 'extension', 'manifest.firefox.json'));
buildUserscript();
