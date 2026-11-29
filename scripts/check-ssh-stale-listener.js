'use strict';
// Deterministic, network-free regression coverage for stale SSH callbacks.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { EventEmitter } = require('events');
const source = fs.readFileSync(path.join(__dirname, '../src/main/ssh-tunnel.js'), 'utf8');

function fixture() {
  const clients = [], listeners = [], timers = new Set();
  class Client extends EventEmitter {
    constructor() { super(); clients.push(this); this.forwards = []; }
    connect() {}
    destroy() { this.destroyed = true; }
    forwardOut(...args) { this.forwards.push(args[args.length - 1]); }
  }
  class Listener extends EventEmitter {
    constructor(accept) { super(); this.accept = accept; listeners.push(this); }
    listen(port, host, callback) { this.callback = callback; this.listening = true; }
    address() { return this.listening ? { port: 12345 } : null; }
    close() { this.closed = true; this.listening = false; }
  }
  const module = { exports: {} };
  vm.runInNewContext(source, {
    module,
    require(name) {
      if (name === 'net') return { createServer: accept => new Listener(accept) };
      if (name === 'ssh2') return { Client };
      if (name === 'crypto') return require('crypto');
      throw new Error('Unexpected dependency: ' + name);
    },
    setTimeout(callback) { const token = { callback }; timers.add(token); return token; },
    clearTimeout(token) { timers.delete(token); }
  }, { filename: 'ssh-tunnel.js' });
  const tunnel = new module.exports.SshTunnel();
  const options = { host: 'fixture.invalid', username: 'fixture', password: 'not-used' };
  function begin() {
    const promise = tunnel.start(options, 'known');
    // Mark rejection handled immediately; assertions still await the original promise.
    promise.catch(() => {});
    return { promise, client: clients[clients.length - 1] };
  }
  function passProbe(client) {
    client.emit('ready');
    const probe = new EventEmitter();
    probe.destroy = () => { probe.destroyed = true; };
    client.forwards[0](null, probe);
    assert(probe.destroyed, 'probe must be destroyed after the forwarding check');
    return listeners[listeners.length - 1];
  }
  return { tunnel, begin, passProbe, listeners, timers };
}

(async () => {
  // The old listener was stopped while its listen operation was still pending.
  // Its queued error must not cancel a subsequent start operation.
  {
    const f = fixture();
    try {
      const old = f.begin();
      const staleListener = f.passProbe(old.client);
      f.tunnel.stop();
      await assert.rejects(old.promise, /连接已取消/);
      const fresh = f.begin();
      staleListener.emit('error', Object.assign(new Error('queued bind error'), { code: 'EADDRINUSE' }));
      assert.strictEqual(f.tunnel.connection, fresh.client, 'stale listener error must preserve new pending client');
      assert(!fresh.client.destroyed, 'stale listener error must not destroy new pending client');
      const liveListener = f.passProbe(fresh.client);
      liveListener.callback();
      assert((await fresh.promise).connected, 'new pending start must still resolve successfully');
    } finally { f.tunnel.stop(); }
    assert.strictEqual(f.timers.size, 0);
  }
  // An error from a retired listener must also leave a new established tunnel intact.
  {
    const f = fixture();
    try {
      const old = f.begin();
      const staleListener = f.passProbe(old.client);
      staleListener.callback();
      await old.promise;
      f.tunnel.stop();
      const fresh = f.begin();
      const liveListener = f.passProbe(fresh.client);
      liveListener.callback();
      await fresh.promise;
      staleListener.emit('error', new Error('late listener error'));
      assert.strictEqual(f.tunnel.connection, fresh.client, 'stale listener error must preserve new connected client');
      assert.strictEqual(f.tunnel.listener, liveListener);
      assert(!fresh.client.destroyed);
      assert(f.tunnel.status().connected);
      // The guard must not disable cleanup for errors from the current listener.
      liveListener.emit('error', new Error('current listener error'));
      assert(fresh.client.destroyed);
      assert(!f.tunnel.status().connected);
    } finally { f.tunnel.stop(); }
    assert.strictEqual(f.timers.size, 0);
  }
  // Even forcing a success callback after stop must not revive the stopped listener.
  {
    const f = fixture();
    try {
      const old = f.begin();
      const staleListener = f.passProbe(old.client);
      f.tunnel.stop();
      await assert.rejects(old.promise, /连接已取消/);
      staleListener.callback();
      assert(staleListener.closed);
      assert(!staleListener.listening);
      assert.strictEqual(f.tunnel.listener, null);
      assert.strictEqual(f.tunnel.connection, null);
      assert(!f.tunnel.status().connected);
    } finally { f.tunnel.stop(); }
    assert.strictEqual(f.timers.size, 0);
  }
  console.log('SSH_STALE_LISTENER_OK', JSON.stringify({ network: false, pendingProtected: true, connectedProtected: true, lateListenDoesNotRevive: true }));
})().catch(error => { console.error(error); process.exitCode = 1; });
