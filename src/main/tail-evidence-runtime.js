'use strict';
// Main-host experiment only. No IPC/settings/renderer installation surface.
const fs = require('node:fs/promises'), path = require('node:path'), crypto = require('node:crypto');
const { performance } = require('node:perf_hooks');
function invalid() { throw new TypeError('Explicit trusted coordinator factory/resolver and plain budget configuration required'); }
function plain(value) {
 if (!value || Object.getPrototypeOf(value) !== Object.prototype) invalid();
 for (const descriptor of Object.values(Object.getOwnPropertyDescriptors(value))) if (!Object.hasOwn(descriptor, 'value')) invalid();
 return value;
}
function createTailEvidenceRuntime(options) {
 plain(options);
 const factory = options.createFastqTailCoordinator, resolver = options.resolver;
 if (typeof factory !== 'function' || typeof resolver?.resolve !== 'function') invalid();
 const config = plain(options.config ?? {}), allowed = ['maxTotalBytes', 'maxDurationMs', 'maxUncompressedBytes', 'timeoutMs'];
 if (Object.keys(options).some(key => !['createFastqTailCoordinator', 'resolver', 'config', 'transactionIndexDirectory', 'allowLoopbackSource'].includes(key)) || Object.keys(config).some(key => ![...allowed, 'adopt'].includes(key))) invalid();
 const limits = { maxTotalBytes: [1048576, 16777216], maxDurationMs: [60000, 3600000], maxUncompressedBytes: [67108864, 1073741824], timeoutMs: [60000, 60000] };
 const budgets = Object.freeze(Object.fromEntries(allowed.map(key => {
  const value = config[key] ?? limits[key][0]; if (!Number.isSafeInteger(value) || value < 1 || value > limits[key][1]) invalid(); return [key, value];
 })));
 const boundResolver = Object.freeze({ resolve: resolver.resolve.bind(resolver) });
 if (config.adopt !== undefined && typeof config.adopt !== 'boolean') invalid();
 // Adoption requires an independent host-owned durable index.
  const index = config.adopt === true ? require('./tail-transaction-index').createTailTransactionIndex({ directory: options.transactionIndexDirectory, allowLoopbackSource: options.allowLoopbackSource ?? false }) : null;
  const adopter = index ? require('./fastq-tail-adoption').createFastqTailAdopter({ resolver: boundResolver, onCheckpoint: index.onCheckpoint }) : null;
 const coordinator = factory(Object.freeze({ resolver: boundResolver }));
 if (typeof coordinator?.run !== 'function') invalid();
 const run = coordinator.run.bind(coordinator), controllers = new Set(); let disposed = false;
 return Object.freeze({ dispose() { if (disposed) return; disposed = true; for (const controller of controllers) controller.abort(); },
  async attempt({ filename, targetDir, sourceURL, officialFailure, checkControl, signal, commitAdoption, hostTask }) {
   const deadline = performance.now() + budgets.maxDurationMs;
    const remaining = () => { const value = Math.floor(deadline - performance.now()); if (value < 1) throw Object.assign(Error('Shared runtime deadline exceeded'), { code: 'REPAIR_TIME_BUDGET_EXCEEDED' }); return value; };
    const controller = new AbortController(); controllers.add(controller);
    const timer = setTimeout(() => controller.abort(), budgets.maxDurationMs);
    let publication = false;
   const abort = () => controller.abort(); signal?.addEventListener('abort', abort, { once: true }); if (signal?.aborted) abort();
   const control = async () => { remaining(); if (disposed || controller.signal.aborted) throw Object.assign(Error('Cancelled'), { code: 'ABORT_ERR' }); await checkControl(); remaining(); if (disposed || controller.signal.aborted) throw Object.assign(Error('Cancelled'), { code: 'ABORT_ERR' }); };
   try {
    await control();
    // Canonical actual target parent, never a renderer-selected candidate/state.
    const parent = await fs.realpath(path.dirname(filename));
    const original = await fs.lstat(filename);
    if (!original.isFile() || original.isSymbolicLink()) throw Object.assign(Error('Aliased target'), { code: 'TAIL_STATE_ALIAS' });
    filename = path.join(parent, path.basename(filename));
    const directory = await fs.mkdtemp(path.join(parent, '.biodl-tail-evidence-')); await fs.chmod(directory, 0o700); await control();
    // Retain candidate/state even on failure. Never remove/append/publish original.
    const result = await run({ ...budgets, maxDurationMs: remaining(), filename, sourceURL, officialFailure,
     candidatePath: path.join(directory, 'candidate.fastq.gz'), statePath: path.join(directory, 'evidence.json'), signal: controller.signal, checkControl: control });
    await control();
    const verification = result?.experiment?.state?.evidence?.verification, budget = result?.experiment?.budget;
    if (result?.status !== 'candidate-evidence-recorded' || result.published !== false || result.authorization !== false || verification?.status !== 'verified' ||
      !/^[a-f0-9]{32}$/.test(verification.actualMd5) || verification.gzip !== 'passed' || !budget ||
      ['actualSize', 'records', 'uncompressedBytes'].some(key => !Number.isSafeInteger(verification[key]) || verification[key] < 1) ||
      ['fetchedBytes', 'decodedBytes'].some(key => !Number.isSafeInteger(budget[key]) || budget[key] < 0) || budget.fetchedBytes > budgets.maxTotalBytes || budget.decodedBytes > budgets.maxUncompressedBytes)
      throw Object.assign(Error('Invalid coordinator result'), { code: 'TAIL_COORDINATOR_INVALID_RESULT' });
    const evidence = Object.freeze({ status: 'candidate-evidence-recorded', published: false, authorization: false, evidenceId: crypto.randomBytes(16).toString('hex'),
     verification: Object.freeze({ status: 'verified', actualSize: verification.actualSize, actualMd5: verification.actualMd5, gzip: 'passed', records: verification.records, uncompressedBytes: verification.uncompressedBytes }),
     budget: Object.freeze({ fetchedBytes: budget.fetchedBytes, decodedBytes: budget.decodedBytes, ...budgets }),
     nonAtomic: true, separateRepairLocks: true, unlockedGap: true });
     if (!adopter) return evidence;
     // Reserve both adopter full gzip decodes from the same operation budget,
     // not a fresh allowance per verification. Candidate identity is captured
     // before adoption and both complete verifications are identity-fenced.
     const adoptionDecodedBytes = budget.decodedBytes + 2 * verification.uncompressedBytes;
     if (!Number.isSafeInteger(adoptionDecodedBytes) || adoptionDecodedBytes > budgets.maxUncompressedBytes)
      throw Object.assign(Error('Whole-operation decode budget exceeded'), { code: 'TAIL_DIAGNOSIS_BUDGET' });
     if (typeof commitAdoption !== 'function' || typeof targetDir !== 'string') invalid();
     // All authority remains in this closure. A candidate status alone never
     // grants completion; capture and adopt freshly resolve and re-open identities.
     const destination = await fs.realpath(targetDir), unique = crypto.randomBytes(16).toString('hex');
     const targetPath = path.join(destination, `repaired-${unique}.fastq.gz`);
     const token = await adopter.capture({ filename, candidatePath: path.join(directory, 'candidate.fastq.gz'),
      backupPath: path.join(directory, 'original.backup'), intentPath: path.join(directory, 'adoption.json'), targetPath, source: { url: sourceURL }, hostTask }, 
      { signal: controller.signal, checkControl: control, maxDurationMs: remaining() });
     await control();
     const published = await adopter.adopt(token, { signal: controller.signal, checkControl: control, maxDurationMs: remaining() });
     publication = true;
     await control();
     if (published.status !== 'published-history-pending' || published.published !== true || published.paths.targetPath !== targetPath || published.verification?.status !== 'verified')
      throw Object.assign(Error('Unverified publication'), { code: 'TAIL_COORDINATOR_INVALID_RESULT' });
     const adoptedEvidence = require('./tail-adoption-history').boundEvidence(hostTask, published, { ...evidence, status: 'adopted', published: true,
      budget: Object.freeze({ ...evidence.budget, decodedBytes: adoptionDecodedBytes }) });
     // Synchronous host CAS is the final operation, after all async fences.
     // No receipt recovery/automatic retry is implied by this result.
     remaining();
     try { commitAdoption({ published, evidence: adoptedEvidence, originalFailure: officialFailure.verification }); }
     catch (error) { error.tailHistoryPending = true; throw error; }
     return Object.freeze({ status: 'adopted', savePath: targetPath, verification: published.verification, evidence: adoptedEvidence });
   } catch (error) { if (publication || error.adoption?.status === 'unknown-retained') error.tailHistoryPending = true; throw error; }
    finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); controllers.delete(controller); }
  }
 });
}
const SAFE_CODES = new Set(['TAIL_DIAGNOSIS_BUDGET', 'TAIL_NOT_SHORT', 'TAIL_ORIGINAL_ENGINE_REQUIRED', 'TAIL_STATE_ALIAS', 'FASTQ_SOURCE_CHANGED', 'REPAIR_SOURCE_UNSAFE', 'ABORT_ERR', 'REPAIR_TIME_BUDGET_EXCEEDED', 'TAIL_COORDINATOR_INVALID_RESULT']);
function failureProjection(error) { return Object.freeze({ status: error?.tailHistoryPending ? 'published-history-pending' : 'failed-retained', published: error?.tailHistoryPending === true, authorization: false, code: error?.tailHistoryPending ? 'TAIL_HISTORY_COMMIT_FAILED' : SAFE_CODES.has(error?.code) ? error.code : 'TAIL_EVIDENCE_FAILED' }); }
module.exports = { createTailEvidenceRuntime, failureProjection };
