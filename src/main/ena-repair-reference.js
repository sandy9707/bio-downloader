'use strict';

const { performance } = require('node:perf_hooks');
const { enaIdentity } = require('./download-integrity');

const MAX_ROWS = 1024;
const MAX_TIMEOUT_MS = 10000;
const MESSAGES = Object.freeze({
  ENA_REPAIR_INPUT: 'Invalid ENA repair source',
  ENA_REPAIR_UNAVAILABLE: 'Official ENA repair reference unavailable',
  ENA_REPAIR_CANCELLED: 'ENA repair reference cancelled',
  ENA_REPAIR_TIMEOUT: 'ENA repair reference timed out'
});
function failure(code) {
  const error = new Error(MESSAGES[code]);
  error.code = code;
  return error;
}
function ownValue(object, key) {
  if (!object || typeof object !== 'object') return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
}

// Narrow enaIdentity's transport grammar BEFORE URL parsing: the URL parser can
// otherwise erase default ports, dot segments, empty queries, and credentials.
// Apply exactly this rule to both the request URL and the official list row.
function strictIdentity(value) {
  if (typeof value !== 'string' || value.length > 2048) return null;
  const match = /^(?:ftp|http|https):\/\/(ftp\.sra\.ebi\.ac\.uk)(\/vol1\/fastq\/[A-Za-z0-9_./-]+)$/.exec(value);
  if (!match || match[2].includes('//') || match[2].split('/').some(part => part === '.' || part === '..')) return null;
  const identity = enaIdentity(value);
  if (!identity || identity.key !== match[1] + match[2]) return null;
  return Object.freeze({ run: identity.run, key: identity.key });
}

// HOST-ONLY dependency injection. Pass the host's trusted official ENA resolver
// list method here; do not expose this factory/dependency as a renderer setter.
// There is deliberately no network client/default list, and resolve consumes
// only input.url (never input references, accessions, paths, or credentials).
// This authenticates neither arbitrary JSON nor a caller-supplied "trusted" bit:
// authority comes solely from the host choosing the injected official adapter.
function createEnaRepairReference({ list, timeoutMs = MAX_TIMEOUT_MS } = {}) {
  if (typeof list !== 'function' || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new TypeError('A host ENA list function and timeout in 1..10000 ms are required');
  }
  async function resolve(input, { signal } = {}) {
    let identity;
    try { identity = strictIdentity(ownValue(input, 'url')); } catch (_) { /* fail closed */ }
    if (!identity) throw failure('ENA_REPAIR_INPUT');

    const controller = new AbortController();
    const deadline = performance.now() + timeoutMs;
    let timer, onAbort, interrupted;
    function fence() {
      if (interrupted) throw failure(interrupted);
      if (signal && signal.aborted) throw failure('ENA_REPAIR_CANCELLED');
      if (performance.now() >= deadline) throw failure('ENA_REPAIR_TIMEOUT');
    }
    try {
      fence();
      const stop = new Promise((_, reject) => {
        const interrupt = code => {
          if (interrupted) return;
          interrupted = code;
          // Cooperative adapters can cancel their work. Existing list may ignore
          // this signal (including cached/inflight promises); race + deadline
          // still fence the result, but cannot terminate that underlying work.
          controller.abort();
          reject(failure(code));
        };
        onAbort = () => interrupt('ENA_REPAIR_CANCELLED');
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
        timer = setTimeout(() => interrupt('ENA_REPAIR_TIMEOUT'), timeoutMs);
      });
      const query = Promise.resolve().then(() => {
        fence();
        return list(identity.run, { refresh: true, signal: controller.signal });
      });
      const rows = await Promise.race([query, stop]);
      fence();
      if (!Array.isArray(rows) || rows.length > MAX_ROWS) throw failure('ENA_REPAIR_UNAVAILABLE');
      let selected, matches = 0;
      for (let index = 0; index < rows.length; index++) {
        fence();
        const row = ownValue(rows, String(index));
        const rowIdentity = strictIdentity(ownValue(row, 'url'));
        if (!rowIdentity || rowIdentity.key !== identity.key) continue;
        // Even identical duplicates are ambiguous. Never select the first row.
        if (++matches !== 1) throw failure('ENA_REPAIR_UNAVAILABLE');
        const size = ownValue(row, 'size');
        const md5 = ownValue(row, 'md5');
        if (typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0 ||
            typeof md5 !== 'string' || !/^[a-f0-9]{32}$/.test(md5)) throw failure('ENA_REPAIR_UNAVAILABLE');
        // Snapshot primitives: do not retain references into resolver caches.
        selected = Object.freeze({ expectedSize: size, expectedMd5: md5, required: true, gzip: true });
      }
      if (matches !== 1) throw failure('ENA_REPAIR_UNAVAILABLE');
      const result = Object.freeze({
        reference: selected,
        sourceURL: `https://${identity.key}`,
        sourceIdentity: identity,
        provenance: Object.freeze({
          kind: 'injected-official-resolver',
          authority: 'host-selected-list-adapter',
          refreshRequested: true,
          // refresh is resolver policy, NOT proof of a new network request.
          freshness: 'adapter-defined-cache-or-inflight-may-be-reused'
        })
      });
      fence(); // Includes synchronous validation time, not only await time.
      return result;
    } catch (_) {
      // Never expose upstream errors/causes, URLs, rows, or request secrets.
      if (interrupted) throw failure(interrupted);
      if (signal && signal.aborted) throw failure('ENA_REPAIR_CANCELLED');
      if (performance.now() >= deadline) throw failure('ENA_REPAIR_TIMEOUT');
      throw failure('ENA_REPAIR_UNAVAILABLE');
    } finally {
      clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    }
  }
  return Object.freeze({ resolve });
}

module.exports = { createEnaRepairReference };
