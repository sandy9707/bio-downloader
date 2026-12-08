#!/usr/bin/env node
'use strict';
// Sync the authoritative BioDownloader-Engine runtime files into Lite's src/main/biodl-engine/
// and verify exact SHA-256 parity across every synced file.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const LITE_ROOT = path.resolve(__dirname, '..');
const ENGINE_ROOT = path.resolve(LITE_ROOT, '..', 'BioDownloader-Engine');
const DEST_ROOT = path.join(LITE_ROOT, 'src', 'main', 'biodl-engine');

const SYNC_FILES = [
  'package.json',
  'bin/biodl-fetch.js',
  'src/index.js',
  'src/curl-range.js',
  'src/verify.js',
  'src/repair.js'
];

function sha256(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function syncEngine({ checkOnly = false } = {}) {
  if (!fs.existsSync(ENGINE_ROOT)) {
    throw new Error(`Upstream BioDownloader-Engine repo not found: ${ENGINE_ROOT}`);
  }
  const report = [];
  for (const rel of SYNC_FILES) {
    const src = path.join(ENGINE_ROOT, rel);
    const dst = path.join(DEST_ROOT, rel);
    if (!fs.existsSync(src)) {
      throw new Error(`Missing upstream file: ${src}`);
    }
    const srcHash = sha256(src);
    if (!checkOnly) {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
      if (rel === 'bin/biodl-fetch.js') fs.chmodSync(dst, 0o755);
    }
    if (!fs.existsSync(dst)) {
      throw new Error(`Missing vendored file: ${dst}`);
    }
    const dstHash = sha256(dst);
    if (srcHash !== dstHash) {
      throw new Error(`SHA-256 mismatch for ${rel}: upstream=${srcHash} vendored=${dstHash}`);
    }
    report.push({ file: rel, sha256: dstHash });
  }
  return report;
}

if (require.main === module) {
  const checkOnly = process.argv.includes('--check');
  const report = syncEngine({ checkOnly });
  console.log(JSON.stringify({ ok: true, mode: checkOnly ? 'check' : 'sync', files: report }, null, 2));
}

module.exports = { SYNC_FILES, ENGINE_ROOT, DEST_ROOT, sha256, syncEngine };
