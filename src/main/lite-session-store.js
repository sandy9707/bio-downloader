'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// Stores only the authenticated Lite desktop session in the OS profile/userData
// directory (outside the app install directory so updates preserve login state).
// Never readable via generic settings or renderer IPC.
function createLiteSessionStore({ directory, filename = 'lite-session.json' } = {}) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) {
    throw Object.assign(new Error('会话存储目录无效'), { code: 'SESSION_STORE_INVALID' });
  }
  const filePath = path.join(directory, filename);
  function load() {
    try {
      const stat = fs.lstatSync(filePath);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16384) return null;
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (!raw || raw.version !== 1 || typeof raw.accountId !== 'string' || !raw.accountId.trim() ||
          typeof raw.token !== 'string' || !raw.token.trim()) return null;
      return {
        accountId: raw.accountId.trim(),
        token: raw.token.trim(),
        username: typeof raw.username === 'string' ? raw.username.trim() : ''
      };
    } catch (_) {
      return null;
    }
  }
  function save(record) {
    if (!record || typeof record.accountId !== 'string' || typeof record.token !== 'string') return;
    let tmp = null;
    try {
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      tmp = path.join(directory, `.lite-session-${crypto.randomUUID()}.tmp`);
      const payload = JSON.stringify({
        version: 1,
        accountId: record.accountId,
        token: record.token,
        username: typeof record.username === 'string' ? record.username : '',
        savedAt: new Date().toISOString()
      });
      fs.writeFileSync(tmp, payload, { mode: 0o600, encoding: 'utf8' });
      try { fs.chmodSync(tmp, 0o600); } catch (_) {}
      try {
        fs.renameSync(tmp, filePath);
        tmp = null;
      } catch (err) {
        if (process.platform === 'win32' && (err?.code === 'EPERM' || err?.code === 'EACCES' || err?.code === 'EEXIST')) {
          fs.writeFileSync(filePath, payload, { mode: 0o600, encoding: 'utf8' });
        } else {
          throw err;
        }
      }
      try { fs.chmodSync(filePath, 0o600); } catch (_) {}
    } catch (_) {
      // Persistence is best-effort; never fail an active sign-in on restricted disk.
    } finally {
      if (tmp) { try { fs.unlinkSync(tmp); } catch (_) {} }
    }
  }
  function clear() {
    try {
      const stat = fs.lstatSync(filePath);
      if (stat.isFile() && !stat.isSymbolicLink()) fs.unlinkSync(filePath);
    } catch (_) {}
  }
  return Object.freeze({ load, save, clear, filePath });
}

module.exports = { createLiteSessionStore };
