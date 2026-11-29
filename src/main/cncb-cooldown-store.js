'use strict';
const fs = require('fs'), path = require('path'), { randomUUID } = require('crypto');
// Single-writer restart durability, not a cross-process coordination lock.
function createCooldownStore({ directory, now = Date.now, io = fs }) {
  const filename = path.join(directory, 'cncb-cooldowns.json');
  const valid = value => Number.isSafeInteger(value) && value >= 0 && value <= 8640000000000000;
  const keyFor = scope => {
    if (!['discovery', 'transfer'].includes(scope)) throw new Error('CNCB 冷却范围无效');
    return scope + 'Until';
  };
  const failure = error => Object.assign(new Error('CNCB 本地冷却状态不可用：' + error.message), { code: 'CNCB_COOLDOWN_STORE', cause: error, ...(error.cleanupErrors ? { cleanupErrors: error.cleanupErrors } : {}) });
  function load() {
    let fd, primaryError;
    try {
      let stat;
      try { stat = io.lstatSync(filename); } catch (error) {
        if (error.code === 'ENOENT') return { version: 1, discoveryUntil: 0, transferUntil: 0 };
        throw error;
      }
      if (!stat.isFile() || stat.size > 4096) throw Error('文件类型或大小无效');
      fd = io.openSync(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      const opened = io.fstatSync(fd);
      if (!opened.isFile() || opened.size > 4096 || opened.dev !== stat.dev || opened.ino !== stat.ino) throw Error('读取期间文件已变化');
      const bytes = Buffer.alloc(4097);
      let length = 0, count;
      while (length < bytes.length && (count = io.readSync(fd, bytes, length, bytes.length - length, null))) length += count;
      if (length > 4096) throw Error('文件过大');
      const data = JSON.parse(bytes.subarray(0, length).toString('utf8'));
      if (!data || Array.isArray(data) || data.version !== 1 || Object.keys(data).sort().join(',') !== 'discoveryUntil,transferUntil,version' || !valid(data.discoveryUntil) || !valid(data.transferUntil)) throw Error('格式或版本无效');
      return data;
    } catch (error) { primaryError = error; throw error; }
    finally {
      if (fd !== undefined) {
        try { io.closeSync(fd); } catch (error) {
          if (primaryError) primaryError.cleanupErrors = [...(primaryError.cleanupErrors || []), error];
          else throw error;
        }
      }
    }
  }
  return {
    read(scope) {
      const key = keyFor(scope);
      try { const until = load()[key]; return until > now() ? until : 0; } catch (error) { throw failure(error); }
    },
    extend(scope, deadline) {
      const key = keyFor(scope);
      if (!valid(deadline)) throw new Error('CNCB 冷却截止值无效');
      let temporary, fd, ownsTemporary = false, primaryError;
      const closeOwned = () => { const owned = fd; fd = undefined; if (owned !== undefined) io.closeSync(owned); };
      try {
        const state = load(); state[key] = Math.max(state[key], deadline);
        io.mkdirSync(directory, { recursive: true });
        temporary = path.join(directory, '.cncb-cooldowns-' + randomUUID() + '.tmp');
        fd = io.openSync(temporary, 'wx', 0o600); ownsTemporary = true;
        io.writeFileSync(fd, JSON.stringify(state)); io.fsyncSync(fd); closeOwned();
        io.renameSync(temporary, filename); temporary = undefined;
        if (process.platform !== 'win32') {
          fd = io.openSync(directory, 'r'); io.fsyncSync(fd); closeOwned();
        }
        return state[key];
      } catch (error) { primaryError = failure(error); throw primaryError; }
      finally {
        const cleanupErrors = [];
        if (fd !== undefined) { try { closeOwned(); } catch (error) { cleanupErrors.push(error); } }
        // Only this invocation's exclusive random temporary file may be removed.
        if (temporary && ownsTemporary) {
          try {
            const resolved = path.resolve(temporary);
            if (path.dirname(resolved) !== path.resolve(directory) || !path.basename(resolved).startsWith('.cncb-cooldowns-')) throw Error('冷却临时文件路径无效');
            io.unlinkSync(resolved);
          } catch (error) { cleanupErrors.push(error); }
        }
        if (cleanupErrors.length) {
          if (primaryError) primaryError.cleanupErrors = cleanupErrors;
          else throw Object.assign(failure(cleanupErrors[0]), { cleanupErrors });
        }
      }
    }
  };
}
module.exports = { createCooldownStore };
