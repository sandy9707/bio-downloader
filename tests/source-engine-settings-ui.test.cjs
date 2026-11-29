'use strict';
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), vm = require('node:vm'), path = require('node:path');
// Fail closed: the actual renderer functions run with only the settings IPC boundary replaced.
const attempts = [];
const deny = name => () => { attempts.push(name); throw new Error(`Offline UI test forbids ${name}`); };
for (const name of ['http', 'https']) for (const key of ['request', 'get']) require('node:' + name)[key] = deny(name + key);
require('node:net').Socket.prototype.connect = deny('socket');
require('node:tls').connect = deny('tls'); global.fetch = deny('fetch');
for (const key of ['spawn', 'exec', 'execFile', 'spawnSync', 'execSync', 'execFileSync']) require('node:child_process')[key] = deny(key);
test.after(() => assert.deepEqual(attempts, [], 'no network/subprocess attempts'));
const root = path.resolve(__dirname, '..'), source = fs.readFileSync(path.join(root, 'renderer.js'), 'utf8');
const json = x => JSON.parse(JSON.stringify(x));
function harness(initial = {}) {
 const elements = new Map();
 class Element {
  constructor(tag='div') { this.tagName=tag; this.children=[]; this.value=''; this.style={}; }
  set id(value) { this._id=value; elements.set(value,this); } get id() { return this._id; }
  appendChild(child) { this.children.push(child); return child; }
  replaceChildren(...children) { this.children=children; }
  setAttribute(key,value) { this[key]=value; }
 }
 for(const id of ['sourceDownloadPolicies','sourceEngineFeedback','resetSourceDownloadPolicies','engine-http','engine-bio','engine-ftp','engine-sftp','engine-ftps']) { const el=new Element();el.id=id; }
 let disk=json(initial); const writes=[],toasts=[];
 const context={window:{api:{getSettings:async()=>json(disk),saveSettings:async patch=>{ writes.push(json(patch));disk={...disk,...json(patch)}; }}},document:{getElementById:id=>elements.get(id),createElement:tag=>new Element(tag)},showToast:(...v)=>toasts.push(v),refreshPluginsList:async()=>{}};
 context.api = context.window.api; context.window = context;
 vm.createContext(context);
 context.api.getSettings = async () => vm.runInContext('(' + JSON.stringify(disk) + ')', context);
 const policyPath=path.join(root,'shared/download-engine-policy.js');
 if(fs.existsSync(policyPath)) vm.runInContext(fs.readFileSync(policyPath,'utf8'),context);
 const start=source.indexOf('// Source-aware download settings');
 assert(start>=0,'renderer has source-aware settings functions');
 vm.runInContext(source.slice(start,source.indexOf('async function toggleDeepIntegrityCheck',start)),context);
 const primary=source.indexOf('async function setPrimaryDownloader(');
 vm.runInContext(source.slice(primary,source.indexOf('async function openSshPanel',primary)),context);
 const load = context.loadDownloadEngineSettings;
 context.loadDownloadEngineSettings = settings => load(vm.runInContext('(' + JSON.stringify(settings) + ')', context));
 return {context,elements,writes,toasts,get disk(){return disk;},set disk(v){disk=v;}};
}
test('real load renders all registry labels, restores selections, leaves defaults implicit',()=>{
 const h=harness();h.context.loadDownloadEngineSettings({});
 const policy=h.context.window.BioDownloadEnginePolicy;
 assert.deepEqual(json(policy.sourceIds),['gsahuman','gsa','cncbmirror','ena','ncbi','aws','ddbj','geo','cngb','broad','zenodo','huggingface','unknown']);
 assert.equal(policy.sources.length,13);
 for(const item of policy.sources) {
  const select=h.elements.get('source-engine-'+item.id);assert(select,item.id);assert.equal(select.value,'default');
  assert.equal(select.children.some(x=>x.value==='curl-range'),item.supportsCurl);
  const row=h.elements.get('sourceDownloadPolicies').children.find(x=>x.children.includes(select));
  assert.equal(row.children[0].children[0].children[0].textContent,item.label);
 }
 assert.equal(h.elements.get('engine-http').value,'aria2');assert.equal(h.writes.length,0);
 assert.match(fs.readFileSync(path.join(root,'index.html'),'utf8'),/value="aria2" selected>aria2c（默认）/);
});
test('real save serializes changes, preserves unrelated source values and credentials/concurrency',async()=>{
 const h=harness({maxConcurrent:7,credentials:{private:'stay'},sourceDownloadPolicies:{ena:{mode:'custom',engine:'axel'}}});h.context.loadDownloadEngineSettings(h.disk);
 h.elements.get('source-engine-gsa').value='curl-range';const a=h.context.saveSourceDownloadPolicy('gsa');
 h.elements.get('source-engine-gsahuman').value='native';const b=h.context.saveSourceDownloadPolicy('gsahuman');await Promise.all([a,b]);
 assert.deepEqual(h.disk.sourceDownloadPolicies.gsa,{mode:'custom',engine:'native',rangeTransport:'curl-range'});
 assert.deepEqual(h.disk.sourceDownloadPolicies.gsahuman,{mode:'custom',engine:'native',rangeTransport:'axios'});
 assert.deepEqual(h.disk.sourceDownloadPolicies.ena,{mode:'custom',engine:'axel'});
 assert.equal(h.disk.maxConcurrent,7);assert.equal(h.disk.credentials.private,'stay');
 assert(h.writes.every(x=>!('credentials'in x)&&!('maxConcurrent'in x)));
 h.context.loadDownloadEngineSettings(json(h.disk));assert.equal(h.elements.get('source-engine-gsa').value,'curl-range');
 for(const mode of ['inherit','default']) {h.elements.get('source-engine-gsa').value=mode;await h.context.saveSourceDownloadPolicy('gsa');assert.deepEqual(h.disk.sourceDownloadPolicies.gsa,{mode});}
});
test('global group saves mark only edited group custom; primary and source reset preserve each other',async()=>{
 const h=harness({downloadEngineSchema:3,downloadEngines:{http:'aria2',bio:'inherit',ftp:'curl'},downloadEngineModes:{http:'default',bio:'default',ftp:'custom'},sourceDownloadPolicies:{gsa:{mode:'custom',engine:'native',rangeTransport:'curl-range'}},maxConcurrent:8});h.context.loadDownloadEngineSettings(h.disk);
 h.elements.get('engine-http').value='aria2';await h.context.saveDownloadEngines('http');
 assert.equal(h.disk.downloadEngineModes.http,'custom');assert.equal(h.disk.downloadEngineModes.bio,'default');assert.equal(h.disk.downloadEngines.ftp,'curl');
 await h.context.setPrimaryDownloader('axel');assert.equal(h.disk.downloadEngineSchema,3);assert.equal(h.disk.downloadEngineModes.bio,'custom');assert.equal(h.disk.sourceDownloadPolicies.gsa.rangeTransport,'curl-range');
 await h.context.resetSourceDownloadPolicies();assert.equal(Object.keys(h.disk.sourceDownloadPolicies).length,13);assert(Object.values(h.disk.sourceDownloadPolicies).every(x=>JSON.stringify(x)==='{"mode":"default"}'));assert.equal(h.disk.downloadEngines.http,'axel');assert.equal(h.disk.maxConcurrent,8);
});
test('every registered source persists and reloads each supported choice through real UI functions',async()=>{
 const h=harness();h.context.loadDownloadEngineSettings({});
 for(const item of h.context.window.BioDownloadEnginePolicy.sources) {
  for(const choice of ['aria2','axel','native',...(item.supportsCurl?['curl-range']:[]),'inherit','default']) {
   h.elements.get('source-engine-'+item.id).value=choice;await h.context.saveSourceDownloadPolicy(item.id);
   h.disk=json(h.disk);h.context.loadDownloadEngineSettings(h.disk);
   assert.equal(h.elements.get('source-engine-'+item.id).value,choice,item.id);
   const saved=h.disk.sourceDownloadPolicies[item.id];assert(!('transport' in saved),'rangeTransport is not file transport');
   if(['inherit','default'].includes(choice))assert.deepEqual(saved,{mode:choice});
  }
 }
 assert.equal(Object.keys(h.disk.sourceDownloadPolicies).length,13);
});
test('invalid source choice does not persist and IPC error is visible without unhandled rejection',async()=>{
 const h=harness();h.context.loadDownloadEngineSettings({});h.elements.get('source-engine-ena').value='curl-range';await h.context.saveSourceDownloadPolicy('ena');assert.equal(h.writes.length,0);
 h.context.window.api.saveSettings=async()=>{throw new Error('disk unavailable');};h.elements.get('source-engine-gsa').value='native';await h.context.saveSourceDownloadPolicy('gsa');assert(h.toasts.some(x=>/disk unavailable/.test(x[0])));
});
