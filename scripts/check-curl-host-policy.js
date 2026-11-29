'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { connectionLimit, isManagedHost, createTransferLane } = require('../src/main/direct-source-policy');
const host = require('../src/main/curl-host-policy');
async function main() {
  const url = 'https://download.cncb.ac.cn/gsa/CRA000001/CRR000001/a.fastq.gz';
  const plan = { engine: 'native', rangeTransport: 'curl-range', source: 'gsa', connections: 4 };
  assert.equal(connectionLimit(url, 16, { downloadPlan: plan }), 4);
  assert.equal(connectionLimit(url.replace('download.cncb.ac.cn','download.cncb.ac.cn.evil'),16,{downloadPlan:plan}),16);
  assert.equal(isManagedHost(url), true);
  const unusual='https://download.cncb.ac.cn/gsa/CRA1/CRR1/中文.fastq.gz';
  const pure=require('../shared/download-engine-policy');
  assert.equal(pure.supportsCurlRange(unusual),false);
  assert(require('../src/main/native-transfer/cncb-recovery').officialUrl(unusual));
  assert.equal(pure.resolveDownloadPlan({url:unusual},{}).allowAutomaticRoute,true,'legacy recovery remains reachable for URLs outside curl capability');
  assert.equal(connectionLimit('https://download.cncb.ac.cn/random/a',16,{downloadPlan:plan}),1);
  let clock = 100, held, notices = [], persisted = 0;
  const lane = createTransferLane({now:()=>clock, wait:async()=>{held?.();clock += 1000;},store:{read:()=>persisted,extend:(_,n)=>(persisted=n)}});
  held = await lane(url); const second = await lane(url,()=>false,n=>notices.push(n));
  assert(notices.some(n=>n.phase==='source-queue'));second();
  assert(lane.recordThrottle(url,{status:429,retryAfter:'2'}));assert(persisted>clock);
  const third = await lane(url,()=>false,n=>notices.push(n));third();assert(notices.some(n=>n.phase==='source-cooldown'));
  assert.throws(()=>host.requireCurlBinary({path:'curl'},()=>({status:0,stdout:'curl 8.0\nProtocols: http https\nFeatures: SSL'})),{code:'CURL_BINARY_REQUIRED'});
  assert.throws(()=>host.requireCurlBinary({path:'/missing-curl'},()=>({status:0,stdout:'curl 8.0\nProtocols: http\n'})),{code:'CURL_CAPABILITY_REQUIRED'});
  assert.equal(host.requireCurlBinary({path:'/usr/bin/curl'},()=>({status:0,stdout:'curl 8.0\nProtocols: http https\nFeatures: SSL\n'})),'/usr/bin/curl');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'curl-host-'));
  try {
    const file=path.join(root,'good.gz');fs.writeFileSync(file,zlib.gzipSync('synthetic'));
    assert.equal((await host.verifyCurlGzip(file,()=>{})).gzipVerified,true);
    const revoked=Object.assign(new Error('session replaced'),{code:'AUTH_REVOKED'});let checks=0;
    await assert.rejects(host.verifyCurlGzip(file,()=>{if(++checks===2)throw revoked;}),error=>error===revoked);
    const originalRead=fs.createReadStream,ioError=Object.assign(new Error('disk read failed'),{code:'EIO'});
    try {
      fs.createReadStream=()=>new (require('node:stream').Readable)({read(){this.destroy(ioError);}});
      await assert.rejects(host.verifyCurlGzip(file,()=>{}),error=>error===ioError);
    } finally { fs.createReadStream=originalRead; }
    const broken=Buffer.from(fs.readFileSync(file));broken[broken.length-8]^=1;fs.writeFileSync(file,broken);
    await assert.rejects(host.verifyCurlGzip(file,()=>{}),{code:'GZIP_INVALID'});
  } finally { assert(path.dirname(root)===os.tmpdir()&&path.basename(root).startsWith('curl-host-'));fs.rmSync(root,{recursive:true,force:true}); }
  console.log('PASS curl host capability, per-file connections independent of persistent host lane, full gzip CRC');
}
main().catch(e=>{console.error(e);process.exitCode=1;});
