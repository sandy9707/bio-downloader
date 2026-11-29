'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');const {checkLinuxRuntime}=require('./linux-runtime-preflight');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'biodl-linux-runtime-'));
try{
 const file=path.join(root,'fixture'),good=Buffer.alloc(120);Buffer.from('7f454c46','hex').copy(good);good[4]=2;good[5]=1;good[6]=1;good.writeUInt16LE(3,16);good.writeUInt16LE(62,18);good.writeUInt32LE(1,20);good.writeBigUInt64LE(64n,32);good.writeUInt16LE(64,52);good.writeUInt16LE(56,54);good.writeUInt16LE(1,56);
 fs.writeFileSync(file,good,{mode:0o700});assert.equal(checkLinuxRuntime(file).size,120);
 for(const [offset,value] of [[0,0],[4,1],[5,2],[7,9],[18,183],[54,1],[56,5]]){const changed=Buffer.from(good);changed[offset]=value;fs.writeFileSync(file,changed);assert.throws(()=>checkLinuxRuntime(file));}
 fs.writeFileSync(file,good.subarray(0,63));assert.throws(()=>checkLinuxRuntime(file));fs.writeFileSync(file,good);fs.chmodSync(file,0o600);assert.throws(()=>checkLinuxRuntime(file),/可执行/);
 console.log('LINUX_RUNTIME_PREFLIGHT_OK: bounded ELF64 little-endian x86-64 header/table and execute mode, malformed/truncated/other architecture rejected (synthetic only, not glibc compatibility)');
}finally{const resolved=fs.realpathSync(root);assert.equal(path.dirname(resolved),fs.realpathSync(os.tmpdir()));assert(path.basename(resolved).startsWith('biodl-linux-runtime-'));fs.rmSync(resolved,{recursive:true,force:true});}
