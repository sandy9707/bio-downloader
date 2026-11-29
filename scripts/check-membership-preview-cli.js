'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os'),{spawnSync}=require('node:child_process');
(async()=>{
 const temp=await fs.mkdtemp(path.join(os.tmpdir(),'biodl-membership-preview-'));
 try{
  const input=path.join(temp,'input.json'),output=path.join(temp,'preview.json'),script=path.resolve(__dirname,'membership-preview.js');
  const data={accounts:[{accountId:'private-account-name',historyComplete:true}],payments:[{accountId:'private-account-name',orderId:'private-order',status:'paid',paidCents:4001}],refunds:[]};
  await fs.writeFile(input,JSON.stringify(data));
  const call=(...args)=>spawnSync(process.execPath,[script,...args],{encoding:'utf8'});
  const first=call(input,output);assert.equal(first.status,0,first.stderr);assert(!first.stdout.includes('private-account'));assert(!first.stdout.includes('4001'));assert.equal(JSON.parse(await fs.readFile(output,'utf8')).rows[0].kind,'permanent');
  if(process.platform!=='win32')assert.equal((await fs.stat(output)).mode&0o777,0o600);
  const prior=await fs.readFile(output);const repeat=call(input,output);assert.notEqual(repeat.status,0);assert.deepEqual(await fs.readFile(output),prior);
  const alias=call(input,input);assert.notEqual(alias.status,0);assert.equal(await fs.readFile(input,'utf8'),JSON.stringify(data));
  const bad=path.join(temp,'bad.json');await fs.writeFile(bad,'{private-account-name');const rejected=call(bad,path.join(temp,'absent.json'));assert.notEqual(rejected.status,0);assert(!rejected.stderr.includes('private-account'));assert(!rejected.stderr.includes(temp));
  await assert.rejects(fs.stat(path.join(temp,'absent.json')),{code:'ENOENT'});
  const {run}=require('./membership-preview'),open=fs.open,link=fs.link;
  const giftInput=path.join(temp,'gift-input.json');await fs.writeFile(giftInput,JSON.stringify({accounts:[{accountId:'private-account-name',orders:[{orderId:'private-order',amount:40.01,status:'paid',payType:'alipay',orderType:'package'}]}]}));
  for(const mode of [[],['--gift-proposal']]){
  const selectedInput=mode.length?giftInput:input;
  const failureOutput=path.join(temp,'failed-output.json');
  fs.open=async(...args)=>{const handle=await open(...args);if(args[1]==='wx')handle.writeFile=async()=>{await handle.write(Buffer.from('{partial'));throw Object.assign(Error('fixture disk full'),{code:'ENOSPC'});};return handle;};
  try{await assert.rejects(run([...mode,selectedInput,failureOutput]),{code:'ENOSPC'});}finally{fs.open=open;}
  await assert.rejects(fs.stat(failureOutput),{code:'ENOENT'});
  fs.link=async()=>{throw Object.assign(Error('fixture no hardlinks'),{code:'ENOTSUP'});};
  try{await assert.rejects(run([...mode,selectedInput,failureOutput]),{code:'ENOTSUP'});}finally{fs.link=link;}
  await assert.rejects(fs.stat(failureOutput),{code:'ENOENT'});assert.equal((await fs.readdir(temp)).some(name=>name.startsWith('.membership-preview-')),false,'owned temporary files cleaned');
  assert.deepEqual(await fs.readFile(output),prior);
  }
  console.log('MEMBERSHIP_PREVIEW_CLI_OK: restricted output, atomic no-overwrite, no database, invalid input nonzero/no output, customer identifiers not logged');
 }finally{const absolute=await fs.realpath(temp);assert.equal(path.dirname(absolute),await fs.realpath(os.tmpdir()));assert(path.basename(absolute).startsWith('biodl-membership-preview-'));await fs.rm(absolute,{recursive:true,force:true});}
})().catch(error=>{console.error(error);process.exitCode=1;});
