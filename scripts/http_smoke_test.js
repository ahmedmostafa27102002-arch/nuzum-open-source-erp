#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');

const baseUrl = (process.env.SMOKE_BASE_URL || 'http://127.0.0.1:4000').replace(/\/+$/, '');
const routes = [
  '/api/v1/health',
  '/api/v1/health/ready',
  '/website',
  '/deck',
  '/trust',
  '/b2b-portal',
  '/api/v1/b2b-portal/summary'
];

async function main() {
  for (const route of routes) {
    const response = await fetch(`${baseUrl}${route}`);
    assert.equal(response.status, 200, `${route} returned HTTP ${response.status}`);
    console.log(`[OK] ${route} -> ${response.status}`);
  }
}

main().catch((error) => {
  console.error(`[HTTP SMOKE ERROR] ${error.message}`);
  process.exitCode = 1;
});
