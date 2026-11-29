'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { deliver } = require('../src/main/staging-delivery');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'biodl-staging-protection-'));
(async () => {
  const source = path.join(temp, 'source.bin'), destination = path.join(temp, 'output.bin');
  const bytes = Buffer.alloc(2 * 1024 * 1024 + 17, 81);
  fs.writeFileSync(source, bytes); fs.writeFileSync(destination, 'existing output');
  await assert.rejects(deliver(source, destination), /已存在/);
  assert.equal(fs.readFileSync(destination, 'utf8'), 'existing output');
  assert.deepEqual(fs.readFileSync(source), bytes);
  const cancelledDestination = path.join(temp, 'cancelled.bin');
  let checks = 0;
  await assert.rejects(deliver(source, cancelledDestination, async () => {
    if (++checks === 2) throw Error('Cancelled fixture');
  }), /Cancelled fixture/);
  assert.equal(checks, 2, 'cancel after one copied block');
  assert(!fs.existsSync(cancelledDestination));
  assert.deepEqual(fs.readFileSync(source), bytes);
  assert(!fs.readdirSync(temp).some(name => name.includes('.biodl-delivery-')), 'failed invocation must remove only its temporary output');
  assert(!fs.readdirSync(temp).some(name => name.endsWith('.lock')), 'failed invocation must release target lock');
  const hashCancelled = path.join(temp, 'hash-cancelled.bin');
  const hashPromises = require('node:fs/promises'), originalHashOpen = hashPromises.open;
  let hashing = false, hashChecks = 0;
  // Same-fd hashing restarts positional source reads at zero after copying.
  hashPromises.open = async function(filename, ...args) {
    const handle = await originalHashOpen.call(this, filename, ...args);
    if (filename === source) {
      const read = handle.read.bind(handle); let reads = 0;
      handle.read = async (...readArgs) => { if (readArgs[3] === 0 && reads > 0) hashing = true; reads++; return read(...readArgs); };
    }
    return handle;
  };
  try {
    await assert.rejects(deliver(source, hashCancelled, async () => {
      if (hashing) { hashChecks++; throw Error('Cancelled during hash fixture'); }
    }), /Cancelled during hash fixture/);
  } finally { hashPromises.open = originalHashOpen; }
  assert.equal(hashChecks, 1, 'hash must consult cancellation on its first chunk');
  assert(!fs.existsSync(hashCancelled)); assert.deepEqual(fs.readFileSync(source), bytes);
  assert(!fs.readdirSync(temp).some(name => name.includes('.biodl-delivery-') || name.endsWith('.lock')));
  console.log('STAGING_HASH_CANCEL_BEFORE_PUBLICATION_OK');
  const raced = path.join(temp, 'raced.bin'), promises = require('node:fs/promises');
  const originalLstat = promises.lstat;
  let destinationChecks = 0;
  promises.lstat = async function(filename, ...args) {
    try { return await originalLstat.call(this, filename, ...args); }
    catch (error) {
      if (filename === raced && error.code === 'ENOENT' && ++destinationChecks === 2) fs.writeFileSync(raced, 'external race winner');
      throw error;
    }
  };
  try { await assert.rejects(deliver(source, raced), /EEXIST|已存在|已出现/); }
  finally { promises.lstat = originalLstat; }
  assert.equal(destinationChecks, 2, 'inject after final absence check');
  assert.equal(fs.readFileSync(raced, 'utf8'), 'external race winner', 'publication must never overwrite a newly appeared destination');
  assert.deepEqual(fs.readFileSync(source), bytes, 'race keeps staging original');
  assert(!fs.readdirSync(temp).some(name => name.includes('.biodl-delivery-')));
  const unsupported = path.join(temp, 'unsupported.bin'), originalLink = promises.link;
  promises.link = async function(from, to) {
    if (to === unsupported) throw Object.assign(Error('fixture filesystem cannot hardlink'), { code: 'ENOTSUP' });
    return originalLink.call(this, from, to);
  };
  try { await assert.rejects(deliver(source, unsupported), error => error.code === 'ENOTSUP'); }
  finally { promises.link = originalLink; }
  assert(!fs.existsSync(unsupported), 'unsupported publication must not create destination');
  assert.deepEqual(fs.readFileSync(source), bytes);
  assert(!fs.readdirSync(temp).some(name => name.includes('.biodl-delivery-') || name.endsWith('.lock')));
  console.log('STAGING_UNSUPPORTED_PUBLICATION_FAIL_CLOSED_OK');
  const cleanupFailure = path.join(temp, 'published-cleanup-failure.bin'), originalUnlink = promises.unlink;
  promises.unlink = async function(filename) {
    if (filename === source) throw Object.assign(Error('fixture source cleanup denied'), { code: 'EACCES' });
    return originalUnlink.call(this, filename);
  };
  const originalOpen = promises.open;
  promises.open = async function(filename, ...args) {
    const handle = await originalOpen.call(this, filename, ...args);
    if (filename === source) {
      const close = handle.close.bind(handle);
      handle.close = async () => { await close(); throw Object.assign(Error('fixture input close failed after actual close'), { code: 'EBADF' }); };
    }
    return handle;
  };
  try { await assert.rejects(deliver(source, cleanupFailure), error => error.code === 'EACCES' && error.publishedPath === cleanupFailure && error.cleanupErrors?.[0]?.code === 'EBADF'); }
  finally { promises.unlink = originalUnlink; promises.open = originalOpen; }
  assert.deepEqual(fs.readFileSync(cleanupFailure), bytes, 'source cleanup failure must never remove published destination');
  assert.deepEqual(fs.readFileSync(source), bytes, 'failed source cleanup retains staging evidence');
  assert(!fs.readdirSync(temp).some(name => name.includes('.biodl-delivery-') || name.endsWith('.lock')));
  console.log('STAGING_POST_PUBLICATION_SOURCE_CLEANUP_SAFE_OK');
  const replaced=path.join(temp,'replaced-source.bin'),replacedDest=path.join(temp,'replaced-output.bin'),heldOriginal=path.join(temp,'held-original.bin');fs.writeFileSync(replaced,bytes);let swapped=false;
  await assert.rejects(deliver(replaced,replacedDest,async()=>{if(!swapped){swapped=true;assert.equal(fs.realpathSync(path.dirname(path.resolve(replaced))),fs.realpathSync(temp));fs.renameSync(replaced,heldOriginal);fs.writeFileSync(replaced,bytes);}}),error=>error.code==='STAGING_SOURCE_CHANGED');
  assert.deepEqual(fs.readFileSync(replaced),bytes);assert.deepEqual(fs.readFileSync(heldOriginal),bytes);assert(!fs.existsSync(replacedDest));
  console.log('STAGING_SOURCE_REPLACEMENT_REJECTED_OK');
  const durableTarget=path.join(temp,'directory-sync-failed.bin');const openDirectory=promises.open;let syncAttempted=false;
  promises.open=async function(filename,...args){const handle=await openDirectory.call(this,filename,...args);if(filename===path.dirname(durableTarget)){handle.sync=async()=>{syncAttempted=true;throw Object.assign(Error('fixture directory fsync failed'),{code:'EIO'});};}return handle;};
  try{await assert.rejects(deliver(source,durableTarget),error=>error.code==='EIO'&&error.publishedPath===durableTarget);}finally{promises.open=openDirectory;}
  assert.equal(syncAttempted,true);assert.deepEqual(fs.readFileSync(source),bytes,'directory sync failure must retain source');assert.deepEqual(fs.readFileSync(durableTarget),bytes);
  console.log('STAGING_DIRECTORY_SYNC_FAILURE_RETAINS_SOURCE_OK');
  const locks=require('proper-lockfile'),originalLock=locks.lock;
  for(const mode of ['close','release','both']){
   const cleanSource=path.join(temp,mode+'-source.bin'),cleanFinal=path.join(temp,mode+'-final.bin');fs.writeFileSync(cleanSource,bytes);let closed=0,released=0;
   promises.open=async function(filename,...args){const handle=await originalOpen.call(this,filename,...args);if(filename===cleanSource){const close=handle.close.bind(handle);handle.close=async()=>{await close();closed++;if(mode!=='release')throw Object.assign(Error('fixture close after publication'),{code:'EBADF'});};}return handle;};
   locks.lock=async(...args)=>{const release=await originalLock(...args);return async()=>{await release();released++;if(mode!=='close')throw Object.assign(Error('fixture release after publication'),{code:'FIXTURE_RELEASE'});};};
   try{await assert.rejects(deliver(cleanSource,cleanFinal),error=>error.publishedPath===cleanFinal&&error.code===(mode==='release'?'FIXTURE_RELEASE':'EBADF')&&(mode!=='both'||error.cleanupErrors?.[0]?.code==='FIXTURE_RELEASE'));}finally{promises.open=originalOpen;locks.lock=originalLock;}
   assert.equal(closed,1);assert.equal(released,1);assert.deepEqual(fs.readFileSync(cleanFinal),bytes);assert(!fs.existsSync(cleanSource));assert(!fs.existsSync(cleanFinal+'.lock'));
  }
  console.log('STAGING_CLOSE_RELEASE_FAILURE_PATHS_OK');
  const retry = path.join(temp, 'retry.bin');
  assert.equal(await deliver(source, retry), retry);
  assert.deepEqual(fs.readFileSync(retry), bytes); assert(!fs.existsSync(source));
  console.log('STAGING_PROTECTION_OK: existing destination preserved, partial-copy cancellation keeps source and cleans temporary/lock, retry bytes match');
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {
  const absolute = fs.realpathSync(temp);
  assert.equal(path.dirname(absolute), fs.realpathSync(os.tmpdir()));
  assert(path.basename(absolute).startsWith('biodl-staging-protection-'));
  fs.rmSync(absolute, { recursive: true, force: true });
});
