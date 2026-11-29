'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const source=fs.readFileSync(path.join(__dirname,'build-linux.js'),'utf8');
for(const [platform,arch] of [['darwin','arm64'],['darwin','x64'],['win32','x64'],['linux','arm64']]){
 let requires=0;assert.throws(()=>vm.runInNewContext(source,{process:{platform,arch},require:()=>{requires++;throw Error('unexpected dependency access');}}),/Linux x64/);assert.equal(requires,0,'refuse before dependencies, filesystem deletion/copy or npm ci');
}
let reached=false;assert.throws(()=>vm.runInNewContext(source,{process:{platform:'linux',arch:'x64'},require:()=>{reached=true;throw Error('fixture stops before any actual build');}}),/fixture stops/);assert.equal(reached,true);
console.log('LINUX_BUILD_HOST_OK: non Linux-x64 rejected before IO/dependencies/network; correct host passes only preflight (no build run)');
