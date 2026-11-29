const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');

const fields = ['completed', 'failed', 'active', 'extraction'];
function parseHistory(text) {
  const data = JSON.parse(text);
  if (!data || !fields.some(field => Array.isArray(data[field]))) throw new Error('Missing transfer history fields');
  return { ...normalize(data), legacy: data.version !== 2 };
}
function normalize(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid transfer history');
  if (data.revision !== undefined && (typeof data.revision !== 'string' || !/^[a-f0-9-]{36}$/.test(data.revision))) throw new Error('Invalid transfer history revision');
  const result = { version: 2, ...(data.revision ? { revision: data.revision } : {}) };
  for (const field of fields) {
    if (data[field] !== undefined && !Array.isArray(data[field])) throw new Error('Invalid transfer history: ' + field);
    result[field] = (data[field] || []).filter(item => item && typeof item === 'object');
  }
  return result;
}

function createTransfersStore(filename) {
  function read() {
    let error;
    for (const candidate of [filename, filename + '.bak']) {
      if (!fs.existsSync(candidate)) continue;
      try {
        return { ...parseHistory(fs.readFileSync(candidate, 'utf8')), exists: true };
      } catch (e) { error = e; }
    }
    if (error) throw error; // Do not turn unreadable history into an empty list and overwrite it.
    return { ...normalize({}), exists: false };
  }

  function save(data, options = {}) {
    return commit(data, options, false);
  }
  // Fixed, synchronous policy for untrusted client snapshots. No caller-supplied
  // callbacks/options can opt internal writers into (or clients out of) it.
  function saveClient(data, options = {}) {
    return commit(data, options, true);
  }
  function commit(data, options, clientWrite) {
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    let release;
    try { release = require('proper-lockfile').lockSync(filename, { realpath: false, retries: 0, stale: 30000 }); }
    catch (error) {
      if (error.code === 'ELOCKED') throw Object.assign(new Error('传输记录正在由另一进程保存，请重新读取后重试'), { code: 'TRANSFER_HISTORY_CONFLICT' });
      throw error;
    }
    try { return saveLocked(data, options, clientWrite); } finally { release(); }
  }
  function saveLocked(data, { expectedRevision } = {}, clientWrite = false) {
    const current = read();
    // Recheck fresh disk evidence under the existing proper-lockfile lease,
    // before CAS or any tmp/backup/rename. Internal save/sendStatus stays trusted.
    if (clientWrite) data = require('./transfer-evidence-policy').projectClientTransferHistory(data, current);
    if (expectedRevision !== undefined && expectedRevision !== (current.revision || null)) {
      throw Object.assign(new Error('传输记录已更新，请重新读取后再保存'), { code: 'TRANSFER_HISTORY_CONFLICT' });
    }
    const next = { ...current };
    for (const field of fields) {
      if (Object.prototype.hasOwnProperty.call(data, field)) next[field] = data[field];
    }
    const updated = { ...normalize(next), revision: randomUUID() };
    const { actualProvider } = require('../../shared/download-sources');
    for (const field of ['active', 'completed', 'failed']) {
      updated[field] = updated[field].map(row => {
        const actualSource = actualProvider(row);
        return actualSource !== 'unknown' || 'actualSource' in row ? { ...row, actualSource } : row;
      });
    }
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    const tmp = filename + '.tmp';
    const fd = fs.openSync(tmp, 'w', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(updated, null, 2), 'utf8');
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    // Preserve the last readable revision, including when recovering a broken primary file.
    if (fs.existsSync(filename)) {
      try {
        parseHistory(fs.readFileSync(filename, 'utf8'));
        fs.copyFileSync(filename, filename + '.bak');
      } catch (_) { /* The readable backup must not be replaced by corrupt data. */ }
    }
    fs.renameSync(tmp, filename);
    return { ...updated, exists: true };
  }
  return { read, save, saveClient };
}

module.exports = { createTransfersStore };
