import test from 'node:test';
import assert from 'node:assert/strict';
import {createPreferences, createDownloadDefaults, defaultPreferences} from '../preferences.mjs';
const preview = {defaultDirectory:'/synthetic/downloads', verifyMd5:true, engines:[{protocol:'http',engine:'aria2'}]};
function fixture(result=preview) {
  let stored={revision:4,preferences:{...defaultPreferences(),theme:'dark'}};
  const calls=[], applied=[];
  const p=createPreferences({invoke:async(c,a)=>{calls.push(c); if(c==='get_preferences') return structuredClone(stored); if(c==='choose_legacy_settings') return result; stored={revision:stored.revision+1,preferences:a.request.preferences}; return structuredClone(stored);},apply:(v,r)=>applied.push([v,r])});
  return {p,calls,applied,get stored(){return stored;}};
}
test('legacy settings preview explicit apply uses existing CAS persistence and keeps theme', async()=>{
  const f=fixture(); await f.p.load(); await f.p.chooseLegacy(); assert.equal(f.stored.revision,4); assert.equal(f.p.state.draft.verifyMd5Default,false);
  await f.p.applyLegacy(); assert.equal(f.stored.revision,5); assert.equal(f.stored.preferences.theme,'dark'); assert.equal(f.stored.preferences.verifyMd5Default,true); assert.equal(f.stored.preferences.defaultDownloadDirectory,preview.defaultDirectory); assert.equal(f.p.state.legacyPreview,null); assert.equal(f.applied.at(-1)[1],'legacy');
  const defaults=createDownloadDefaults(); let dir,md5; defaults.apply(f.applied.at(-1)[0],v=>dir=v,v=>md5=v); assert.equal(dir,preview.defaultDirectory); assert.equal(md5,true);
  defaults.touchMd5(); defaults.touchDirectory(); defaults.apply(defaultPreferences(),v=>dir=v,v=>md5=v); assert.equal(dir,preview.defaultDirectory); assert.equal(md5,true);
});
test('legacy cancel, invalid projection and missing fields do not reset current settings', async()=>{
  for (const result of [null,{...preview,token:'synthetic'}, {...preview,engines:[{protocol:'http',engine:'<script>'}]}]) {
    const f=fixture(result); await f.p.load(); await f.p.chooseLegacy(); await f.p.applyLegacy(); assert.equal(f.stored.revision,4); assert.equal(f.calls.includes('update_preferences'),false); assert.ok(!f.p.state.error.includes('synthetic'));
  }
  const f=fixture(); await f.p.load(); await f.p.chooseLegacy(); f.p.cancelLegacy(); await f.p.applyLegacy(); assert.equal(f.stored.revision,4);
  const empty=fixture({defaultDirectory:null,verifyMd5:null,engines:[]}); await empty.p.load(); const before=structuredClone(empty.stored.preferences); await empty.p.chooseLegacy(); await empty.p.applyLegacy(); assert.deepEqual(empty.stored.preferences,before);
});
test('actual app wiring applies imported download controls without changing current theme', async()=>{
  const {readFile}=await import('node:fs/promises');
  const app=await readFile(new URL('../app.js',import.meta.url),'utf8');
  const wiring=app.slice(app.indexOf('const systemTheme ='),app.indexOf('const settingsPicker ='));
  const elements=new Map(); const $=id=>{if(!elements.has(id)) elements.set(id,{setAttribute(){}});return elements.get(id);};
  let dark=false;
  const native={core:{invoke:async(c,a)=>c==='get_preferences'?{revision:0,preferences:defaultPreferences()}:c==='choose_legacy_settings'?preview:{revision:1,preferences:a.request.preferences}}};
  const p=new Function('createPreferences','window','document','$','native','renderPreferences','downloadDefaults',`${wiring}\nreturn preferences;`)(createPreferences,{matchMedia:()=>({matches:false,addEventListener(){}})},{body:{classList:{toggle:(_,v)=>{dark=v;}}}},$,native,()=>{},createDownloadDefaults());
  await p.load(); dark=true; await p.chooseLegacy(); await p.applyLegacy();
  assert.equal($('directory').value,preview.defaultDirectory); assert.equal($('verify-md5').checked,true); assert.equal(dark,true);
});
test('legacy import never overwrites unsaved draft or automatically retries a failed save', async()=>{
  const f=fixture(); await f.p.load(); f.p.edit({theme:'light'}); await f.p.chooseLegacy(); assert.equal(f.calls.includes('choose_legacy_settings'),false);
  let writes=0; const p=createPreferences({invoke:async c=>{if(c==='get_preferences') return {revision:0,preferences:defaultPreferences()}; if(c==='choose_legacy_settings') return preview; writes++; throw Error('sensitive raw failure');}});
  await p.load(); await p.chooseLegacy(); await p.applyLegacy(); await p.applyLegacy(); assert.equal(writes,1); assert.ok(!p.state.error.includes('sensitive')); assert.equal(p.state.draft.verifyMd5Default,false);
});
