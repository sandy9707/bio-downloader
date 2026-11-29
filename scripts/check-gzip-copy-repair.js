'use strict';
const assert=require('node:assert/strict'), fs=require('node:fs/promises'), path=require('node:path'), crypto=require('node:crypto'), zlib=require('node:zlib'), http=require('node:http');
const {repairCopy,publicSource}=require('../src/main/gzip-copy-repair');
const digest=(b,alg='sha256')=>crypto.createHash(alg).update(b).digest('hex');
(async()=>{
  const fixture=process.argv[2];
  const root=await fs.mkdtemp(path.join(require('node:os').tmpdir(),'lite-gzip-copy-'));
  const good=fixture?await fs.readFile(path.join(fixture,'origin.fastq.gz')):Buffer.concat(Array.from({length:4},()=>zlib.gzipSync(crypto.randomBytes(2*1024**2))));
  const broken=fixture?await fs.readFile(path.join(fixture,'broken.fastq.gz')):Buffer.from(good);
  if (!fixture) broken[Math.floor(broken.length*.6)]^=128;
  const name=path.join(root,'sample.fastq.gz'),md5=digest(good,'md5');
  const ranges=[];let sendWeak=false, accept200=false;
  const server=http.createServer((req,res)=>{
    const headers={etag:sendWeak?'W/"weak"':'"test-v1"','content-length':good.length};
    if(req.method==='HEAD'){res.writeHead(200,headers);return res.end();}
    assert.equal(req.headers['if-match'],'"test-v1"');
    const [,s,e]=req.headers.range.match(/^bytes=(\d+)-(\d+)$/).map(Number);ranges.push([s,e]);
    res.writeHead(accept200?200:206,{...headers,'content-length':e-s+1,'content-range':`bytes ${s}-${e}/${good.length}`});res.end(good.subarray(s,e+1));
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const opts={filename:name,sourceUrl:`http://127.0.0.1:${server.address().port}/test`,size:good.length,md5,allowSource:()=>true};
  try {
    await fs.writeFile(name,broken);
    const result=await repairCopy(opts);assert.equal(result.status,'repaired');assert.deepEqual(await fs.readFile(path.join(root,result.output)),good);assert.equal(digest(await fs.readFile(name)),digest(broken));
    assert(result.fetchedBytes<good.length);console.log(JSON.stringify({case:'multi-member',sourceSha:digest(broken),verifiedSha:digest(good),md5,size:good.length,ranges,...result}));
    await fs.writeFile(name,good.subarray(0,-83));const tail=await repairCopy(opts);assert.equal(tail.fetchedBytes,83);assert.deepEqual(await fs.readFile(path.join(root,tail.output)),good);
    sendWeak=true;await assert.rejects(repairCopy(opts),/源版本/);sendWeak=false;
    accept200=true;await assert.rejects(repairCopy(opts),/分段/);accept200=false;
    await fs.writeFile(name,good);const prev=ranges.length; assert.equal((await repairCopy(opts)).status,'healthy');assert.equal(prev,ranges.length);
    await assert.rejects(repairCopy({...opts,md5:'a'.repeat(32)}),/摘要不一致/);
    assert.equal(publicSource('https://download2.cncb.ac.cn/gsa/CRA123/CRR456/CRR456_r1.fq.gz'),true);
    assert.equal(publicSource('https://download2.cncb.ac.cn/gsa-human/HRA1/file.fq.gz'),false);
    assert.equal(publicSource('https://download2.cncb.ac.cn/gsa/CRA1/CRR2/2.fq.gz?x=private'),false);
    assert(!(await fs.readdir(root)).some(x=>x.endsWith('.part')));
    console.log('PASS truncated tail, weak ETag, 200 rejection, healthy offline check, MD5 mismatch, source policy, temporary file cleanup');
  }finally{await new Promise(r=>server.close(r));if(path.basename(root).startsWith('lite-gzip-copy-')) await fs.rm(root,{recursive:true});}
})().catch(e=>{console.error(e);process.exitCode=1;});
