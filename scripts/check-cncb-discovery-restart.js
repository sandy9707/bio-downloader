'use strict';
const assert = require('assert/strict'), fs = require('fs'), os = require('os'), path = require('path');
const { spawnSync } = require('child_process');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'biodl-discovery-restart-'));
const sourceModule = require.resolve('../src/main/cncb-source');
const storeModule = require.resolve('../src/main/cncb-cooldown-store');
function child(phase) {
  const script = `
    const assert = require('assert/strict');
    const { createCncbSource } = require(${JSON.stringify(sourceModule)});
    const { createCooldownStore } = require(${JSON.stringify(storeModule)});
    let clock = 100000, calls = 0;
    const store = createCooldownStore({directory:${JSON.stringify(temp)},now:()=>clock});
    const get = async () => { calls++; throw Object.assign(Error('fixture 503'), {response:{status:503,headers:{'retry-after':'2'}}}); };
    const resolver = createCncbSource(get, () => { throw Error('HTML parsing must not run'); }, {store,now:()=>clock});
    (async()=>{
      if (${JSON.stringify(phase)} === 'write') {
        assert.equal((await resolver('SRR1')).state,'rate_limited');
        assert.equal(calls,1); assert.equal(store.read('discovery'),102000); assert.equal(store.read('transfer'),0);
      } else {
        assert.equal((await resolver('SRR1')).state,'rate_limited'); assert.equal(calls,0);
        clock=101999; await resolver('SRR2'); assert.equal(calls,0);
        clock=102000; await resolver('SRR3'); assert.equal(calls,1);
      }
      console.log('DISCOVERY_RESTART_PHASE_OK');
    })().catch(error=>{console.error(error);process.exitCode=1});
  `;
  const result = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 5000 });
  assert.ifError(result.error); assert.equal(result.status, 0, result.stderr); assert.equal(result.signal, null);
  assert.match(result.stdout, /DISCOVERY_RESTART_PHASE_OK/);
}
try {
  child('write'); child('read');
  console.log('CNCB_DISCOVERY_RESTART_OK: independent processes restore disk discovery deadline, zero GET until expiry, transfer scope unaffected (offline).');
} finally {
  const absolute = fs.realpathSync(temp);
  assert(path.dirname(absolute) === fs.realpathSync(os.tmpdir()) && path.basename(absolute).startsWith('biodl-discovery-restart-'));
  fs.rmSync(absolute, { recursive: true, force: true });
}
