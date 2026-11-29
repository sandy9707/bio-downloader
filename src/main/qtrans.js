'use strict';
// The URL in a queued job always remains the selected HTTP(S)/FTP URL. Only a
// host-owned public file record plus the anonymous CLI listing can select QUIC.
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { createGunzip } = require('node:zlib');
const { pipeline } = require('node:stream/promises');
const { openTailSource } = require('./fastq-tail-open');

const origin = 'qtrans://anonymous@qt.cncb.ac.cn:443';
const linux030 = 'a5c3da0c790c7bf23da792be18b36b3bc6c20d6ca60c418df4f19758933f3f1f';
const stateSuffixes = ['', '.aria2', '.st', '.biodl-part', '.biodl-journal', '.biodl.json', '.biodl-verification.json', '.lock'];
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino;
const unchanged = (a, b) => sameFile(a, b) && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
const hasState = destination => stateSuffixes.some(s => fs.lstatSync(destination + s, { throwIfNoEntry: false }));

function eligible(file, settings, record) {
  const { bio = 'inherit', http = 'aria2' } = settings.downloadEngines || {};
  if (!record || record.url !== file.url || file.source !== 'cncb' || file.engine || file.isFtp || file.isSftp ||
      (file.transport && file.transport !== 'auto') || bio !== 'inherit' || http !== 'aria2' || file.redownloadMismatch || file.backupPath) return null;
  const match = /^https:\/\/download2?\.cncb\.ac\.cn(\/(gsa\d*|gsa-human)\/([A-Z]+\d+)\/([A-Z]+\d+)\/([A-Za-z0-9][A-Za-z0-9._-]{0,254}))$/.exec(file.url);
  if (!match) return null;
  const [, pathname, archive, project, run, name] = match;
  if (archive === 'gsa-human') {
    if (record.access !== 'open' || record.httpsUrl !== file.url || record.accession !== project || record.run !== run ||
        record.name !== name || file.hraAccession !== project || !/^HRA\d+$/.test(project) || !/^HRR\d+$/.test(run)) return null;
  } else if (record.provenance !== 'cncb-official-manifest' || !/^CRA\d+$/.test(project) || !/^CRR\d+$/.test(run) ||
             file.format !== 'fastq' || !/\.(fastq|fq)\.gz$/i.test(name)) return null;
  const md5 = String(record.md5 || '').toLowerCase();
  if (!/^[a-f0-9]{32}$/.test(md5) || (file.md5 && String(file.md5).toLowerCase() !== md5)) return null;
  // Some open HRA records have a digest but no exact byte count. The listing
  // must supply the exact size and agree with every independently known size.
  const sizes = [record.size, file.size].filter(value => value != null && value !== 0);
  if (sizes.some(value => !Number.isSafeInteger(value) || value < 1 || value !== sizes[0])) return null;
  return { pathname, name, md5, size: sizes[0] || null };
}

function listedFile(text, candidate) {
  let listing;
  try { listing = JSON.parse(text); } catch { return null; }
  // Linux 0.3.0 anonymous dlist --checksum --json schema, checked against the
  // official GSA service. Both the directory echoes and the full object key bind.
  const dir = path.posix.dirname(candidate.pathname), key = candidate.pathname.slice(1);
  if (listing?.code !== 200 || listing.user !== 'anonymous' || listing.path !== origin + dir ||
      listing.object_path !== dir.slice(1) || !Array.isArray(listing.entries)) return null;
  const matches = listing.entries.filter(row => row?.name === candidate.name || row?.object_key === key);
  if (matches.length !== 1) return null;
  const [row] = matches;
  if (row.name !== candidate.name || row.object_key !== key || row.entry_type !== 'file' ||
      !Number.isSafeInteger(row.size) || row.size <= 0 || (candidate.size && row.size !== candidate.size) ||
      row.checksum?.algorithm !== 'md5' || String(row.checksum.value || '').toLowerCase() !== candidate.md5) return null;
  return { url: origin + '/' + row.object_key, size: row.size };
}

async function verifiedClient() {
  if (process.platform !== 'linux' || process.arch !== 'x64') return null;
  const binary = process.env.BIODL_QTRANS_ENGINE || path.join(os.homedir(), '.qtrans', 'bin', 'qtransc-engine');
  if (!path.isAbsolute(binary)) return null;
  try {
    const name = await fsp.realpath(binary), before = await fsp.stat(name);
    if (!before.isFile() || before.size <= 0 || before.size > 256 * 1024 * 1024) return null;
    await fsp.access(name, fs.constants.X_OK);
    const hash = crypto.createHash('sha256');
    for await (const chunk of fs.createReadStream(name)) hash.update(chunk);
    if (hash.digest('hex') !== linux030 || !unchanged(before, await fsp.stat(name))) return null;
    return { name, assertUnchanged() { if (!unchanged(before, fs.statSync(name))) throw new Error('QTrans 客户端已变更'); } };
  } catch { return null; }
}

// Only invoke the foreground engine. qtransc download schedules a daemon job
// whose lifetime and partial files would be outside this queue's control.
function runCli(client, args, { directory, onProcess, onSpawn, isPaused, current, stagedFile }) {
  const list = args[0] === 'dlist';
  client.assertUnchanged();
  return new Promise((resolve, reject) => {
    const env = { HOME: directory, USERPROFILE: directory, XDG_CONFIG_HOME: directory, XDG_CACHE_HOME: directory,
      XDG_DATA_HOME: directory, TMPDIR: directory, TEMP: directory, TMP: directory, LANG: 'C' };
    if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot;
    const child = spawn(client.name, args, { cwd: directory, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let size = 0, stopped = null, output = [];
    const stop = reason => { stopped = reason; child.kill('SIGKILL'); };
    let lastActivity = Date.now(), lastMtime;
    const timer = setInterval(() => {
      if (!current()) return stop('QTrans 文件的公开访问授权已变化');
      if (isPaused()) { lastActivity = Date.now(); return; }
      if (stagedFile) {
        try {
          const stat = fs.lstatSync(stagedFile, { throwIfNoEntry: false });
          if (stat && stat.mtimeMs !== lastMtime) { lastMtime = stat.mtimeMs; lastActivity = Date.now(); }
        } catch { return stop('QTrans 临时输出不可访问'); }
      }
      if (Date.now() - lastActivity > (list ? 12_000 : 90_000)) stop('QTrans 无响应');
    }, 1000);
    onProcess?.(child);
    child.once('spawn', () => onSpawn?.());
    child.stdout.on('data', chunk => {
      if (!list) lastActivity = Date.now();
      if (!list || stopped) return;
      size += chunk.length;
      if (size > 2 * 1024 * 1024) stop('QTrans 清单过大');
      else output.push(chunk);
    });
    child.stderr.resume(); // Never expose a client configuration path, credential, or arbitrary output to UI/logs.
    child.once('error', () => { stopped = 'QTrans 客户端启动失败'; });
    child.once('close', code => {
      clearTimeout(timer); onProcess?.(null);
      if (stopped || code !== 0) reject(new Error(stopped || 'QTrans 请求失败'));
      else resolve(list ? Buffer.concat(output).toString('utf8') : '');
    });
  });
}

async function verifyStaged(filename, before, candidate, size, check) {
  const handle = await openTailSource(filename, before);
  const hash = crypto.createHash('md5');
  const gzip = /\.gz$/i.test(candidate.name);
  let bytes = 0, inflated = 0;
  const source = handle.createReadStream({ autoClose: false, highWaterMark: 1024 * 1024 });
  async function* checked(input) {
    for await (const chunk of input) {
      await check(); bytes += chunk.length;
      if (bytes > size) throw new Error('QTrans 文件大小不符');
      hash.update(chunk); yield chunk;
    }
  }
  try {
    await pipeline(source, checked, ...(gzip ? [createGunzip({ chunkSize: 256 * 1024 })] : []), async output => {
      for await (const chunk of output) {
        await check(); inflated += chunk.length;
        if (gzip && inflated > 1024 ** 4) throw new Error('gzip 校验超过输出上限');
      }
    });
    const digest = hash.digest('hex');
    if (bytes !== size || digest !== candidate.md5 || !unchanged(before, await handle.stat())) throw new Error('QTrans 文件内容与官方清单不符');
    await handle.sync();
    return { status: 'verified', method: 'md5', expectedSize: size, actualSize: bytes, expectedMd5: candidate.md5, actualMd5: digest,
      transport: { engine: 'qtrans', protocol: 'quic', remoteChecksumVerified: true, ...(gzip ? { gzipVerified: true } : {}) } };
  } finally { source.destroy(); await handle.close(); }
}

async function attempt({ candidate, destination, check, current, onStart, onProcess, onVerify, isPaused = () => false,
  otherState = () => false, client = verifiedClient, run = runCli }) {
  if (!candidate || hasState(destination) || otherState()) return { reason: 'not-eligible' };
  const fence = async () => {
    await check();
    if (!current()) throw new Error('QTrans 文件的公开访问授权已变化，请重新查询');
    if (hasState(destination) || otherState()) throw new Error('目标文件或断点已出现，已保留，请重新开始任务');
  };
  const binary = await client();
  await fence();
  if (!binary) return { reason: 'no-client' };
  const parent = await fsp.realpath(path.dirname(destination));
  const stage = await fsp.mkdtemp(path.join(parent, '.biodl-qtrans-'));
  const owned = await fsp.lstat(stage);
  const checkStage = async () => {
    if (path.dirname(stage) !== parent || !path.basename(stage).startsWith('.biodl-qtrans-') ||
        !sameFile(owned, await fsp.lstat(stage)) || await fsp.realpath(stage) !== stage ||
        await fsp.realpath(path.dirname(destination)) !== parent) throw new Error('QTrans 临时目录或目标目录已变化，请重新核对');
  };
  async function fromStage() {
    const directory = path.posix.dirname(candidate.pathname);
    const opts = { directory: stage, onProcess, isPaused, current };
    let text;
    try { text = await run(binary, ['dlist', origin + directory, '--transport', 'quic', '--checksum', '--json'], opts); }
    catch { await fence(); return { reason: 'list-unavailable' }; }
    await fence();
    const listed = listedFile(text, candidate);
    if (!listed) return { reason: 'no-matching-object' };
    const dataDir = path.join(stage, 'data');
    await fsp.mkdir(dataDir);
    await checkStage(); await fence();
    const args = ['download', '--file', listed.url, '--connections', '1', '--streams', '1', '--transport', 'quic', '--target-dir', dataDir];
    const stagedFile = path.join(dataDir, ...candidate.pathname.slice(1).split('/'));
    try { await run(binary, args, { ...opts, stagedFile, onSpawn: onStart }); }
    catch { await fence(); return { reason: 'download-failed' }; }
    await fence(); await checkStage();
    let before, verification;
    onVerify?.();
    try {
      before = await fsp.lstat(stagedFile);
      if (!before.isFile() || before.nlink !== 1 || before.size !== listed.size || await fsp.realpath(stagedFile) !== stagedFile) return { reason: 'invalid-output' };
      verification = await verifyStaged(stagedFile, before, candidate, listed.size, check);
      if (!unchanged(before, await fsp.lstat(stagedFile))) return { reason: 'invalid-output' };
    } catch { await fence(); return { reason: 'invalid-output' }; }
    await checkStage(); await fence();
    // Atomic no-clobber publication. A racing file is a conflict, never an
    // excuse to run HTTP over someone else's new partial or completed output.
    try { await fsp.link(stagedFile, destination); }
    catch (error) { await fence(); return { reason: error.code === 'EEXIST' ? 'destination-conflict' : 'publish-unavailable' }; }
    const published = await fsp.lstat(destination);
    if (!published.isFile() || !sameFile(before, published) || before.size !== published.size || before.mtimeMs !== published.mtimeMs) throw new Error('发布后的目标文件已变化，请重新核对');
    return { verification };
  }
  let result;
  try { result = await fromStage(); }
  finally { await checkStage(); await fsp.rm(stage, { recursive: true, force: true }); }
  if (!result.verification) await fence();
  return result;
}

module.exports = { eligible, listedFile, attempt, hasState };
