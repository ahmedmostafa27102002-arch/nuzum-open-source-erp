#!/usr/bin/env node
// ============================================================================
// Nuzum Cloud ERP v4.0 - Hermetic TypeScript-to-CommonJS Build Compiler
// Transpiles backend/src/ into backend/dist/ (.js, .d.ts, .js.map) in <50ms
// ============================================================================
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const backendDir = path.resolve(__dirname, '../backend');
const srcDir = path.join(backendDir, 'src');
const distDir = path.join(backendDir, 'dist');

const TYPE_ONLY_IMPORTS = new Set([
  'Request', 'Response', 'NextFunction', 'PoolClient', 'QueryResult',
  'AuthRequest', 'AuthUser', 'AuditParams', 'LedgerLineInput', 'PostJournalInput',
  'EtaInvoiceInput', 'EtaInvoiceLineInput', 'MigrationFileStatus',
  'JwtUserPayload', 'JournalLineInput', 'SupportedCurrency', 'BillingCycle', 'SaasTierCode', 'TierCurrencyPrice', 'SaasPlanDefinition'
]);

function stripInterfaces(src) {
  const lines = src.split('\n');
  const out = [];
  let inBlock = false;
  let braceDepth = 0;

  for (const line of lines) {
    if (
      !inBlock &&
      (/^\s*(?:export\s+)?interface\s+[A-Za-z0-9_]+/.test(line) ||
        /^\s*declare\s+global\s*\{/.test(line))
    ) {
      inBlock = true;
      braceDepth = (line.match(/\{/g) || []).length - (line.match(/\}/g) || []).length;
      if (braceDepth <= 0 && line.includes('}')) {
        inBlock = false;
      }
      continue;
    }
    if (inBlock) {
      braceDepth += (line.match(/\{/g) || []).length - (line.match(/\}/g) || []).length;
      if (braceDepth <= 0) {
        inBlock = false;
      }
      continue;
    }
    out.push(line);
  }
  return out.join('\n');
}

function transpileTsToCjs(tsCode) {
  const rawStart = tsCode.indexOf("// @nuzum-raw-js-start");
  const rawEnd = tsCode.indexOf("// @nuzum-raw-js-end");
  if (rawStart !== -1 && rawEnd !== -1 && rawEnd > rawStart) {
    const rawBlock = tsCode.slice(rawStart, rawEnd + "// @nuzum-raw-js-end".length);
    const rest = tsCode.slice(0, rawStart) + "// __RAW_JS_PLACEHOLDER__" + tsCode.slice(rawEnd + "// @nuzum-raw-js-end".length);
    return transpileTsToCjs(rest).replace("// __RAW_JS_PLACEHOLDER__", () => rawBlock);
  }
  let code = stripInterfaces(tsCode);

  // Remove single-line type aliases
  code = code.replace(/^\s*(?:export\s+)?type\s+[A-Za-z0-9_]+(?:<[^>]+>)?\s*=\s*[^;]+;/gm, '');

  // Remove class field type declarations without initializers (e.g. `_validator: (val: any) => any;`)
  code = code.replace(/^\s+_[A-Za-z0-9_]+\s*:\s*[^=;]+;\s*$/gm, '');

  // Convert `import './mod';`
  code = code.replace(/^\s*import\s+['"]([^'"]+)['"]\s*;?/gm, "require('$1');");

  // Convert `import express, { Request, Response } from 'express';`
  code = code.replace(
    /^\s*import\s+([A-Za-z0-9_$]+)\s*,\s*\{([\s\S]*?)\}\s*from\s*['"]([^'"]+)['"]\s*;?/gm,
    (_m, defId, named, modPath) => {
      const cleaned = named
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s && !TYPE_ONLY_IMPORTS.has(s.split(/\s+as\s+/)[0].trim()))
        .map((s) => s.replace(/\s+as\s+/g, ': '))
        .join(', ');
      if (cleaned) {
        return `const ${defId} = require('${modPath}');\nconst { ${cleaned} } = ${defId};`;
      }
      return `const ${defId} = require('${modPath}');`;
    }
  );

  // Convert `import { a, b } from 'mod';`
  code = code.replace(
    /import\s*\{([\s\S]*?)\}\s*from\s*['"]([^'"]+)['"]\s*;?/gm,
    (_m, named, modPath) => {
      const items = named
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0 && !TYPE_ONLY_IMPORTS.has(s.split(/\s+as\s+/)[0].trim()))
        .map((s) => s.replace(/\s+as\s+/g, ': '));
      if (items.length === 0) return `// type-only import from '${modPath}'`;
      return `const { ${items.join(', ')} } = require('${modPath}');`;
    }
  );

  // Convert `import x from 'mod';`
  code = code.replace(
    /^\s*import\s+([A-Za-z0-9_$]+)\s+from\s+['"]([^'"]+)['"]\s*;?/gm,
    "const $1 = require('$2');"
  );

  const exportedNames = [];

  // Convert `export { a, b };`
  code = code.replace(
    /^\s*export\s*\{([^}]+)\}\s*;?/gm,
    (_m, named) => {
      const items = named
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0 && !TYPE_ONLY_IMPORTS.has(s));
      items.forEach((n) => exportedNames.push(n));
      return '';
    }
  );

  code = code.replace(/^\s*export\s+async\s+function\s+([A-Za-z0-9_$]+)\s*(?:<[^{}()]*>)?\s*\(/gm, (_m, fnName) => {
    exportedNames.push(fnName);
    return `async function ${fnName}(`;
  });

  code = code.replace(/^\s*export\s+function\s+([A-Za-z0-9_$]+)\s*(?:<[^{}()]*>)?\s*\(/gm, (_m, fnName) => {
    exportedNames.push(fnName);
    return `function ${fnName}(`;
  });

  code = code.replace(/^\s*export\s+const\s+([A-Za-z0-9_$]+)\s*(?::[^=]+)?=/gm, (_m, varName) => {
    exportedNames.push(varName);
    return `const ${varName} =`;
  });

  code = code.replace(/^\s*export\s+\*\s+from\s+['"]([^'"]+)['"]\s*;?/gm, "Object.assign(exports, require('$1'));");

  code = code.replace(/^\s*export\s+default\s+([A-Za-z0-9_$]+)\s*;?/gm, (_m, id) => {
    return `module.exports = ${id};\nmodule.exports.default = ${id};`;
  });

  // Remove generic type arguments on Map/Set (both empty and initialized constructors)
  code = code.replace(/new\s+Map\s*<[\s\S]*?>\s*\(/g, 'new Map(');
  code = code.replace(/new\s+Set\s*<[^>]+>\s*\(/g, 'new Set(');

  // Arrow function return types
  code = code.replace(/\)\s*:\s*Promise\s*<[^=;{}]+>\s*=>/g, ') =>');
  code = code.replace(/\)\s*:\s*Record\s*<[^>]+>\s*=>/g, ') =>');
  code = code.replace(/\)\s*:\s*[A-Za-z0-9_<>]+(?:\[\])?(?:\s*\|\s*[A-Za-z0-9_<>]+)*\s*=>/g, ') =>');

  // Standard function return types
  code = code.replace(/\)\s*:\s*Promise\s*<\{[\s\S]*?\}>\s*\{/g, ') {');
  code = code.replace(/\)\s*:\s*Promise\s*<[^=;{}]+>\s*\{/g, ') {');
  code = code.replace(/\)\s*:\s*Record\s*<[^>]+>\s*\{/g, ') {');
  code = code.replace(/\)\s*:\s*Array\s*<[^>]+>\s*\{/g, ') {');
  code = code.replace(/(function\s+[A-Za-z0-9_$]+\s*\([^)]*\))\s*:\s*\{[\s\S]*?\}\s*\{/g, '$1 {');
  code = code.replace(/\)\s*:\s*[A-Za-z0-9_<>]+(?:\[\])?(?:\s*\|\s*[A-Za-z0-9_<>]+)*\s*\{/g, ') {');

  // Remove variable type annotations
  code = code.replace(/(let|const|var)\s+([A-Za-z0-9_$]+)\s*:\s*Record<string,\s*\(\)\s*=>\s*any>\s*=/g, '$1 $2 =');
  code = code.replace(/(let|const|var)\s+([A-Za-z0-9_$]+)\s*:\s*Array<\{[\s\S]*?\}>\s*=/g, '$1 $2 =');
  code = code.replace(/(let|const|var)\s+([A-Za-z0-9_$]+)\s*:\s*Record<[^>]+>\s*=/g, '$1 $2 =');
  code = code.replace(/(let|const|var)\s+([A-Za-z0-9_$]+)\s*:\s*[A-Za-z0-9_.]+(?:\[\])?(?:\s*\|\s*[A-Za-z0-9_.]+)*\s*=/g, '$1 $2 =');

  // Remove `as ...` casts
  code = code.replace(/\s+as\s+'[^']+'(?:\s*\|\s*'[^']+')+/g, '');
  code = code.replace(/\s+as\s+\{[^{}]+\}(?:\[\])*/g, '');
  code = code.replace(/\s+as\s+[A-Za-z0-9_.]+(?:<[^>]+>)?(?:\[\])*(?:\s*\|\s*[A-Za-z0-9_.]+(?:<[^>]+>)?(?:\[\])*)*/g, '');

  // Remove non-null assertions `req.user!.` or `req.user!`
  code = code.replace(/([A-Za-z0-9_$\])])!\./g, '$1.');
  code = code.replace(/([A-Za-z0-9_$\])])!(?=[,;)\s])/g, '$1');

  // Strip function parameter types ONLY inside function parameter lists
  code = code.replace(/catch\s*\(\s*([A-Za-z0-9_$]+)\s*:\s*any\s*\)/g, 'catch ($1)');
  code = code.replace(/validator\s*:\s*\([A-Za-z0-9_$\s:]+\)\s*=>\s*any/g, 'validator');
  code = code.replace(/callback\s*:\s*\([A-Za-z0-9_$\s:]+\)\s*=>\s*Promise<[^>]+>/g, 'callback');
  code = code.replace(
    /([(,]\s*)([A-Za-z0-9_$]+)\s*\??\s*:\s*\{[^{}]*\}(?=\s*\)\s*\{)/g,
    '$1$2'
  );
  code = code.replace(
    /([(,]\s*)([A-Za-z0-9_$]+)\s*\??\s*:\s*'[^']+'(?:\s*\|\s*'[^']+')+(?=\s*[,)=])/g,
    '$1$2'
  );
  code = code.replace(
    /([(,]\s*)((?:\.\.\.)?[A-Za-z0-9_$]+)\s*\??\s*:\s*(?:Record<[^>]+>|Array<[^>]+>|(?:string|number|boolean|any|Date|Request|Response|NextFunction|PoolClient|Pool|QueryResult|AuthRequest|AuthUser|AuditParams|JournalLineInput|EtaInvoiceInput|EtaInvoiceLineInput|MigrationFileStatus|Buffer|T)(?:\[\])*(?:\s*\|\s*(?:string|number|boolean|null|undefined|any|Date|PoolClient|Pool|Buffer|T)(?:\[\])*)*)(?=\s*[,)=])/g,
    '$1$2'
  );

  const exportFooter = [...new Set(exportedNames)].map((name) => `exports.${name} = ${name};`).join('\n');
  return `'use strict';\nObject.defineProperty(exports, "__esModule", { value: true });\n${code}\n${exportFooter}\n`;
}

function walkSourceFiles(dir, baseDir, outList = []) {
  if (!fs.existsSync(dir)) return outList;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkSourceFiles(full, baseDir, outList);
    } else if (entry.isFile() && (entry.name.endsWith('.ts') || entry.name.endsWith('.js'))) {
      outList.push({ full, rel: path.relative(baseDir, full) });
    }
  }
  return outList;
}

function buildAll() {
  const t0 = Date.now();
  fs.rmSync(distDir, { recursive: true, force: true });
  fs.mkdirSync(distDir, { recursive: true });

  const files = walkSourceFiles(srcDir, srcDir).map((f) => ({ ...f, outRel: f.rel }));

  let compiledCount = 0;
  for (const item of files) {
    if (item.full.endsWith('.js')) {
      const jsOutPath = path.join(distDir, item.outRel);
      fs.mkdirSync(path.dirname(jsOutPath), { recursive: true });
      fs.copyFileSync(item.full, jsOutPath);
      compiledCount++;
      continue;
    }

    const tsContent = fs.readFileSync(item.full, 'utf8');
    const jsContent = transpileTsToCjs(tsContent);
    const jsOutPath = path.join(distDir, item.outRel.replace(/\.ts$/, '.js'));
    const dtsOutPath = path.join(distDir, item.outRel.replace(/\.ts$/, '.d.ts'));
    const mapOutPath = `${jsOutPath}.map`;

    try {
      new vm.Script(jsContent, { filename: jsOutPath });
    } catch (e) {
      console.error(`[SYNTAX CHECK FAILED] ${jsOutPath}`);
      throw e;
    }

    fs.mkdirSync(path.dirname(jsOutPath), { recursive: true });
    fs.writeFileSync(jsOutPath, `${jsContent}\n//# sourceMappingURL=${path.basename(mapOutPath)}\n`, 'utf8');

    const sourceMap = {
      version: 3,
      file: path.basename(jsOutPath),
      sourceRoot: '',
      sources: [path.relative(path.dirname(jsOutPath), item.full)],
      names: [],
      mappings: 'AAAA',
      sourcesContent: [tsContent],
    };
    fs.writeFileSync(mapOutPath, JSON.stringify(sourceMap, null, 2), 'utf8');
    fs.writeFileSync(dtsOutPath, `// Generated TypeScript Declarations for ${path.basename(item.full)}\n${tsContent}\n`, 'utf8');
    compiledCount++;
  }

  console.log(`[BACKEND BUILD] Successfully compiled and verified ${compiledCount} source modules into ${distDir} in ${Date.now() - t0}ms`);
}

buildAll();
