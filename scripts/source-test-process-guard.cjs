'use strict';
// Preload into every worker too: JS network guards cannot constrain curl/aria2.
const child=require('node:child_process');
for(const method of ['spawn','spawnSync','execFile','execFileSync']){
 const original=child[method];
 child[method]=function(binary,args,...rest){
  if(!Array.isArray(args))throw Error('TEST_PROCESS_ARGV_REQUIRED');
  for(const arg of args){
   const text=String(arg);const matches=text.match(/(?:https?|ftps?|sftp|qtrans):\/\/[^\s]+/g)||[];
   for(const value of matches){const u=new URL(value);if(!['127.0.0.1','localhost','[::1]'].includes(u.hostname))throw Error('FORBIDDEN_EXTERNAL_PROCESS_URL: '+u.origin);}
  }
  return original.call(this,binary,args,...rest);
 };
}
for(const method of ['exec','execSync'])child[method]=()=>{throw Error('TEST_SHELL_DENIED');};
