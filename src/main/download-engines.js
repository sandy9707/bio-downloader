const fs = require('fs');
const redact = text => text.replace(/(\w+:\/\/)[^\s/]*@/g, '$1[redacted]@').replace(/([?&](?:token|password|key|signature)=)[^&\s]+/gi, '$1[redacted]');
const { spawn } = require('child_process');
const policy = require('../../shared/download-engine-policy');
const { defaults, migrateEngineSettings, storeEngineSettings } = policy;
// Bounded, no-follow regular-file inspection. Never read a FIFO/device or an
// unbounded control file while selecting an engine; the worker validates bytes.
function readLegacyBinding(filename) {
  const record = filename + '.biodl.json';
  let fd;
  try {
    const before = fs.lstatSync(record);
    if (!before.isFile() || before.isSymbolicLink() || before.size > 1024 * 1024 || !fs.existsSync(filename)) return null;
    fd = fs.openSync(record, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.size > 1024 * 1024) return null;
    const buffer = Buffer.alloc(opened.size + 1);
    let length = 0, count;
    while (length < buffer.length && (count = fs.readSync(fd, buffer, length, buffer.length - length, length))) length += count;
    if (length !== opened.size) return null;
    const state = JSON.parse(buffer.subarray(0, length).toString('utf8'));
    return ['aria2', 'axel'].includes(state?.engine) ? state.engine : null;
  } catch (_) { return null; } finally { if (fd !== undefined) fs.closeSync(fd); }
}
function checkpointEngine(filename) {
  if (!filename) return null;
  // lstat also detects dangling symlinks: an unsafe artifact must not silently
  // disappear and permit a different engine to overwrite its target.
  const exists = suffix => { try { fs.lstatSync(filename + suffix); return true; } catch (e) { if (e.code === 'ENOENT') return false; throw e; } };
  const native = exists('.biodl-part') || exists('.biodl-journal');
  if (native && ['.st', '.aria2', '.biodl.json'].some(exists)) throw new Error('同时存在不同内核的断点，已保留文件，请先核对来源');
  if (exists('.st') && exists('.aria2')) throw new Error('同时存在两种下载器断点，已保留文件，请先核对断点来源');
  if (native) return 'native';
  if (exists('.st')) return 'axel';
  if (exists('.aria2')) return 'aria2';
  return readLegacyBinding(filename);
}
function resolveDownloadPlan(file, settings = {}, filename, options = {}) {
  const diskEngine = checkpointEngine(filename);
  // Trusted host-only argument, obtained from readJournalBinding (hash chain +
  // URL identity), including a recovery journal stored in the isolated profile.
  // Never accept this object directly from renderer/file/task metadata.
  const binding = options.nativeBinding;
  if (binding != null) {
    const keys = ['engine', 'rangeTransport', 'sourceKey', 'size', 'etag', 'blockSize', 'transferId', 'recovery'];
    if (typeof binding !== 'object' || Array.isArray(binding) || ![Object.prototype, null].includes(Object.getPrototypeOf(binding)) ||
        Object.keys(binding).some(key => !keys.includes(key)) || binding.engine !== 'native' || !['axios', 'curl-range'].includes(binding.rangeTransport)) throw new Error('无效 native journal 绑定');
    // Shape only: manifest provenance and matching recovery options remain the
    // host/worker's responsibility. This is exactly the journal header contract.
    const recovery = binding.recovery;
    if (recovery != null && (typeof recovery !== 'object' || Array.isArray(recovery) || ![Object.prototype, null].includes(Object.getPrototypeOf(recovery)) ||
        Object.keys(recovery).some(key => !['strategy', 'binding'].includes(key)) || recovery.strategy !== 'cncb-strong-etag-v1' || !/^[a-f0-9]{64}$/.test(recovery.binding || ''))) throw new Error('无效 native recovery 绑定');
    if (diskEngine && diskEngine !== 'native') throw new Error('同时存在不同内核的断点，已保留文件，请先核对来源');
  }
  const engine = binding ? 'native' : diskEngine;
  if (!engine) return policy.resolveDownloadPlan(file, settings);
  let rangeTransport = null;
  if (engine === 'native') {
    let hasJournal;
    if (filename) try { fs.lstatSync(filename + '.biodl-journal'); hasJournal = true; } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (hasJournal && !binding) { const e = new Error('native journal 需要已验证的绑定 (nativeBinding)'); e.code = 'NATIVE_BINDING_REQUIRED'; throw e; }
    rangeTransport = binding?.rangeTransport || 'axios';
  }
  const segmentMode = policy.normalizeCurlRangeSegments(settings?.curlRangeSegments);
  const curlConnections = segmentMode === 'auto' ? 24 : segmentMode;
  return { engine, rangeTransport, source: policy.classifySource(file.url), protocol: new URL(file.url).protocol.slice(0,-1), group: policy.protocolGroup(file.url),
    selectedBy: 'checkpoint', reason: 'checkpoint', explicit: true, allowAutomaticRoute: false,
    connections: rangeTransport === 'curl-range' ? curlConnections : null,
    adaptiveSegments: rangeTransport === 'curl-range' ? segmentMode === 'auto' : false };
}
function selectEngine(file, settings = {}, filename) {
  // Legacy synchronous callers only need the engine. Full transport selection
  // requires the async hash-chain reader's validated nativeBinding above.
  return checkpointEngine(filename) || policy.resolveDownloadPlan(file, settings).engine;
}
// OpenSSL's provider is loaded dynamically and is not listed in PE imports.
// Keep this runtime setting private to the aria2 child process.
function ariaEnvironment(binary, env = process.env) {
  const result = { ...env }, dir = require('path').dirname(binary);
  if (process.platform === 'win32' && fs.existsSync(require('path').join(dir, 'legacy.dll'))) result.OPENSSL_MODULES = '.';
  return result;
}
// The Windows OpenSSL loader rejects non-ASCII absolute provider paths.
// Resolve its bundled provider relative to the child working directory instead;
// Node/Windows can set that directory using the Unicode API.
function ariaWorkingDirectory(binary) {
  const dir = require('path').dirname(binary);
  return process.platform === 'win32' && fs.existsSync(require('path').join(dir, 'legacy.dll')) ? dir : undefined;
}
function ariaArgs({ url, filename, threads = 16, proxy = '', binary }) {
  const path = require('path');
  return ['--no-conf=true', '--no-netrc=true', '--enable-color=false', '--human-readable=false',
    '--disable-ipv6=true',
    '--continue=true', '--always-resume=true', '--auto-save-interval=1',
    '--auto-file-renaming=false', '--allow-overwrite=false', '--file-allocation=none',
    '--follow-torrent=false', '--follow-metalink=false', '--check-integrity=false', '--summary-interval=1', '--console-log-level=warn',
    '--stderr=true', '--show-console-readout=false', '--truncate-console-readout=false',
    '--download-result=hide', '--max-tries=5', '--retry-wait=1', '--connect-timeout=10', '--timeout=15', '--disk-cache=64M',
    '--max-connection-per-server=' + Math.min(16, threads), '--split=' + Math.min(16, threads), '--min-split-size=1M',
    '--all-proxy=' + proxy, '--http-proxy=' + proxy, '--https-proxy=' + proxy, '--ftp-proxy=' + proxy,
    '--no-proxy=', ...(binary && fs.existsSync(path.join(path.dirname(binary), 'ca-certificates.crt')) ? ['--ca-certificate=' + path.join(path.dirname(binary), 'ca-certificates.crt')] : []), '--dir=' + path.dirname(filename), '--out=' + path.basename(filename), url];
}
function runAria({ binary, url, filename, threads, env, proxy = '', onProcess = () => {}, onProgress = () => {}, log = () => {} }) {
  return new Promise((resolve, reject) => {
    const cleanEnv = ariaEnvironment(binary, env);
    for (const key of Object.keys(cleanEnv)) if (/^(http|https|ftp|all|no)_proxy$/i.test(key)) delete cleanEnv[key];
    const proc = spawn(binary, ariaArgs({ url, filename, threads, proxy, binary }), { env: cleanEnv, cwd: ariaWorkingDirectory(binary), windowsHide: true });
    let tail = '';
    onProcess(proc);
    // stdout and stderr are independent streams; never join their partial lines.
    // Periodic summaries on stderr avoid buffered stdout and stale TTY readouts
    // in Windows GUI applications. Parse the final summary in each chunk.
    const output = () => {
      let fragment = '';
      return data => {
        const text = redact(data.toString()); tail = (tail + text).slice(-3000); fragment += text;
        const lines = fragment.split(/[\r\n]/); fragment = lines.pop().slice(-2000);
        let progress;
        for (const line of lines) {
          const match = /\[#\w+\s+(\d+)B\/(\d+)B\((?:\d+%|--%)\).*?DL:(\d+)B/.exec(line);
          if (match) {
            const receivedBytes = +match[1], totalBytes = +match[2], speedBps = +match[3];
            const cn = /\bCN:(\d+)\b/.exec(line);
            progress = { receivedBytes, totalBytes, speedBps, activeConnections: cn ? Number(cn[1]) : null,
              percentage: totalBytes > 0 ? Math.min(100, Math.floor(receivedBytes * 1000 / totalBytes) / 10) : 0,
              speed: (speedBps / 1024).toFixed(1) + ' KB/s' };
          } else if (/error|failed|exception/i.test(line)) log(line + '\n');
        }
        if (progress) onProgress(progress);
      };
    };
    proc.stdout.on('data', output()); proc.stderr.on('data', output());
    proc.once('error', reject);
    proc.once('close', code => code === 0 ? resolve() : reject(new Error('aria2c 退出码 ' + code + ': ' + tail.trim().slice(-400))));
  });
}
module.exports = { ...policy, defaults, migrateEngineSettings, storeEngineSettings, resolveDownloadPlan, selectEngine, ariaArgs, ariaEnvironment, ariaWorkingDirectory, runAria };
