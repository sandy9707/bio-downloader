'use strict';
// Offline visual fixture only: original full HTML/CSS, policy, actual settings functions.
// No app startup, account credentials, host IPC, or network. Regenerate from project root.
const fs=require('node:fs'), path=require('node:path'), {pathToFileURL}=require('node:url');
const root=path.resolve(__dirname,'../../..');
const read=p=>fs.readFileSync(path.join(root,p),'utf8');
let html=read('index.html');const renderer=read('renderer.js');
const slice=(start,end)=>{const a=renderer.indexOf(start),b=renderer.indexOf(end,a);if(a<0||b<0)throw Error('Renderer boundary missing');return renderer.slice(a,b);};
const script=slice('let toastTimer = null;','// ESC 关闭弹窗')+slice('// Source-aware download settings','async function toggleDeepIntegrityCheck');
html=html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi,'');
// Inline existing linked CSS, avoiding remote requests and preserving original rules.
html=html.replace(/<link\b[^>]*href="([^"]+)"[^>]*>/g,(tag,href)=>tag.includes('stylesheet')?'<style>'+read(href)+'</style>':tag);
html=html.replace(/(<img\b[^>]*src=")([^\"]+)(")/g,(match,before,src,after)=>{const file=path.join(root,src);return fs.existsSync(file)?before+'data:image/png;base64,'+fs.readFileSync(file).toString('base64')+after:match;});
html=html.replace('<head>','<head><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; script-src \'unsafe-inline\'; img-src data:; font-src data:">');
const setup=`window.fixtureSettings={maxConcurrent:7,sourceDownloadPolicies:{ena:{mode:'custom',engine:'axel'}}};window.fixtureWrites=[];window.fixtureFail=false;
window.api={getSettings:async()=>structuredClone(window.fixtureSettings),saveSettings:async patch=>{if(window.fixtureFail)throw Error('视觉测试：模拟保存失败');window.fixtureWrites.push(structuredClone(patch));window.fixtureSettings={...window.fixtureSettings,...structuredClone(patch)};}};
document.querySelectorAll('.tab-view').forEach(el=>el.classList.toggle('active',el.id==='download-engines-tab'));
loadDownloadEngineSettings(window.fixtureSettings);window.fixtureReady=true;`;
html=html.replace('</body>','<script>'+read('shared/download-engine-policy.js')+'\n'+script+'\n'+setup+'</script></body>');
const target=path.join(__dirname,'settings-visual-fixture.html');fs.writeFileSync(target,html);
console.log(pathToFileURL(target).href);
