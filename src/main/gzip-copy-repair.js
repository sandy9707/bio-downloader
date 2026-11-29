'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createGunzip } = require('node:zlib');
const { finished } = require('node:stream/promises');
const { probeRepairSource } = require('./fastq-repair-probe');
const { fetchRepairRange } = require('./fastq-repair-fetch');
const { enaIdentity } = require('./download-integrity');

const CHUNK = 64 * 1024, BLOCK = 4 * 1024 ** 2;
const MAX_BYTES = 64 * 1024 ** 2, MAX_REQUESTS = 17, MAX_SCAN = 4 * 1024 ** 4;
const io = fs.promises;
function publicSource(raw) {
  try {
    const u = new URL(raw);
    if (!['https:', 'http:'].includes(u.protocol) || u.username || u.password || u.search || u.hash || u.port) return false;
    if (enaIdentity(u.href)) return true;
    return u.protocol === 'https:' && ['download.cncb.ac.cn', 'download2.cncb.ac.cn', 'download3.cncb.ac.cn'].includes(u.hostname) && /^\/gsa\/CRA\d+\/CRR\d+\/[A-Za-z0-9_.-]+\.(?:fq|fastq)\.gz$/i.test(u.pathname);
  } catch { return false; }
}
function sameFile(a, b) {
  return ['dev','ino','size','ctimeNs','mtimeNs'].every(k => a[k] === b[k]);
}
async function writeAll(fd, data, position) {
  let offset = 0;
  while (offset < data.length) {
    const {bytesWritten} = await fd.write(data, offset, data.length-offset, position+offset);
    if (!bytesWritten) throw Error('修复副本写入中断');
    offset += bytesWritten;
  }
}
// Gunzip validates every concatenated member including the CRC and ISIZE trailers.
// Feed sequentially so the last submitted compressed chunk bounds the decoding error.
async function scan(fd, size, hashes, check, progress) {
  const gz = createGunzip();
  const digests = Object.fromEntries(Object.keys(hashes).map(k => [k, crypto.createHash(k)]));
  let offset = 0, expanded = 0;
  gz.on('data', data => { expanded += data.length; if (expanded > MAX_SCAN) gz.destroy(Error('解压大小超过校验上限')); });
  const end = finished(gz); end.catch(() => {});
  try {
    const buffer = Buffer.allocUnsafe(CHUNK);
    while (offset < size) {
      check();
      const {bytesRead} = await fd.read(buffer,0,Math.min(CHUNK,size-offset),offset);
      if (!bytesRead) throw Error('读取时文件已变化');
      const data = buffer.subarray(0,bytesRead);
      for (const hash of Object.values(digests)) hash.update(data);
      await new Promise((resolve,reject) => {
        const fail = error => reject(error);
        gz.once('error',fail);
        gz.write(data,error => { gz.off('error',fail); if (error) reject(error); else resolve(); });
      });
      offset += bytesRead; progress(offset);
      if (gz.bytesWritten < offset) return {badOffset:gz.bytesWritten};
    }
    gz.end(); await end;
    if (gz.bytesWritten !== size) return {badOffset:gz.bytesWritten};
    for (const [k, hash] of Object.entries(digests)) if (hash.digest('hex') !== hashes[k]) throw Error('gzip 校验通过，但全文摘要不一致，无法可靠定位坏块');
    return {ok:true};
  } catch (e) {
    if (['Z_DATA_ERROR','Z_BUF_ERROR','Z_NEED_DICT'].includes(e.code)) return {badOffset:Math.min(size,offset)};
    throw e;
  } finally { gz.destroy(); }
}
async function repairCopy({filename,sourceUrl,size,md5,sha256,storedEtag,allowSource=publicSource,check=()=>{},checkTask=check,progress=()=>{}}) {
  const hashes = {};
  for (const [kind,value,len] of [['md5',md5,32],['sha256',sha256,64]]) if (value) {
    if (!(new RegExp(`^[0-9a-f]{${len}}$`,'i')).test(value)) throw Error('任务参考摘要无效');
    hashes[kind] = value.toLowerCase();
  }
  if (!/\.(?:fq|fastq)\.gz$/i.test(filename)) throw Error('请选择 FASTQ gzip 文件');
  const started = Date.now();
  const guard = () => { check(); if (Date.now()-started > 6*3600000) throw Error('达到校验时间上限'); };
  const before = await io.lstat(filename,{bigint:true});
  if (!before.isFile() || before.size > BigInt(MAX_SCAN)) throw Error('文件类型或大小不受支持');
  const local = Number(before.size);
  const original = await io.open(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW||0) | (fs.constants.O_NONBLOCK||0));
  const fingerprint = async () => {
    guard(); checkTask();
    if (!sameFile(before, await original.stat({bigint:true})) || !sameFile(before,await io.lstat(filename,{bigint:true}))) throw Error('原任务文件已变化，请重新校验');
  };
  let work, workPath, fetchedBytes=0, requests=0, patches=0, version;
  let lastProgress = 0;
  const notifyScan = bytes => { if (Date.now()-lastProgress>300) { progress({phase:'scan',bytes,total:size||local,fetchedBytes}); lastProgress=Date.now(); } };
  try {
    await fingerprint();
    const expected = Number(size) || local;
    if (!Number.isSafeInteger(expected) || expected <= 0 || expected > MAX_SCAN || expected < local) throw Error('任务参考大小与文件不兼容');
    const missing = expected-local;
    if (missing > MAX_BYTES || (missing && !local)) throw Error('缺失数据超过局部补取上限');
    let diagnosis = missing ? {tail:true} : await scan(original,local,hashes,guard,notifyScan);
    if (diagnosis.ok) { await fingerprint(); return {status:'healthy',fetchedBytes,checks:Object.keys(hashes)}; }
    if (!allowSource(sourceUrl)) throw Error('此来源无法通过当前公开直连通道补取，请保留原文件');
    await fingerprint();
    version = await probeRepairSource(sourceUrl,expected); requests++;
    if (storedEtag && storedEtag!==version.etag) throw Error('源文件版本已变化');
    // A fresh ETag pins this run, not the earlier download. Sample surviving bytes
    // if history has neither a checksum nor a validator from the original transfer.
    const historyIdentity = Boolean(storedEtag || Object.keys(hashes).length);
    if (!historyIdentity) {
      const damaged = diagnosis.tail ? -2 : Math.floor(Math.min(expected-1,diagnosis.badOffset)/BLOCK);
      const anchors = [...new Set([0,Math.floor(local/2),Math.max(0,local-4096)])]
        .filter(pos => pos < local && Math.floor(pos/BLOCK)!==damaged);
      if (!anchors.length) throw Error('缺少独立可比对区段和参考摘要，无法确定修复来源');
      for (const pos of anchors) {
        guard(); const end=Math.min(local,pos+4096);
        const remote=await fetchRepairRange(sourceUrl,{size:expected,start:pos,end,etag:version.etag,maxBytes:4096});
        requests++; fetchedBytes+=remote.length;
        const bytes=Buffer.alloc(remote.length);const read=await original.read(bytes,0,bytes.length,pos);
        if (read.bytesRead!==bytes.length || !bytes.equals(remote)) throw Error('保留区段与当前源不符，已停止修复');
      }
    }
    const root = path.dirname(filename);
    const suffix = crypto.randomUUID();
    workPath = path.join(root,`.biodl-repair-${suffix}.part`);
    work = await io.open(workPath,'wx+',0o600);
    const target = filename.replace(/(\.(?:fq|fastq)\.gz)$/i,`.repaired-${suffix}$1`);
    const tmp = Buffer.allocUnsafe(1024*1024);
    progress({phase:'copy',fetchedBytes});
    for (let pos=0; pos<local;) {
      guard(); const {bytesRead}=await original.read(tmp,0,Math.min(tmp.length,local-pos),pos);
      if (!bytesRead) throw Error('复制时原件发生变化');
      await writeAll(work,tmp.subarray(0,bytesRead),pos); pos+=bytesRead;
    }
    await fingerprint();
    const tried = new Set();
    async function compare(start,end) {
      const key=`${start}/${end}`;
      if (tried.has(key)) return false;
      if (++requests>MAX_REQUESTS || fetchedBytes+end-start>MAX_BYTES) throw Error('达到局部补取上限');
      tried.add(key); guard();
      progress({phase:'range',fetchedBytes,start,end});
      const data=await fetchRepairRange(sourceUrl,{size:expected,start,end,etag:version.etag,maxBytes:BLOCK});
      fetchedBytes+=data.length; guard();
      const existing=Buffer.allocUnsafe(data.length);
      let filled=0;
      while (filled<data.length) {const {bytesRead}=await work.read(existing,filled,data.length-filled,start+filled); if (!bytesRead) break; filled+=bytesRead;}
      if (filled===data.length && data.equals(existing)) return false;
      await writeAll(work,data,start); patches++;return true;
    }
    while (!diagnosis.ok) {
      if (diagnosis.tail) {
        for (let pos=local; pos<expected; pos+=BLOCK) await compare(pos,Math.min(expected,pos+BLOCK));
      } else {
        const which=Math.floor(Math.min(expected-1,diagnosis.badOffset)/BLOCK)*BLOCK;
        let changed=false;
        for (const pos of [which,which-BLOCK,which+BLOCK]) {
          if (pos>=0 && pos<expected && await compare(pos,Math.min(expected,pos+BLOCK))) {changed=true;break;}
        }
        if (!changed) throw Error('报错附近分块与源站一致，无法定位损坏');
      }
      await fingerprint();
      diagnosis=await scan(work,expected,hashes,guard,notifyScan);
    }
    await work.sync(); await fingerprint();
    // link() publishes without overwriting another file. Only the completed result gets a user-facing filename.
    const current = await io.lstat(workPath,{bigint:true});
    if (!sameFile(current,await work.stat({bigint:true}))) throw Error('临时副本已变化');
    await io.link(workPath,target);
    return {status:'repaired',output:path.basename(target),fetchedBytes,requests,patches,checks:Object.keys(hashes)};
  } finally {
    try {if (work) {const a=await work.stat({bigint:true});await work.close();const b=await io.lstat(workPath,{bigint:true}); if(a.dev===b.dev && a.ino===b.ino) await io.unlink(workPath);}}
    finally {await original.close();}
  }
}
module.exports={repairCopy,publicSource};
