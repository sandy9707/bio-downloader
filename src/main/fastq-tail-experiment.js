'use strict';
// Explicit opt-in experiment only. No main integration, adoption or publication.
// Each stage owns/releases its own repair lock: there IS an unlocked gap. Identity
// binding rejects observed replacements; it does not turn pathname fences into
// an atomic session or prove an officially authenticated source prefix.
const path = require('node:path');
const { createTailCandidate } = require('./fastq-tail-candidate');
const { store } = require('./fastq-tail-candidate-state');
function fail(code, message) { throw Object.assign(Error(message), { code }); }
async function runTailExperiment(options = {}) {
  const { signal, checkControl = async () => {}, maxDurationMs = 60000,
    maxTotalBytes = 1024 * 1024, maxUncompressedBytes = 64 * 1024 * 1024 } = options;
  if (!Number.isSafeInteger(maxDurationMs) || maxDurationMs < 1 || maxDurationMs > 3600000)
    fail('TAIL_DIAGNOSIS_INVALID', '组合实验整体时限无效');
  if (!Number.isSafeInteger(maxUncompressedBytes) || maxUncompressedBytes < 1 || maxUncompressedBytes > 1024 * 1024 * 1024)
    fail('TAIL_DIAGNOSIS_BUDGET', '组合实验总解码预算无效');
  const paths = {};
  for (const key of ['filename', 'candidatePath', 'statePath']) {
    if (typeof options[key] !== 'string' || !path.isAbsolute(options[key])) fail('TAIL_STATE_INVALID', '所有路径必须为绝对路径');
    paths[key] = path.resolve(options[key]);
  }
  if (new Set(Object.values(paths)).size !== 3) fail('TAIL_STATE_ALIAS', '原文件、候选与旁证路径不能相同');
  // Snapshot once: a mutable caller object cannot change the official reference
  // between stages. Trusted metadata resolution remains the caller's obligation.
  const expectedSize = options.reference?.expectedSize, expectedMd5 = options.reference?.expectedMd5;
  if (!Number.isSafeInteger(expectedSize) || expectedSize < 1 || typeof expectedMd5 !== 'string' || !/^[a-f0-9]{32}$/i.test(expectedMd5.trim()))
    fail('TAIL_DIAGNOSIS_INVALID', '组合实验需要明确的参考大小和MD5字符串');
  const reference = Object.freeze({ expectedSize, expectedMd5: expectedMd5.trim().toLowerCase() });
  const deadline = performance.now() + maxDurationMs;
  const remaining = () => {
    if (signal?.aborted) fail('ABORT_ERR', 'Cancelled');
    const left = deadline - performance.now();
    if (left <= 0) fail('REPAIR_TIME_BUDGET_EXCEEDED', '组合实验达到同一整体时限');
    return Math.ceil(left);
  };
  const control = phase => async () => { remaining(); await checkControl({ phase }); remaining(); };
  const transaction = { atomic: false, separateRepairLocks: true, unlockedGap: true,
    identityBinding: 'candidate-verification-five-tuple', published: false, authorization: false };
  let candidate, phase = 'candidate';
  try {
    await control(phase)();
    candidate = await createTailCandidate({ ...options, ...paths, reference, signal, maxTotalBytes,
      maxUncompressedBytes, maxDurationMs: remaining(), checkControl: control(phase) });
    phase = 'between-phases';
    await control(phase)();
    const decoded = candidate.verification.uncompressedBytes;
    const decodedLeft = maxUncompressedBytes - decoded;
    if (!Number.isSafeInteger(decoded) || decoded < 1 || decodedLeft < 1)
      fail('TAIL_DIAGNOSIS_BUDGET', '候选已消耗解码预算，旁证复验没有余量');
    phase = 'state';
    const state = await store.capture({ ...paths, reference, signal, maxTotalBytes,
      maxDurationMs: remaining(), maxUncompressedBytes: decodedLeft, checkControl: control(phase),
      expectedIdentities: { original: candidate.originalIdentity, candidate: candidate.candidateIdentity } });
    remaining();
    return { status: 'candidate-evidence-recorded', published: false, authorization: false,
      candidate, state, transaction, budget: { fetchedBytes: candidate.fetchedBytes,
        decodedBytes: decoded + state.evidence.verification.uncompressedBytes,
        maxTotalBytes, maxUncompressedBytes, maxDurationMs } };
  } catch (error) {
    // Preserve the original code, verification, state and cleanup errors. Retained
    // paths are not a success receipt and must never imply adoption authorization.
    error.tailExperiment = { status: 'failed-retained', phase, ...paths, transaction,
      candidateStatus: candidate ? 'verified-before-gap' : error.tailCandidate?.status || 'not-returned',
      stateStatus: 'not-confirmed', published: false, authorization: false };
    if (candidate) error.tailExperiment.candidateIdentities = {
      original: candidate.originalIdentity, candidate: candidate.candidateIdentity };
    throw error;
  }
}
module.exports = { runTailExperiment };
