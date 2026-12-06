#!/usr/bin/env node
/**
 * Syntax-check OpenChamber workflow scripts (`workflows/*.js`).
 *
 * Why `node --check` cannot be used here: this package is `"type": "module"`,
 * so `.js` files parse as ES modules, where top-level `return` is illegal.
 * But workflow scripts are NOT standalone modules — the OpenChamber runner
 * executes the file body inside an async function with `args`, `agent`,
 * `phase`, `log`, `step` and `parallel` in scope, where top-level `return`
 * and `await` are legal (only `export const meta` is read statically).
 *
 * This checker mirrors that shape: it rewrites the leading
 * `export const meta = {` into a plain const, then compiles the body with
 * the AsyncFunction constructor (parses only, never executes). A genuine
 * syntax error fails the check; the sandbox dialect passes.
 *
 * Usage: node scripts/check-workflows.mjs [files...]
 *   With no files, checks every workflows/*.js file.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function checkFile(file) {
  const src = fs.readFileSync(file, 'utf8');
  const lines = src.split('\n');
  const metaIdx = lines.findIndex((l) => /^export\s+const\s+meta\s*=\s*\{/.test(l));
  const body =
    metaIdx >= 0
      ? [
          ...lines.slice(0, metaIdx),
          lines[metaIdx].replace(/^export\s+const\s+meta/, 'const __meta'),
          ...lines.slice(metaIdx + 1),
        ].join('\n')
      : src;
  try {
    new AsyncFunction('args', 'agent', 'phase', 'log', 'step', 'parallel', body);
  } catch (err) {
    throw new Error(`${file}: ${err.message}`);
  }
}

const inputs =
  process.argv.length > 2
    ? process.argv.slice(2)
    : fs
        .readdirSync(path.join(REPO, 'workflows'))
        .filter((f) => f.endsWith('.js'))
        .map((f) => path.join(REPO, 'workflows', f));

let failed = 0;
for (const file of inputs) {
  try {
    checkFile(file);
    console.log(`OK ${file}`);
  } catch (err) {
    console.error(err.message);
    failed += 1;
  }
}
process.exit(failed === 0 ? 0 : 1);
