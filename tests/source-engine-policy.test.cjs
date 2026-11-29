'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const policy = require('../shared/download-engine-policy');
const engines = require('../src/main/download-engines');
const gsa = 'https://download.cncb.ac.cn/gsa2/CRA000001/CRR000001/a.fastq.gz';
const human = 'https://download.cncb.ac.cn/gsa-human/HRA000001/HRR000001/a.fastq.gz';
const fixtures = {gsa, gsahuman:human, cncbmirror:'https://download2.cncb.ac.cn/insdc/SRR1/a.gz', ena:'https://ftp.sra.ebi.ac.uk/vol1/fastq/ERR1/a.gz', ncbi:'https://ftp.ncbi.nlm.nih.gov/sra/a', aws:'https://sra-pub-run-odp.s3.amazonaws.com/sra/SRR1/SRR1', ddbj:'https://ddbj.nig.ac.jp/public/a', geo:'https://ftp.ncbi.nlm.nih.gov/geo/series/a', cngb:'https://ftp.cngb.org/pub/a', broad:'https://singlecell.broadinstitute.org/a', zenodo:'https://zenodo.org/records/1/files/a', huggingface:'https://huggingface.co/datasets/a/b/resolve/main/a', unknown:'https://example.org/a'};
test('all real sources classify; only exact GSA HTTPS defaults change', () => {
 for (const [source,url] of Object.entries(fixtures)) {
  assert.equal(policy.classifySource(url),source);
  const plan=engines.resolveDownloadPlan({url});
  assert.equal(plan.source,source); assert.equal(plan.engine,['gsa','gsahuman'].includes(source)?'native':'aria2');
  assert.equal(plan.rangeTransport,['gsa','gsahuman'].includes(source)?'curl-range':null);
 }
 for(const url of [gsa,human]) { const p=engines.resolveDownloadPlan({url}); assert.equal(p.connections,4); assert.equal(p.allowAutomaticRoute,false); }
});
test('spoof labels, hosts, path and unsafe URLs cannot authorize curl',()=>{
 for(const url of [gsa.replace('cncb.ac.cn','cncb.ac.cn.evil.org'),gsa.replace('/gsa2/','/not-gsa/'),gsa.replace('/CRR000001/','/HRR000001/'),gsa.replace('https://','https://user@'),gsa+'?a=1',gsa+'#frag',gsa.replace('a.fastq.gz','%2e%2e/a'),gsa.replace('https:','http:')]) {
  const p=engines.resolveDownloadPlan({url,source:'gsa',sourceId:'gsahuman'}); assert.notEqual(p.rangeTransport,'curl-range',url);
 }
 for(const protocol of ['ftp','sftp','ftps']) { const p=engines.resolveDownloadPlan({url:gsa.replace('https:',protocol+':')});assert.equal(p.engine,protocol==='ftps'?'curl':'aria2');assert.equal(p.rangeTransport,null); }
});
test('legacy defaults migrate without blocking new GSA; nondefault choices survive roundtrip',()=>{
 for(const settings of [{},{downloadEngines:{http:'aria2',bio:'inherit'}},{downloadEngineSchema:2,nativeDownloadEngines:{http:'aria2',bio:'inherit'}}]) {
  const migrated=engines.migrateEngineSettings(settings);assert.equal(migrated.downloadEngineSchema,3);
  assert.equal(engines.resolveDownloadPlan({url:gsa},engines.migrateEngineSettings(engines.storeEngineSettings(migrated))).rangeTransport,'curl-range');
 }
 for(const engine of ['native','axel']) for(const group of ['http','bio']) {
  const migrated=engines.migrateEngineSettings({nativeDownloadEngines:{[group]:engine},other:42});
  const restored=engines.migrateEngineSettings(JSON.parse(JSON.stringify(engines.storeEngineSettings(migrated))));
  assert.equal(restored.other,42); assert.equal(engines.resolveDownloadPlan({url:gsa},restored).engine,engine);assert.equal(engines.resolveDownloadPlan({url:gsa},restored).rangeTransport,engine==='native'?'axios':null);
 }
});
test('precedence file > source custom > proven protocol custom > source default',()=>{
 const settings=engines.migrateEngineSettings({downloadEngines:{bio:'axel'},sourceDownloadPolicies:{gsa:{mode:'custom',engine:'aria2'}}});
 assert.equal(engines.resolveDownloadPlan({url:gsa},settings).selectedBy,'source-custom');
 assert.equal(engines.resolveDownloadPlan({url:gsa,engine:'native'},settings).selectedBy,'file');
 assert.equal(engines.resolveDownloadPlan({url:gsa,engine:'native'},settings).rangeTransport,'axios');
 const explicit=engines.migrateEngineSettings({downloadEngineSchema:3,downloadEngines:{bio:'aria2'},downloadEngineModes:{bio:'custom'}});
 assert.equal(engines.resolveDownloadPlan({url:gsa},explicit).engine,'aria2');
 const inherit=engines.migrateEngineSettings({sourceDownloadPolicies:{gsa:{mode:'inherit'}}});assert.equal(engines.resolveDownloadPlan({url:gsa},inherit).engine,'aria2');
 const source=engines.migrateEngineSettings({sourceDownloadPolicies:{gsa:{mode:'custom',engine:'native',rangeTransport:'curl-range'}}});
 assert.deepEqual(engines.migrateEngineSettings(engines.storeEngineSettings(source)).sourceDownloadPolicies,source.sourceDownloadPolicies);
});
test('get/edit/save roundtrip preserves explicit protocol changes and unrelated settings',()=>{
 const disk=engines.storeEngineSettings(engines.migrateEngineSettings({downloadEngines:{http:'native'},theme:'dark'}));
 const memory=engines.migrateEngineSettings(JSON.parse(JSON.stringify(disk)));
 assert.equal(Object.hasOwn(memory,'nativeDownloadEngines'),false);
 memory.downloadEngines.http='aria2'; memory.downloadEngineModes.http='custom';
 const restored=engines.migrateEngineSettings(JSON.parse(JSON.stringify(engines.storeEngineSettings(memory))));
 assert.equal(restored.downloadEngines.http,'aria2');assert.equal(restored.theme,'dark');
 assert.equal(engines.resolveDownloadPlan({url:gsa},restored).engine,'aria2');
});
test('every source inherits all supported protocol overrides; source curl never changes FTP',()=>{
 for(const [source,url] of Object.entries(fixtures)) for(const engine of ['native','aria2','axel']) {
  const settings={downloadEngines:{http:engine,bio:engine},downloadEngineModes:{http:'custom',bio:'custom'}};
  assert.equal(engines.resolveDownloadPlan({url},settings).engine,engine,source);
  assert.equal(engines.resolveDownloadPlan({url},settings).rangeTransport,engine==='native'?'axios':null);
 }
 const settings={sourceDownloadPolicies:{gsa:{mode:'custom',engine:'native',rangeTransport:'curl-range'},gsahuman:{mode:'custom',engine:'native',rangeTransport:'curl-range'}}};
 for(const url of [gsa,human]) for(const protocol of ['ftp','sftp','ftps']) assert.equal(engines.resolveDownloadPlan({url:url.replace('https:',protocol+':')},settings).engine,protocol==='ftps'?'curl':'aria2');
});
test('bad schema fields are rejected rather than silently ignored',()=>{
 for(const settings of [{sourceDownloadPolicies:{evil:{mode:'default'}}},{sourceDownloadPolicies:{gsa:{mode:'wat'}}},{sourceDownloadPolicies:{gsa:{mode:'default',engine:'aria2'}}},{sourceDownloadPolicies:{gsa:{mode:'custom',engine:'curl'}}},{sourceDownloadPolicies:{ena:{mode:'custom',engine:'native',rangeTransport:'curl-range'}}},{sourceDownloadPolicies:{gsa:{mode:'custom',engine:'native',threads:100}}},{downloadEngines:{http:'curl'}},{downloadEngineModes:{bio:'wat'}},{downloadEngineSchema:999},{sourceDownloadPolicies:[]}]) assert.throws(()=>engines.migrateEngineSettings(settings),undefined,JSON.stringify(settings));
 assert.throws(()=>engines.resolveDownloadPlan({url:fixtures.ena,engine:'native',rangeTransport:'curl-range'}));
});
test('browser and host use identical pure policy and registry',()=>{
 const vm=require('node:vm');const context=vm.createContext({URL});
 vm.runInContext(fs.readFileSync(path.join(__dirname,'../shared/download-engine-policy.js'),'utf8'),context);
 const browser=context.BioDownloadEnginePolicy;
 assert.equal(browser.sources.length,13);
 for(const url of Object.values(fixtures)) assert.equal(JSON.stringify(browser.resolveDownloadPlan({url})),JSON.stringify(policy.resolveDownloadPlan({url})));
 assert.equal(browser.supportsCurlRange(gsa.replace('/gsa2/','/x/../gsa2/')),false);
});
test('legacy completion sidecar reading is bounded, regular-only, and read-only',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'source-policy-safe-')),filename=path.join(dir,'a'),record=filename+'.biodl.json';
 try {
  fs.writeFileSync(filename,'original');
  fs.writeFileSync(record,JSON.stringify({engine:'axel'}));assert.equal(engines.resolveDownloadPlan({url:gsa},{},filename).engine,'axel');
  fs.writeFileSync(record,'x'.repeat(1024*1024+1));assert.equal(engines.resolveDownloadPlan({url:gsa},{},filename).rangeTransport,'curl-range');
  fs.unlinkSync(record);fs.mkdirSync(record);assert.equal(engines.resolveDownloadPlan({url:gsa},{},filename).rangeTransport,'curl-range');
  fs.rmdirSync(record);const target=path.join(dir,'record');fs.writeFileSync(target,JSON.stringify({engine:'aria2'}));fs.symlinkSync(target,record);
  assert.equal(engines.resolveDownloadPlan({url:gsa},{},filename).rangeTransport,'curl-range');
  assert.equal(fs.readFileSync(filename,'utf8'),'original');assert.equal(fs.readFileSync(target,'utf8'),JSON.stringify({engine:'aria2'}));
 } finally {assert.equal(fs.realpathSync(path.dirname(dir)),fs.realpathSync(os.tmpdir()));fs.rmSync(dir,{recursive:true});}
});
test('real hash-chain journal reader composes with policy for normal and profile recovery',async()=>{
 const {Journal,readJournalBinding,digest}=require('../src/main/native-transfer/journal');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'source-policy-journal-'));
 try {
  for(const recovery of [null,{strategy:'cncb-strong-etag-v1',binding:'a'.repeat(64)}]) {
   const journalPath=path.join(dir,recovery?'profile.cncb-journal':'normal.biodl-journal');
   const journal=await Journal.open(journalPath,true);
   await journal.append({type:'header',version:2,sourceKey:digest(new URL(gsa).href),size:100,etag:'"strong"',blockSize:65536,transferId:'12345678-1234-1234-1234-123456789abc',...(recovery?{recovery}:{})});await journal.close();
   const nativeBinding=await readJournalBinding(journalPath,{url:gsa});
   assert.deepEqual(nativeBinding.recovery,recovery);
   const plan=engines.resolveDownloadPlan({url:gsa},{},undefined,{nativeBinding});
   assert.equal(plan.selectedBy,'checkpoint');assert.equal(plan.rangeTransport,'axios');
   for(const invalid of [[],{}, {strategy:'unknown',binding:'a'.repeat(64)},{strategy:'cncb-strong-etag-v1',binding:'bad'},{...recovery,extra:true}]) assert.throws(()=>engines.resolveDownloadPlan({url:gsa},{},undefined,{nativeBinding:{...nativeBinding,recovery:invalid}}),/绑定/);
  }
 } finally {assert.equal(fs.realpathSync(path.dirname(dir)),fs.realpathSync(os.tmpdir()));fs.rmSync(dir,{recursive:true});}
});
test('verified profile journal binding is authoritative without ordinary sidecars',()=>{
 const nativeBinding={engine:'native',rangeTransport:'axios',sourceKey:'verified',size:100,etag:'"strong"',blockSize:64,transferId:'test'};
 const settings={sourceDownloadPolicies:{gsa:{mode:'custom',engine:'native',rangeTransport:'curl-range'}}};
 const p=engines.resolveDownloadPlan({url:gsa},settings,undefined,{nativeBinding});
 assert.equal(p.selectedBy,'checkpoint');assert.equal(p.rangeTransport,'axios');assert.equal(p.allowAutomaticRoute,false);
 for(const binding of [{...nativeBinding,evil:true},{...nativeBinding,rangeTransport:'bogus'},[],{...nativeBinding,engine:'aria2'}]) assert.throws(()=>engines.resolveDownloadPlan({url:gsa},{},undefined,{nativeBinding:binding}),/绑定/);
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'source-policy-profile-')),filename=path.join(dir,'a');
 try { fs.writeFileSync(filename+'.aria2','old');assert.throws(()=>engines.resolveDownloadPlan({url:gsa},{},filename,{nativeBinding}),/断点/); }
 finally {assert.equal(fs.realpathSync(path.dirname(dir)),fs.realpathSync(os.tmpdir()));fs.rmSync(dir,{recursive:true});}
});
test('disk bindings beat settings without migrating old checkpoints; mixed checkpoints reject',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'source-policy-')),filename=path.join(dir,'a');
 try {
  fs.writeFileSync(filename+'.aria2','old');assert.equal(engines.resolveDownloadPlan({url:gsa,engine:'native'},{},filename).engine,'aria2');
  fs.writeFileSync(filename+'.biodl-journal','old');assert.throws(()=>engines.resolveDownloadPlan({url:gsa},{},filename),/断点/);
  fs.unlinkSync(filename+'.aria2');assert.equal(engines.selectEngine({url:gsa},{},filename),'native');
  assert.throws(()=>engines.resolveDownloadPlan({url:gsa},{},filename),/binding|绑定/i);
  assert.equal(engines.resolveDownloadPlan({url:gsa},{},filename,{nativeBinding:{engine:'native',rangeTransport:'axios'}}).rangeTransport,'axios');
  assert.equal(engines.resolveDownloadPlan({url:gsa},{},filename,{nativeBinding:{engine:'native',rangeTransport:'curl-range'}}).rangeTransport,'curl-range');
  assert.equal(fs.readFileSync(filename+'.biodl-journal','utf8'),'old');
 } finally {assert.equal(fs.realpathSync(path.dirname(dir)),fs.realpathSync(os.tmpdir()));fs.rmSync(dir,{recursive:true});}
});
