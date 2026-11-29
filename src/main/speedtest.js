'use strict';
const axios = require('axios');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { performance } = require('node:perf_hooks');
const { spawn } = require('node:child_process');
const { runAria, ariaEnvironment } = require('./download-engines');
const { startNativeDownload } = require('./native-download');
const { openSample } = require('./speedtest-range');
const defaults = require('../../shared/speedtest-sources');

// Freeze both time and payload on stop. Engine teardown, temp cleanup and IPC
// delivery can take longer and must not reduce the reported average.
function measurement({ signal, timeoutMs, onProgress = () => {} }, connectionLimit) {
  const started = performance.now(), controller = new AbortController();
  let ended, reason, error, bytesReceived = 0, totalBytes = null, activeConnections = 0, peakConnections = 0;
  function snapshot() {
    const elapsedSeconds = Math.max(0.000001, ((ended ?? performance.now()) - started) / 1000);
    return { bytesReceived, totalBytes, elapsedSeconds, bytesPerSecond: bytesReceived / elapsedSeconds,
      activeConnections, peakConnections, connectionLimit };
  }
  const progress = () => onProgress(snapshot());
  function stop(why, failure) {
    if (ended !== undefined) return;
    ended = performance.now(); reason = why; error = failure;
    clearInterval(ticker); clearTimeout(deadline);
    controller.abort();
  }
  const deadline = setTimeout(() => stop('duration'), Math.min(defaults.durationMs, Math.max(250, Number(timeoutMs) || defaults.durationMs)));
  const ticker = setInterval(progress, 200);
  const cancel = () => stop('stopped');
  if (signal?.aborted) cancel(); else signal?.addEventListener('abort', cancel, { once: true });
  return {
    signal: controller.signal, stop,
    add(bytes) { if (ended === undefined) bytesReceived += bytes; return bytesReceived; },
    total(bytes) { if (Number(bytes) > 0) totalBytes = Number(bytes); },
    connections(count) { if (ended === undefined) { activeConnections = count; peakConnections = Math.max(count, peakConnections); } },
    finish(failure) {
      stop(failure ? 'failed' : 'completed', failure);
      signal?.removeEventListener('abort', cancel);
      const data = snapshot(); onProgress(data);
      const success = !error && bytesReceived > 0;
      return { success, reason, ...data, ...(success ? {} : { error: error?.message || '尚未收到样本数据' }) };
    }
  };
}

async function measureNetwork(options) {
  const meter = measurement(options, 1);
  let stream;
  try {
    const response = await axios.get(options.url, { proxy: false, signal: meter.signal, responseType: 'stream',
      headers: { 'Accept-Encoding': 'identity' }, decompress: false, maxRedirects: 5, validateStatus: () => true });
    stream = response.data;
    if (response.status < 200 || response.status >= 300) throw new Error(`基准节点返回 HTTP ${response.status}`);
    if (/text\/html/i.test(response.headers['content-type'] || '')) throw new Error('基准节点返回了网页');
    meter.total(response.headers['content-length']); meter.connections(1);
    for await (const chunk of stream) meter.add(chunk.length);
    return meter.finish();
  } catch (error) { return meter.finish(error); }
  finally { stream?.destroy(); }
}

async function measureDownloader(options) {
  const { url, binary, engine = 'aria2', proxy = false } = options;
  const connections = defaults.connections;
  const meter = measurement(options, connections);
  let dir, sample, engineCancel;
  const stopEngine = () => engineCancel?.();
  meter.signal.addEventListener('abort', stopEngine, { once: true });
  try {
    let budget = defaults.sampleBytes;
    sample = await openSample({ url, proxy, limit: budget, signal: meter.signal,
      onSize: meter.total, onConnections: meter.connections, onFailure: error => meter.stop('failed', error),
      onBytes: bytes => {
        const accepted = Math.min(bytes, budget);
        budget -= accepted; meter.add(accepted);
        if (budget === 0) meter.stop('limit');
      } });
    meter.signal.throwIfAborted();
    options.beforeEngineStart?.();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'biodl-speedtest-'));
    const filename = path.join(dir, 'sample.bin');
    if (engine === 'native') {
      const task = startNativeDownload({ url: sample.url, filename, connections, proxy: false });
      engineCancel = () => task.cancel();
      await task.promise;
    } else {
      const env = engine === 'aria2' ? ariaEnvironment(binary) : { ...process.env };
      for (const key of Object.keys(env)) if (/^(http|https|ftp|all|no)_proxy$/i.test(key)) delete env[key];
      if (engine === 'aria2' && process.platform === 'linux') env.LD_LIBRARY_PATH = path.join(path.dirname(binary), 'lib');
      const onProcess = child => { engineCancel = () => child.kill('SIGKILL'); };
      if (engine === 'aria2') {
        await runAria({ binary, url: sample.url, filename, threads: connections, env, onProcess });
      } else if (engine === 'axel') {
        const child = spawn(binary, ['-n', String(connections), '-k', '-o', filename, sample.url], { env, windowsHide: true, stdio: 'ignore' });
        onProcess(child);
        await new Promise((resolve, reject) => {
          child.once('error', reject);
          child.once('close', code => code === 0 ? resolve() : reject(new Error(`Axel 退出码 ${code}`)));
        });
      } else throw new Error('测速引擎不可用');
    }
    engineCancel = null;
    return meter.finish();
  } catch (error) { return meter.finish(error); }
  finally {
    meter.signal.removeEventListener('abort', stopEngine);
    await sample?.close();
    if (dir) await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}
module.exports = { measureNetwork, measureDownloader };
