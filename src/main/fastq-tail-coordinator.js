'use strict';
// HOST ONLY: explicitly construct with a host-selected strict ENA resolver.resolve
// (createEnaRepairReference). No IPC, renderer dependency setters or main wiring.
// Production reconstructs sourceURL in that resolver; injected test adapters may
// select loopback. The factory dependencies and host paths are a TRUSTED boundary,
// not authenticated by a renderer's JSON/status/reference/etag/trusted flag.
const fs = require('node:fs/promises');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { verifyFile } = require('./download-integrity');
const { openTailSource } = require('./fastq-tail-open');
const { probeRepairSource } = require('./fastq-repair-probe');
const { runTailExperiment } = require('./fastq-tail-experiment');
// Probe is a HEAD adapter returning { url, size, etag }, NOT a 206 response.
// Range acceptance belongs to the real GET fetcher (end exclusive in its API,
// Content-Range end inclusive on the wire); never fabricate a 206 to validate HEAD.
function strongEtag(value) {
  return typeof value === 'string' && /^"[\x21\x23-\x7e\x80-\xff]*"$/.test(value);
}
const KEYS = ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'];
const SIDECARS = ['.aria2', '.st', '.biodl-part', '.biodl-journal', '.biodl.json'];
function fail(code, message) { throw Object.assign(Error(message), { code }); }
function integer(value, max, code) {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) fail(code, 'Invalid coordinator budget');
  return value;
}
function createFastqTailCoordinator({ resolver, probe = probeRepairSource, experiment = runTailExperiment } = {}) {
  if (typeof resolver?.resolve !== 'function' || typeof probe !== 'function' || typeof experiment !== 'function')
    throw new TypeError('Host strict resolver.resolve, probe and experiment functions required');
  // Bind once: later replacement of a dependency property cannot switch authority.
  const resolve = resolver.resolve.bind(resolver);
  async function run(options = {}) {
    const paths = {};
    for (const key of ['filename', 'candidatePath', 'statePath']) {
      const value = options[key];
      if (typeof value !== 'string' || !path.isAbsolute(value) || path.resolve(value) !== value)
        fail('TAIL_STATE_INVALID', 'Canonical absolute host paths required');
      paths[key] = value;
    }
    if (new Set(Object.values(paths)).size !== 3) fail('TAIL_STATE_ALIAS', 'Paths must be distinct');
    const sourceURL = options.sourceURL;
    const failure = options.officialFailure;
    const eligible = failure?.code === 'FILE_SIZE_MISMATCH' && failure?.verification?.status === 'failed';
    const maxTotalBytes = integer(options.maxTotalBytes ?? 1024 * 1024, 16 * 1024 * 1024, 'TAIL_DIAGNOSIS_BUDGET');
    const maxDurationMs = integer(options.maxDurationMs ?? 60000, 3600000, 'TAIL_DIAGNOSIS_INVALID');
    const maxUncompressedBytes = integer(options.maxUncompressedBytes ?? 64 * 1024 * 1024, 1024 * 1024 * 1024, 'TAIL_DIAGNOSIS_BUDGET');
    const timeoutMs = integer(options.timeoutMs ?? 60000, 60000, 'TAIL_DIAGNOSIS_INVALID');
    const checkControl = options.checkControl ?? (async () => {}), externalSignal = options.signal;
    if (typeof checkControl !== 'function') fail('TAIL_DIAGNOSIS_INVALID', 'Invalid host control');
    const deadline = performance.now() + maxDurationMs, controller = new AbortController();
    let timedOut = false, timer, anchor, phase = 'preflight';
    const onAbort = () => controller.abort();
    externalSignal?.addEventListener('abort', onAbort, { once: true });
    if (externalSignal?.aborted) controller.abort();
    const remaining = () => {
      if (externalSignal?.aborted) fail('ABORT_ERR', 'Cancelled');
      if (timedOut || performance.now() >= deadline) fail('REPAIR_TIME_BUDGET_EXCEEDED', 'Shared coordinator deadline exceeded');
      if (controller.signal.aborted) fail('ABORT_ERR', 'Cancelled');
      return Math.max(1, Math.ceil(deadline - performance.now()));
    };
    const resume = async () => {
      for (const suffix of SIDECARS) try {
        await fs.lstat(paths.filename + suffix);
        fail('TAIL_ORIGINAL_ENGINE_REQUIRED', 'Existing engine state must return to original engine');
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    };
    const parents = new Map();
    const fence = async () => {
      remaining(); await resume();
      for (const [parent, identity] of parents) {
        const stat = await fs.lstat(parent);
        if (!stat.isDirectory() || stat.isSymbolicLink() || stat.dev !== identity.dev || stat.ino !== identity.ino || await fs.realpath(parent) !== parent)
          fail('FASTQ_SOURCE_CHANGED', 'Host path parent changed or aliased');
      }
      if (anchor) {
        const stat = await fs.lstat(paths.filename);
        if (!stat.isFile() || stat.isSymbolicLink() || KEYS.some(key => stat[key] !== anchor[key]))
          fail('FASTQ_SOURCE_CHANGED', 'Original identity changed');
      }
      remaining();
    };
    const control = async () => { await fence(); await bounded(() => checkControl({ phase, signal: controller.signal })); await fence(); };
    // Race resolver/probe/control waits so noncooperative upstream work cannot
    // return an accepted late result. Such adapters cannot be forcibly killed.
    const bounded = async fn => {
      remaining();
      let abort;
      const stop = new Promise((_, reject) => {
        abort = () => { try { remaining(); } catch (error) { reject(error); } };
        controller.signal.addEventListener('abort', abort, { once: true });
      });
      try { const result = await Promise.race([Promise.resolve().then(fn), stop]); remaining(); return result; }
      finally { controller.signal.removeEventListener('abort', abort); }
    };
    timer = setTimeout(() => { timedOut = true; controller.abort(); }, maxDurationMs);
    try {
      // Earliest filesystem gate, before any resolver/control/probe/network call.
      await resume(); remaining();
      if (!eligible) fail('TAIL_OFFICIAL_FAILURE_REQUIRED', 'Official failed size evidence required');
      if (typeof sourceURL !== 'string') fail('TAIL_DIAGNOSIS_INVALID', 'Host actual sourceURL required');
      for (const file of Object.values(paths)) {
        const parent = path.dirname(file), stat = await fs.lstat(parent);
        if (!stat.isDirectory() || stat.isSymbolicLink() || await fs.realpath(parent) !== parent)
          fail('TAIL_STATE_ALIAS', 'Aliased parent rejected');
        parents.set(parent, stat);
      }
      anchor = await fs.lstat(paths.filename);
      if (!anchor.isFile() || anchor.isSymbolicLink() || await fs.realpath(paths.filename) !== paths.filename)
        fail('TAIL_STATE_ALIAS', 'Original must be an unaliased regular file');
      for (const key of ['candidatePath', 'statePath']) try {
        await fs.lstat(paths[key]); fail('EEXIST', 'Output already exists; no overwrite or alias accepted');
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
      phase = 'resolve'; await bounded(control);
      const resolved = await bounded(() => resolve({ url: sourceURL }, { signal: controller.signal, checkControl: control, timeoutMs: remaining() }));
      await bounded(control);
      const size = resolved?.reference?.expectedSize, md5 = resolved?.reference?.expectedMd5, url = resolved?.sourceURL;
      if (!Number.isSafeInteger(size) || size < 1 || typeof md5 !== 'string' || !/^[a-f0-9]{32}$/.test(md5) || typeof url !== 'string')
        fail('TAIL_DIAGNOSIS_INVALID', 'Independent official reference required');
      const reference = Object.freeze({ expectedSize: size, expectedMd5: md5, required: true, gzip: true });
      // Re-open safely even though verifyFile's early size failure uses stat.
      // Bind its independent official mismatch to this descriptor and five-tuple.
      phase = 'official-size'; await bounded(control);
      const handle = await openTailSource(paths.filename, anchor);
      let primary, officialMismatch;
      try {
        const stat = await handle.stat();
        if (KEYS.some(key => stat[key] !== anchor[key])) fail('FASTQ_SOURCE_CHANGED', 'Opened source changed');
        if (stat.size <= 0 || stat.size >= size) fail('TAIL_NOT_SHORT', 'Only nonempty strictly short originals are eligible');
        try { await verifyFile(paths.filename, reference, { safeOpen: true, checkControl: control }); }
        catch (error) {
          if (error.code !== 'FILE_SIZE_MISMATCH' || error.verification?.actualSize !== stat.size || error.verification?.expectedSize !== size) throw error;
          officialMismatch = Object.freeze({ ...error.verification });
        }
        if (!officialMismatch) fail('TAIL_OFFICIAL_FAILURE_REQUIRED', 'Independent official size verification did not fail');
        if (KEYS.some(key => stat[key] !== anchor[key] || stat[key] !== undefined && !Number.isFinite(stat[key]))) fail('FASTQ_SOURCE_CHANGED', 'Invalid original identity');
        await bounded(control);
        const after = await handle.stat();
        if (KEYS.some(key => after[key] !== anchor[key])) fail('FASTQ_SOURCE_CHANGED', 'Opened source changed');
      } catch (error) { primary = error; throw error; }
      finally { try { await handle.close(); } catch (error) { if (primary) primary.cleanupErrors = [...(primary.cleanupErrors || []), error]; else throw error; } }
      if (size > maxTotalBytes) fail('TAIL_DIAGNOSIS_BUDGET', 'Full prefix plus tail exceeds budget before HEAD');
      phase = 'probe'; await bounded(control);
      const fixed = await bounded(() => probe(url, size, { signal: controller.signal, timeoutMs: Math.min(timeoutMs, remaining()), checkControl: control }));
      await bounded(control);
      if (fixed?.url !== url || fixed?.size !== size || !strongEtag(fixed?.etag))
        fail('REPAIR_SOURCE_UNSAFE', 'Probe source/reference changed or strong ETag missing');
      const etag = fixed.etag;
      phase = 'experiment'; await bounded(control);
      // Await experiment cleanup rather than racing it: cooperative signal/control
      // enforce the same deadline; cleanup can exceed it, never yield late success.
      const result = await experiment({ ...paths, sourceUrl: url, reference, etag, maxTotalBytes,
        maxUncompressedBytes, timeoutMs: Math.min(timeoutMs, remaining()), maxDurationMs: remaining(),
        signal: controller.signal, checkControl: control });
      phase = 'complete'; await bounded(control);
      if (result?.status !== 'candidate-evidence-recorded' || result.published !== false || result.authorization !== false)
        fail('TAIL_COORDINATOR_INVALID_RESULT', 'Experiment did not return unpublished evidence');
      return { status: 'candidate-evidence-recorded', published: false, authorization: false,
        officialMismatch, reference, sourceURL: url, etag, experiment: result,
        scope: 'once-per-explicit-operation-not-cross-task-generation' };
    } catch (error) {
      error.tailCoordinator = { status: 'failed-retained', phase, published: false, authorization: false };
      throw error;
    } finally {
      clearTimeout(timer); externalSignal?.removeEventListener('abort', onAbort);
    }
  }
  return Object.freeze({ run });
}
module.exports = { createFastqTailCoordinator };
