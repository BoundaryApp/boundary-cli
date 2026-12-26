#!/usr/bin/env node
/**
 * Rewrite relative ESM imports/exports in dist/ to include .js extensions
 * so `node dist/index.js` works (TypeScript emits extensionless paths).
 */
import { readdirSync, readFileSync, writeFileSync, statSync } from 'fs';
import { join, dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { existsSync } from 'fs';

const distRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'dist');

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      walk(full, out);
    } else if (name.endsWith('.js')) {
      out.push(full);
    }
  }
  return out;
}

function resolveSpecifier(fromFile, spec) {
  const base = resolve(dirname(fromFile), spec);
  if (existsSync(base) && statSync(base).isFile()) {
    return spec;
  }
  if (existsSync(`${base}.js`)) {
    return `${spec}.js`;
  }
  if (existsSync(join(base, 'index.js'))) {
    return spec.endsWith('/') ? `${spec}index.js` : `${spec}/index.js`;
  }
  return `${spec}.js`;
}

const importExportRe =
  /((?:import|export)\s+(?:type\s+)?(?:[^'"\n]+?\s+from\s+)?|import\s*\(\s*)(['"])(\.\.?\/[^'"]+)\2/g;

let rewritten = 0;
for (const file of walk(distRoot)) {
  const src = readFileSync(file, 'utf8');
  let changed = false;
  const next = src.replace(importExportRe, (match, prefix, quote, spec) => {
    if (spec.endsWith('.js') || spec.endsWith('.json') || spec.endsWith('.node')) {
      return match;
    }
    const fixed = resolveSpecifier(file, spec);
    if (fixed === spec) {
      return match;
    }
    changed = true;
    return `${prefix}${quote}${fixed}${quote}`;
  });
  if (changed) {
    writeFileSync(file, next);
    rewritten += 1;
  }
}

console.log(`Rewrote ESM extensions in ${rewritten} dist file(s)`);
