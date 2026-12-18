#!/usr/bin/env node
/**
 * Nuzum Cloud ERP v4.0 - Frontend Production Bundle & Offline Assets Builder
 * Generates frontend/dist/, backend/public/, and root public/ with index.html, manifest.json,
 * app.js (standalone modular script), offline Arabic & Inter fonts, vendor libraries,
 * and pre-extracted JS bundle + source map.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const frontendDir = path.resolve(__dirname, '../frontend');
const appJsPath = path.join(frontendDir, 'app.js');

// Mandatory Pre-Flight Quality Gate: Syntax validation on app.js
if (fs.existsSync(appJsPath)) {
  try {
    execFileSync(process.execPath, ['--check', appJsPath], { stdio: 'pipe' });
    console.log('[FRONTEND BUILD] Syntax check passed: app.js is valid JavaScript.');
  } catch (syntaxErr) {
    console.error('[FRONTEND BUILD ERROR] Syntax check failed on app.js! Bundle creation aborted.');
    console.error(syntaxErr.stderr ? syntaxErr.stderr.toString() : syntaxErr.message);
    process.exit(1);
  }
}
const distDir = path.join(frontendDir, 'dist');
const fontsDir = path.join(frontendDir, 'assets', 'fonts');
const vendorDir = path.join(frontendDir, 'assets', 'vendor');
const cssDir = path.join(frontendDir, 'assets', 'css');
const distFontsDir = path.join(distDir, 'assets', 'fonts');
const distVendorDir = path.join(distDir, 'assets', 'vendor');
const distJsDir = path.join(distDir, 'assets', 'js');

// Build Tailwind CSS if input.css exists
const tailwindCli = path.join(frontendDir, 'node_modules', 'tailwindcss', 'lib', 'cli.js');
const inputCss = path.join(frontendDir, 'src', 'input.css');
const outputCss = path.join(cssDir, 'tailwind.min.css');
if (fs.existsSync(tailwindCli) && fs.existsSync(inputCss)) {
  try {
    fs.mkdirSync(cssDir, { recursive: true });
    execFileSync(process.execPath, [tailwindCli, '-i', inputCss, '-o', outputCss, '--minify'], { cwd: frontendDir, stdio: 'pipe' });
    console.log('[FRONTEND BUILD] Pre-built static Tailwind CSS bundle (tailwind.min.css).');
  } catch (twErr) {
    console.warn('[FRONTEND BUILD WARN] Tailwind build error, using existing css:', twErr.message);
  }
}

const backendPublicDir = path.resolve(__dirname, '../backend/public');
const rootPublicDir = path.resolve(__dirname, '../public');

const targetDirs = [distDir, backendPublicDir, rootPublicDir];

targetDirs.forEach(dir => {
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(dir, 'assets', 'fonts'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'assets', 'vendor'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'assets', 'css'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'assets', 'js'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'assets', 'img'), { recursive: true });
});

if (fs.existsSync(cssDir)) {
  for (const cf of fs.readdirSync(cssDir)) {
    const srcCss = path.join(cssDir, cf);
    if (fs.statSync(srcCss).isFile()) {
      targetDirs.forEach(dir => fs.copyFileSync(srcCss, path.join(dir, 'assets', 'css', cf)));
    }
  }
}

const systemFonts = [
  '/usr/share/fonts/truetype/noto/NotoSansArabic-Regular.ttf',
  '/usr/share/fonts/truetype/noto/NotoSansArabic-Bold.ttf',
  '/usr/share/fonts/truetype/noto/NotoKufiArabic-Regular.ttf',
  '/usr/share/fonts/truetype/noto/NotoKufiArabic-Bold.ttf',
  '/usr/share/fonts/opentype/inter/Inter-Regular.otf',
  '/usr/share/fonts/opentype/inter/Inter-Bold.otf',
  '/usr/share/fonts/opentype/inter/InterDisplay-Bold.otf',
];

for (const sf of systemFonts) {
  if (fs.existsSync(sf)) {
    const base = path.basename(sf);
    fs.copyFileSync(sf, path.join(fontsDir, base));
  }
}

if (fs.existsSync(fontsDir)) {
  for (const f of fs.readdirSync(fontsDir)) {
    const srcFile = path.join(fontsDir, f);
    if (fs.statSync(srcFile).isFile()) {
      targetDirs.forEach(dir => fs.copyFileSync(srcFile, path.join(dir, 'assets', 'fonts', f)));
    }
  }
}

if (fs.existsSync(vendorDir)) {
  for (const vf of fs.readdirSync(vendorDir)) {
    const srcVendor = path.join(vendorDir, vf);
    if (fs.statSync(srcVendor).isFile()) {
      targetDirs.forEach(dir => fs.copyFileSync(srcVendor, path.join(dir, 'assets', 'vendor', vf)));
    }
  }
}

// Copy all images and screenshots recursively
const imgDir = path.join(frontendDir, 'assets', 'img');
function copyDirRecursive(src, dest) {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dest, { recursive: true });
  for (const item of fs.readdirSync(src)) {
    const s = path.join(src, item);
    const d = path.join(dest, item);
    if (fs.statSync(s).isDirectory()) {
      copyDirRecursive(s, d);
    } else {
      fs.copyFileSync(s, d);
    }
  }
}

targetDirs.forEach(dir => {
  copyDirRecursive(imgDir, path.join(dir, 'assets', 'img'));
});

const indexHtml = fs.readFileSync(path.join(frontendDir, 'index.html'), 'utf8');
targetDirs.forEach(dir => {
  fs.writeFileSync(path.join(dir, 'index.html'), indexHtml, 'utf8');
});

/**
 * Brace-balanced, string/comment-aware stripper for `if (window.__TEST__ === true) { ... }` blocks
 * Avoids regex truncation on nested braces that previously broke syntax in BUILD_MODE=production.
 */
function stripWindowTestBlocks(source) {
  const pattern = /if\s*\(\s*window\.__TEST__\s*===?\s*true\s*\)\s*\{/g;
  let result = '';
  let lastIndex = 0;
  let match;

  while ((match = pattern.exec(source)) !== null) {
    result += source.slice(lastIndex, match.index);
    const openBraceIdx = match.index + match[0].length - 1;
    let depth = 1;
    let i = openBraceIdx + 1;
    while (i < source.length && depth > 0) {
      const ch = source[i];
      const next = source[i + 1];
      if (ch === '/' && next === '/') {
        i += 2;
        while (i < source.length && source[i] !== '\n') i++;
        continue;
      }
      if (ch === '/' && next === '*') {
        i += 2;
        while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i++;
        i += 2;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') {
        const quote = ch;
        i++;
        while (i < source.length) {
          if (source[i] === '\\') {
            i += 2;
            continue;
          }
          if (source[i] === quote) {
            i++;
            break;
          }
          i++;
        }
        continue;
      }
      if (ch === '{') depth++;
      else if (ch === '}') depth--;
      i++;
    }
    result += '/* [PROD_BUILD] window.__TEST__ block stripped */';
    lastIndex = i;
    pattern.lastIndex = i;
  }

  result += source.slice(lastIndex);
  return result;
}

// Sync app.js to all target directories (with window.__TEST__ runtime guard preserved; stripped in BUILD_MODE=production)
let appJsCode = '';
if (fs.existsSync(appJsPath)) {
  const rawCode = fs.readFileSync(appJsPath, 'utf8');
  const isStrictProd = process.env.BUILD_MODE === 'production';
  appJsCode = isStrictProd ? stripWindowTestBlocks(rawCode) : rawCode;
  const appJsMap = JSON.stringify({
    version: 3,
    file: 'app.js',
    sources: ['app.js'],
    sourcesContent: [appJsCode],
  });

  targetDirs.forEach(dir => {
    // Write at root (/app.js)
    fs.writeFileSync(path.join(dir, 'app.js'), appJsCode, 'utf8');
    if (!isStrictProd) {
      fs.writeFileSync(path.join(dir, 'app.js.map'), appJsMap, 'utf8');
    } else if (fs.existsSync(path.join(dir, 'app.js.map'))) {
      fs.unlinkSync(path.join(dir, 'app.js.map'));
    }

    // Also write under assets/js/ (/assets/js/app.js)
    const jsDir = path.join(dir, 'assets', 'js');
    fs.mkdirSync(jsDir, { recursive: true });
    fs.writeFileSync(path.join(jsDir, 'app.js'), appJsCode, 'utf8');
    fs.writeFileSync(path.join(jsDir, 'nuzum-erp-core.bundle.js'), appJsCode, 'utf8');
    if (!isStrictProd) {
      fs.writeFileSync(path.join(jsDir, 'app.js.map'), appJsMap, 'utf8');
      fs.writeFileSync(path.join(jsDir, 'nuzum-erp-core.bundle.js.map'), appJsMap, 'utf8');
    } else {
      if (fs.existsSync(path.join(jsDir, 'app.js.map'))) fs.unlinkSync(path.join(jsDir, 'app.js.map'));
      if (fs.existsSync(path.join(jsDir, 'nuzum-erp-core.bundle.js.map'))) fs.unlinkSync(path.join(jsDir, 'nuzum-erp-core.bundle.js.map'));
    }
  });

  // Post-Transform Quality Gate: Verify emitted bundle is syntactically valid JavaScript
  const emittedBundlePath = path.join(distDir, 'app.js');
  try {
    execFileSync(process.execPath, ['--check', emittedBundlePath], { stdio: 'pipe' });
  } catch (postSyntaxErr) {
    console.error('[FRONTEND BUILD ERROR] Post-transform syntax check failed on dist/app.js!');
    console.error(postSyntaxErr.stderr ? postSyntaxErr.stderr.toString() : postSyntaxErr.message);
    process.exit(1);
  }
}

// Sync PWA assets (sw.js and manifest.json)
const pwaFilesToSync = ['sw.js', 'manifest.json'];
pwaFilesToSync.forEach(file => {
  const src = path.join(frontendDir, file);
  if (fs.existsSync(src)) {
    const fileContent = fs.readFileSync(src, 'utf8');
    targetDirs.forEach(dir => {
      fs.writeFileSync(path.join(dir, file), fileContent, 'utf8');
    });
  }
});

if (fs.existsSync(path.join(frontendDir, 'manifest.json'))) {
  const manifestContent = fs.readFileSync(path.join(frontendDir, 'manifest.json'), 'utf8');
  targetDirs.forEach(dir => {
    fs.writeFileSync(path.join(dir, 'manifest.json'), manifestContent, 'utf8');
  });
}

console.log(`[FRONTEND BUILD] Built production bundle in ${distDir}, ${backendPublicDir}, and ${rootPublicDir} (${(Buffer.byteLength(appJsCode) / 1024).toFixed(1)} KB app.js + offline Arabic/Inter fonts + vendor libs).`);
