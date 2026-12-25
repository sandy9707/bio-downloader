'use strict';

// Per-volume single-stream sequential staging delivery queue + in-flight staging space ledger.
// Allows concurrent downloads into the fast internal staging disk while guaranteeing strictly
// 1 sequential writer at a time per target external volume (preventing USB SMR HDD write cliffs)
// and preventing concurrent staging downloads from exhausting staging disk free space.

const fs = require('node:fs');

function createVolumeDeliveryQueue() {
  const volumes = new Map(); // volumeKey -> { active: 0, waiters: [] }

  function getState(volumeKey) {
    const key = String(volumeKey || 'default').toLowerCase();
    let st = volumes.get(key);
    if (!st) {
      st = { active: 0, waiters: [] };
      volumes.set(key, st);
    }
    return { key, st };
  }

  function releaseSlot(key, st) {
    // Hand off the active slot directly to the first live FIFO waiter so no newcomer
    // can barge ahead and a cancelled waiter can never strand subsequent waiters.
    while (st.waiters.length > 0) {
      const next = st.waiters.shift();
      if (next.isCancelled()) {
        next.cancelNow();
        continue;
      }
      if (next.grant()) {
        return; // st.active remains 1 (transferred to next)
      }
    }
    st.active = Math.max(0, st.active - 1);
    if (st.active === 0 && st.waiters.length === 0) {
      volumes.delete(key);
    }
  }

  async function acquire(volumeKey, isCancelled = () => false, onWait = null) {
    const { key, st } = getState(volumeKey);
    if (isCancelled()) throw new Error('Cancelled');
    if (st.active > 0) {
      if (typeof onWait === 'function') onWait({ volumeKey: key, waiting: st.waiters.length + 1 });
      await new Promise((resolve, reject) => {
        if (isCancelled()) return reject(new Error('Cancelled'));
        let settled = false;
        const entry = {
          isCancelled,
          grant: () => {
            if (settled) return false;
            settled = true;
            clearInterval(cancelCheck);
            resolve();
            return true;
          },
          cancelNow: () => {
            if (settled) return;
            settled = true;
            clearInterval(cancelCheck);
            reject(new Error('Cancelled'));
          },
        };
        const cancelCheck = setInterval(() => {
          if (settled) return;
          if (isCancelled()) {
            settled = true;
            clearInterval(cancelCheck);
            const idx = st.waiters.indexOf(entry);
            if (idx >= 0) st.waiters.splice(idx, 1);
            if (st.active === 0 && st.waiters.length === 0) volumes.delete(key);
            reject(new Error('Cancelled'));
          }
        }, 150);
        if (cancelCheck.unref) cancelCheck.unref();
        st.waiters.push(entry);
      });
      // Slot ownership (st.active === 1) was handed off directly to us by releaseSlot().
      // If cancellation occurred between grant() and microtask resume, pass ownership on.
      if (isCancelled()) {
        releaseSlot(key, st);
        throw new Error('Cancelled');
      }
    } else {
      st.active += 1;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      releaseSlot(key, st);
    };
  }

  function status(volumeKey = null) {
    if (volumeKey !== null) {
      const key = String(volumeKey || 'default').toLowerCase();
      const st = volumes.get(key);
      return { active: st ? st.active : 0, waiting: st ? st.waiters.length : 0 };
    }
    let active = 0, waiting = 0;
    for (const st of volumes.values()) {
      active += st.active;
      waiting += st.waiters.length;
    }
    return { active, waiting, volumes: volumes.size };
  }

  return { acquire, status };
}

function createStagingSpaceLedger({ marginBytes = 64 * 1024 * 1024 } = {}) {
  const reservations = new Map(); // id -> bytes
  let gate = Promise.resolve();

  function totalReserved(excludeId = null) {
    let sum = 0;
    for (const [id, bytes] of reservations.entries()) {
      if (excludeId !== null && id === excludeId) continue;
      sum += bytes;
    }
    return sum;
  }

  async function tryReserve(id, stagingDir, savePath, expectedSize, availableFn) {
    const prev = gate;
    let unlock;
    gate = new Promise((resolve) => { unlock = resolve; });
    await prev;
    try {
      const existing = (() => {
        try { return fs.statSync(savePath).size || 0; } catch (_) { return 0; }
      })();
      const needed = Math.max(0, Number(expectedSize || 0) - existing);
      const avail = await availableFn(stagingDir);
      const otherReserved = totalReserved(id);
      const effective = Math.max(0, avail - otherReserved);
      if (effective < needed + marginBytes) {
        return { ok: false, needed, available: avail, effective, otherReserved };
      }
      reservations.set(id, needed);
      let released = false;
      return {
        ok: true,
        needed,
        release: () => {
          if (released) return;
          released = true;
          reservations.delete(id);
        },
      };
    } finally {
      unlock();
    }
  }

  function release(id) {
    reservations.delete(id);
  }

  return { tryReserve, release, totalReserved };
}

module.exports = {
  createVolumeDeliveryQueue,
  createStagingSpaceLedger,
};
