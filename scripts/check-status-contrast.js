'use strict';
// Source-derived WCAG sRGB contrast and actual toast style assignment, not pixel/native evidence.
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const html=fs.readFileSync(require.resolve('../index.html'),'utf8'),renderer=fs.readFileSync(require.resolve('../renderer.js'),'utf8');
const tokens=block=>Object.fromEntries([...block.matchAll(/(--[\w-]+):\s*(#[\da-f]{6})\s*;/gi)].map(m=>[m[1],m[2]]));
const light=tokens(html.match(/:root\s*\{([\s\S]*?)\n\s*\}/)[1]);
const dark={...light,...tokens(html.match(/body\.dark-mode\s*\{([\s\S]*?)\n\s*\}/)[1])};
const rgb=h=>h.slice(1).match(/../g).map(x=>parseInt(x,16));
function luminance(c){return c.map(v=>v/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4).reduce((n,v,i)=>n+v*[.2126,.7152,.0722][i],0);}
function contrast(a,b){const x=luminance(a),y=luminance(b);return (Math.max(x,y)+.05)/(Math.min(x,y)+.05);}
let minimum=Infinity;
for(const [theme,t] of Object.entries({light,dark})){
 for(const token of ['--status-error','--status-success','--status-info','--status-warning']){
  assert(t[token],`missing ${theme} ${token}`);
  for(const bg of ['--bg-card','--queue-item-bg','--surface-subtle','--bg-main']){
   const colors=[rgb(t[bg])];
   // Existing plugin status tint composites must also retain small-text contrast.
   if(token==='--status-error'||token==='--status-success')colors.push(rgb(t[bg]).map((v,i)=>v*.85+rgb(token==='--status-error'?'#ef4444':'#10b981')[i]*.15));
   for(const color of colors){const ratio=contrast(rgb(t[token]),color);minimum=Math.min(minimum,ratio);assert(ratio>=4.5,`${theme} ${token} on ${bg}: ${ratio}`);}
  }
 }
 for(const token of ['--danger-grad','--success-grad','--primary-grad','--warning-fill'])assert(contrast(rgb('#ffffff'),rgb(t[token]))>=4.5,`${theme} white on ${token}`);
}
assert.doesNotMatch(renderer,/(?:color:\s*|style\.color\s*=\s*['"])(?:#ef4444|#f87171|#10b981|#38bdf8|#d97706)/i);
assert.match(html,/\.badge\s*\{[^}]*background:\s*var\(--danger-grad\)/);
for(const [state,token] of [['failed','error'],['completed','success'],['downloading','info'],['pending','warning']])assert.match(html,new RegExp('\\.status-'+state+'\\s*\\{\\s*color:\\s*var\\(--status-'+token+'\\)'));
assert.match(renderer,/transfer-item-status failed" style="color:var\(--status-error\)/);
assert.match(renderer,/d\.warn \? 'var\(--status-warning\)' : 'var\(--status-success\)'/);
const toast={style:{}};const ctx=vm.createContext({document:{getElementById:()=>toast},toastTimer:null,setTimeout:()=>1,clearTimeout(){}});
vm.runInContext(renderer.slice(renderer.indexOf('function showToast('),renderer.indexOf('\n}',renderer.indexOf('function showToast('))+2),ctx);
for(const type of ['success','error','warning','info']){ctx.showToast('fixture',type);assert.match(toast.style.background,/^var\(--(?:success-grad|danger-grad|warning-fill|primary-grad)\)$/);}
assert.match(renderer,/来源检查响应.*ms/);assert.match(renderer,/不代表下载速度.*MD5/);assert.doesNotMatch(renderer,/`核验 \$\{Math\.round/);
console.log(`PASS light/dark status + tinted surfaces >=4.5 (minimum ${minimum.toFixed(3)}), white fill contrast, dynamic toast and source terminology`);
