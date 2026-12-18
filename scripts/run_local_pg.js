#!/usr/bin/env node
/**
 * Nuzum ERP - Local PostgreSQL 16 CLI Wrapper
 * Automatically discovers native PostgreSQL 16 binaries (psql, pg_dump)
 * from the workstation installation and executes them seamlessly.
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const candidates = [
  'C:\\Program Files\\Odoo 20.0.20261001\\PostgreSQL\\bin',
  'C:\\Program Files\\PostgreSQL\\16\\bin',
  'C:\\Program Files\\PostgreSQL\\bin',
];

const foundDir = candidates.find(dir => fs.existsSync(path.join(dir, 'psql.exe')));
if (!foundDir) {
  console.error('[PG ERROR] psql.exe not found in standard directories.');
  process.exit(1);
}

const tool = process.argv[2] || 'psql';
const toolExe = path.join(foundDir, `${tool}.exe`);

if (!fs.existsSync(toolExe)) {
  console.error(`[PG ERROR] ${tool}.exe not found in ${foundDir}`);
  process.exit(1);
}

const userArgs = process.argv.slice(3);
console.log(`[NUZUM PG TOOL] Executing native ${toolExe}...`);

const proc = spawn(toolExe, userArgs, {
  stdio: 'inherit',
  env: process.env,
});

proc.on('close', code => {
  process.exit(code || 0);
});
