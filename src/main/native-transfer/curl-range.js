'use strict';
// Thin Lite NativeTransfer adapter backed by the unified BioDownloader-Engine curl-range core.
const path = require('node:path');
const { TransferError } = require('./journal');
const { EngineError, fetchRange } = require('../biodl-engine/src/curl-range');

async function curlRange(owner, start, end, meta, onChunk) {
  owner.check();
  owner.curlRetrySpentMs ||= 0;
  const controller = new AbortController();
  owner.controllers.add(controller);
  const onStop = () => controller.abort();
  if (owner.stop.signal.aborted) {
    controller.abort();
  } else {
    owner.stop.signal.addEventListener('abort', onStop, { once: true });
  }

  const retryBudget = {
    get spentMs() { return owner.curlRetrySpentMs; },
    set spentMs(v) { owner.curlRetrySpentMs = v; },
    limitMs: owner.options.retryBudgetMs
  };

  try {
    const res = await fetchRange(owner.url, start, end, {
      curlBinary: owner.options.curlBinary,
      proxy: null,
      http11: true,
      strictRange: true,
      strictTotalSize: true,
      requireStrongEtag: true,
      retryThrottle: false,
      ifMatch: meta?.etag || null,
      expectedTotalSize: meta?.size ?? null,
      timeoutMs: owner.options.timeoutMs,
      retryBaseMs: owner.options.retryBaseMs,
      retryMaxMs: owner.options.retryMaxMs,
      maxAttempts: 10,
      maxRedirects: 5,
      retryBudget,
      signal: controller.signal,
      onChunk: (delta, totalReceived) => {
        owner.networkBytes += delta;
        if (typeof onChunk === 'function') onChunk(totalReceived);
      },
      onChildEvent: (ev) => owner.event('curl-child', ev),
      onActiveChange: (d) => { owner.activeResponses += d; },
      onRetry: (info) => owner.event('retry', {
        code: info.code,
        exitCode: info.exitCode,
        receivedBytes: info.receivedBytes,
        missingStart: info.missingStart,
        attempt: info.attempt
      })
    });
    return { bytes: res.bytes, meta: res.meta };
  } catch (err) {
    if (
      owner.stop.signal.aborted ||
      controller.signal.aborted ||
      err?.name === 'AbortError' ||
      err?.code === 'PAUSED'
    ) {
      throw new TransferError('PAUSED', '已暂停');
    }
    if (err instanceof EngineError) {
      throw new TransferError(err.code, err.message, err.detail);
    }
    throw err;
  } finally {
    owner.stop.signal.removeEventListener('abort', onStop);
    owner.controllers.delete(controller);
  }
}

function validateCurlOptions(options) {
  if (!path.isAbsolute(options.curlBinary || '')) {
    throw new TransferError('CURL_BINARY', 'curl 必须由主进程传入绝对路径');
  }
  if (options.proxy !== false) {
    throw new TransferError('CURL_PROXY', 'curl Range 当前仅支持显式直连');
  }
}

module.exports = { curlRange, validateCurlOptions };
