import test from 'node:test';
import assert from 'node:assert/strict';
import { createPreferences, createDownloadDefaults, defaultPreferences } from '../preferences.mjs';
import { createDirectoryPicker } from '../directory.mjs';
const snapshot = (revision=0) => ({revision, preferences:defaultPreferences()});
// Execute the actual app theme wiring with the real controller; no duplicate apply policy.
async function themeFixture() {
  const {readFile} = await import('node:fs/promises');
  const app = await readFile(new URL('../app.js', import.meta.url), 'utf8');
  const wiring = app.slice(app.indexOf('const systemTheme ='), app.indexOf('const settingsPicker ='));
  const toggle = app.match(/function toggleTheme\(\) \{[^\n]+\}/)?.[0];
  assert.ok(toggle);
  let dark = false, acknowledge;
  const classes = { toggle: (_name, value) => { dark = value; }, contains: () => dark };
  const elements = new Map(); const $ = id => { if (!elements.has(id)) elements.set(id, {setAttribute(){}}); return elements.get(id); };
  const native = {core:{invoke:async(command,args) => command === 'get_preferences' ? snapshot() : new Promise(resolve => { acknowledge = () => resolve({revision:1,preferences:args.request.preferences}); })}};
  const fixture = new Function('createPreferences','window','document','$','native','renderPreferences','downloadDefaults', `${wiring}\n${toggle}\nreturn {preferences, toggleTheme};`)(createPreferences, {matchMedia:()=>({matches:false,addEventListener(){}})}, {body:{classList:classes}}, $, native, ()=>{}, {apply(){}});
  return {...fixture, get dark(){return dark;}, ack:()=>acknowledge()};
}
test('late save acknowledgement preserves newer topbar theme while accepting persisted baseline', async () => {
  const f=await themeFixture(); await f.preferences.load(); f.toggleTheme(); // dark before save
  f.preferences.edit({theme:'dark'}); const saving=f.preferences.save(); f.toggleTheme(); // newer light
  assert.equal(f.dark,false); f.ack(); await saving;
  assert.equal(f.dark,false); assert.equal(f.preferences.state.baseline.preferences.theme,'dark'); assert.equal(f.preferences.state.baseline.revision,1); assert.equal(f.preferences.dirty(),false);
});
test('explicit save after earlier topbar interaction still applies its saved theme', async () => {
  const f=await themeFixture(); await f.preferences.load(); f.toggleTheme(); assert.equal(f.dark,true);
  f.preferences.edit({theme:'light'}); const saving=f.preferences.save(); f.ack(); await saving;
  assert.equal(f.dark,false); assert.equal(f.preferences.state.baseline.preferences.theme,'light');
});
test('late load preserves settings input and manual download values', async () => {
  let resolve; const applied=[]; const p=createPreferences({ invoke:()=>new Promise(r=>resolve=r), apply:p=>applied.push(p) });
  const task=p.load(); p.edit({theme:'dark'}); resolve(snapshot()); await task; assert.equal(p.state.draft.theme,'dark'); assert.equal(p.dirty(),true);
  const defaults=createDownloadDefaults(); defaults.touchDirectory(); defaults.touchMd5(); let dir='manual', md5=false;
  defaults.apply({defaultDownloadDirectory:'/late',verifyMd5Default:true},v=>dir=v,v=>md5=v); assert.equal(dir,'manual'); assert.equal(md5,false);
});
test('initial defaults are off and saved true can initialize untouched controls', () => {
  const defaults=createDownloadDefaults(); let dir, md5; defaults.apply(defaultPreferences(),v=>dir=v,v=>md5=v); assert.equal(dir,''); assert.equal(md5,false);
  defaults.apply({defaultDownloadDirectory:'/chosen',verifyMd5Default:true},v=>dir=v,v=>md5=v); assert.equal(dir,'/chosen'); assert.equal(md5,true);
});
test('save failure retains input and never applies theme; reload preserves dirty draft', async () => {
  const calls=[], applied=[]; const p=createPreferences({invoke:async(c,a)=>{calls.push([c,a]); if(c==='update_preferences') throw Error('write failed'); return snapshot();},apply:(p,r)=>applied.push(r)});
  await p.load(); p.edit({theme:'dark',verifyMd5Default:true}); await p.save(); assert.equal(p.state.draft.theme,'dark'); assert.equal(p.dirty(),true); assert.match(p.state.error,/write failed/); assert.deepEqual(applied,['load']);
  await p.load(); assert.equal(p.state.draft.theme,'dark'); assert.deepEqual(calls[1][1],{request:{expectedRevision:0,preferences:{theme:'dark',defaultDownloadDirectory:null,verifyMd5Default:true,maxConcurrentFiles:5,showAdvancedDownloadOptions:false}}});
});
test('custom concurrency above 5 saves and validates cleanly up to 32', async () => {
  const p=createPreferences({invoke:async(c,a)=>c==='get_preferences'?snapshot():{revision:1,preferences:a.request.preferences}});
  await p.load(); assert.equal(p.state.draft.maxConcurrentFiles, 5);
  p.edit({maxConcurrentFiles: 12}); await p.save();
  assert.equal(p.state.baseline.preferences.maxConcurrentFiles, 12);
  assert.equal(p.dirty(), false);
});
test('only successful save applies persistent preferences', async () => {
  const applied=[]; const p=createPreferences({invoke:async(c,a)=>c==='get_preferences'?snapshot():{revision:1,preferences:a.request.preferences},apply:(p,r)=>applied.push([p.theme,r])});
  await p.load(); p.edit({theme:'dark'}); assert.deepEqual(applied,[['system','load']]); await p.save(); assert.equal(p.dirty(),false); assert.deepEqual(applied,[['system','load'],['dark','save']]);
});
test('failed initial read has no writable baseline', async () => { const p=createPreferences({invoke:async()=>{throw Error('corrupt')}}); await p.load(); p.edit({theme:'dark'}); await p.save(); assert.equal(p.state.baseline,null); assert.equal(p.dirty(),false); });
test('saved unavailable directory remains visible, no implicit repair or save', async () => {
  const calls=[]; const saved={revision:3,preferences:{...defaultPreferences(),defaultDownloadDirectory:'/fixture/no-longer-present'}};
  const p=createPreferences({invoke:async c=>{calls.push(c);return saved}}); await p.load(); await p.save();
  assert.equal(p.state.draft.defaultDownloadDirectory,'/fixture/no-longer-present'); assert.equal(p.dirty(),false); assert.deepEqual(calls,['get_preferences']);
  const {readFile}=await import('node:fs/promises'); const html=await readFile(new URL('../index.html',import.meta.url),'utf8'); assert.match(html, /id="settings-directory" readonly/);
});
test('cancelled directory selection never updates or saves preferences', async () => {
  const calls=[]; const p=createPreferences({invoke:async(c)=>{calls.push(c);return snapshot()}}); await p.load(); const picker=createDirectoryPicker({available:()=>true,read:()=>'',write:v=>p.edit({defaultDownloadDirectory:v}),invoke:async()=>null,render:()=>{},report:()=>{}});
  await picker.choose(); assert.equal(p.dirty(),false); assert.deepEqual(calls,['get_preferences']);
});
