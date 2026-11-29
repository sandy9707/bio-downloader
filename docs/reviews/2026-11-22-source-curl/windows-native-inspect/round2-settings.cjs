const fs=require('fs'),path=require('path'),assert=require('assert/strict');
(async()=>{
const root='C:\\Users\\we\\AppData\\Local\\Temp\\biodl-native-20261123-0738-a41d8f';
const pages=await(await fetch('http://127.0.0.1:42958/json/list')).json();const page=pages.find(p=>/tauri\.localhost/.test(p.url));assert(page,'native Tauri page');
const ws=new WebSocket(page.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.onopen=r;ws.onerror=j});let n=0;const pending=new Map();ws.onmessage=e=>{let m=JSON.parse(e.data);if(pending.has(m.id)){pending.get(m.id)(m);pending.delete(m.id)}};
const call=(method,params={})=>new Promise((resolve,reject)=>{const id=++n;const t=setTimeout(()=>{pending.delete(id);reject(Error('CDP timeout '+method))},30000);pending.set(id,m=>{clearTimeout(t);m.error?reject(Error(JSON.stringify(m.error))):resolve(m.result)});ws.send(JSON.stringify({id,method,params}))});
const ev=async expression=>{const x=await call('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(x.exceptionDetails)throw Error(JSON.stringify(x.exceptionDetails));return x.result.value};
const mode=process.argv[2]||'save';
const result={mode,page:page.url,version:await ev('window.api.getAppVersion()')};
result.settings=await ev(`(async()=>{const s=await window.api.getSettings();loadDownloadEngineSettings(s);return {schema:s.downloadEngineSchema,policies:s.sourceDownloadPolicies,sources:window.BioDownloadEnginePolicy.sources.map(x=>x.id),selects:document.querySelectorAll('#sourceDownloadPolicies select').length,protocols:document.querySelectorAll('[id^="engine-"]').length}})()`);
assert.equal(result.settings.selects,13);assert.equal(result.settings.sources.length,13);
const id=await ev('window.BioDownloadEnginePolicy.sources.find(x=>x.id==="gsa").id');result.changedSource=id;
if(mode==='save') {result.saved=await ev(`(async()=>{const el=document.getElementById('source-engine-'+${JSON.stringify(id)});el.value='curl-range';el.dispatchEvent(new Event('change',{bubbles:true}));await downloadSettingsSaveQueue;const s=await window.api.getSettings();return {schema:s.downloadEngineSchema,policy:s.sourceDownloadPolicies[${JSON.stringify(id)}]}})()`);assert.equal(result.saved.policy.rangeTransport,'curl-range');assert.equal(result.saved.policy.mode,'custom');}
else {assert.equal(result.settings.policies[id].rangeTransport,'curl-range');assert.equal(result.settings.policies[id].mode,'custom');result.reopened=true;}
assert.equal(result.settings.protocols,5);
await ev(`(()=>{document.getElementById('guideSkip')?.click();document.querySelector('.nav-item[onclick*="settings-tab"]').click();document.getElementById('configureDownloaders').click();document.getElementById('sourceDownloadPolicies').scrollIntoView({block:'start'});return true})()`);
const img=await call('Page.captureScreenshot',{format:'png'});fs.writeFileSync(path.join(root,'settings-'+mode+'.png'),Buffer.from(img.data,'base64'));
fs.writeFileSync(path.join(root,'settings-'+mode+'.json'),JSON.stringify(result,null,2));console.log(JSON.stringify(result,null,2));ws.close();
})().catch(e=>{console.error(e);process.exitCode=1});
