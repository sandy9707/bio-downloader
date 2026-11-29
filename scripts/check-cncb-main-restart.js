'use strict';
const assert = require('assert/strict'), fs = require('fs'), os = require('os'), path = require('path');
const { spawnSync } = require('child_process');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'biodl-cncb-main-restart-'));
const root = path.resolve(__dirname, '..'), audit = path.join(temp, 'network.log'); fs.writeFileSync(audit, '');
const env = { ...process.env, BIODL_LITE_DATA_DIR: temp, BIODL_HEADLESS: '1', BIODL_TEST_NETWORK_AUDIT: audit };
function child(body) {
  const result = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(path.join(__dirname, 'check-native-app.js'))}); const assert=require('assert/strict'); const main=require(${JSON.stringify(path.join(root, 'main.js'))}); (async()=>{${body}})().catch(error=>{console.error(error);process.exitCode=1});`], { env, encoding: 'utf8', timeout: 10000 });
  assert.ifError(result.error); assert.equal(result.status, 0, result.stderr); assert.equal(result.signal, null);
}
try {
  child(`const policy=require(${JSON.stringify(path.join(root, 'src/main/direct-source-policy.js'))}); assert(policy.acquireTransfer.recordThrottle('https://download.cncb.ac.cn/fixture',{status:503,retryAfter:'60'}));`);
  const state = fs.readFileSync(path.join(temp, 'cncb-cooldowns.json'));
  child(`
    let entered; const waiting=new Promise(resolve=>{entered=resolve});
    const policy=require(${JSON.stringify(path.join(root, 'src/main/direct-source-policy.js'))});
    const original=policy.acquireTransfer;
    policy.acquireTransfer=Object.assign((...args)=>{const pending=original(...args);entered();return pending;},original);
    const batch=main.callIpcHandler('start-download',{files:[{name:'must-not-request.sra',url:'https://download2.cncb.ac.cn/fixture',size:1,engine:'native',originalIndex:800}],targetDir:${JSON.stringify(path.join(temp, 'files'))},maxConcurrent:1});
    let timer; try {
      await Promise.race([waiting,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('missing waiting-source event')),2000)})]);
      let settled=false; batch.then(()=>{settled=true;});
      await new Promise(resolve=>setTimeout(resolve,100)); assert.equal(settled,false,'restored cooldown keeps batch pending');
      await main.callIpcHandler('cancel-download',800);
      const result=await batch; assert.equal(result.completed,0); assert.equal(result.outcomes.length,1); assert.equal(result.outcomes[0].status,'cancelled');
    } finally {clearTimeout(timer);await main.callIpcHandler('cancel-download');}
  `);
  assert.deepEqual(fs.readFileSync(path.join(temp, 'cncb-cooldowns.json')), state, 'cancelled wait must not rewrite deadline');
  assert.equal(fs.readFileSync(audit, 'utf8'), '');
  assert(!fs.existsSync(path.join(temp, 'files', 'must-not-request.sra')));
  fs.writeFileSync(path.join(temp, 'cncb-cooldowns.json'), '{broken-before-start');
  child(`
    const result=await main.callIpcHandler('start-download',{files:[{name:'broken-before-start.sra',url:'https://download.cncb.ac.cn/fixture',size:1,engine:'native',originalIndex:801}],targetDir:${JSON.stringify(path.join(temp, 'files'))}});
    assert.equal(result.completed,0); assert.equal(result.outcomes.length,1);
    assert.equal(result.outcomes[0].status,'failed'); assert.equal(result.outcomes[0].errorCode,'CNCB_COOLDOWN_STORE');
  `);
  assert.equal(fs.readFileSync(audit, 'utf8'), '');
  assert.equal(fs.readFileSync(path.join(temp, 'cncb-cooldowns.json'), 'utf8'), '{broken-before-start');
  assert(!fs.existsSync(path.join(temp, 'files', 'broken-before-start.sra')));
  console.log('CNCB_MAIN_RESTART_OK: default main profile restores transfer cooldown across processes, cancel without external request or deadline mutation.');
} finally {
  const absolute = fs.realpathSync(temp); assert(path.dirname(absolute) === fs.realpathSync(os.tmpdir()) && path.basename(absolute).startsWith('biodl-cncb-main-restart-'));
  fs.rmSync(absolute, { recursive: true, force: true });
}
