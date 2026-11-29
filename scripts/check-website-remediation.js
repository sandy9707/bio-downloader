'use strict';
// Offline only: never follows external links or submits website forms.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {load}=require('cheerio');
const root=path.resolve(__dirname,'../website/lite');
const pages=Object.fromEntries(['index.html','download.html'].map(f=>[f,load(fs.readFileSync(path.join(root,f),'utf8'))]));
const home=pages['index.html'],download=pages['download.html'];
const checks=[];
function check(name,fn){try{fn();checks.push({name,pass:true});}catch(e){checks.push({name,pass:false,error:e.message});}}
check('removed feature and obsolete default are absent',()=>{assert.doesNotMatch(home('body').text(),/引导式提取|0\.1\.2 版默认|Baidu Down Loader/);});
check('historical media is not presented as current release',()=>{assert.match(home('#preview').text(),/历史.*不代表.*0\.2\.3/s);assert.match(home('#preview').text(),/0\.1\.0/);});
check('update authenticity and data integrity separated',()=>{for(const $ of Object.values(pages)){assert.match($('body').text(),/Ed25519.*更新/s);assert.match($('body').text(),/MD5/);assert.match($('body').text(),/不.*(?:代替|等于).*数据文件/s);}});
check('first download explains shared identity and trial',()=>{const t=download('#first-download').text();for(const re of [/注册/,/BioDownloader Pro/,/同一账号/,/3 天/,/每个.*一次/])assert.match(t,re);});
check('query and download gates are distinct',()=>{const t=download('#first-download').text();for(const re of [/查询.*无需.*登录/,/来源核验/,/登录.*有效.*(?:试用|会员)/,/到期|无权益/])assert.match(t,re);});
check('network authorization and resume are explained',()=>{const t=download('#first-download').text();for(const re of [/认证.*网络|网络.*认证/,/无法取得有效的会员授权时，新下载不会启动/,/此前确认且尚未过期的短时授权可能继续有效/,/恢复.*(?:重新|再次).*验证/,/暂停.*取消/])assert.match(t,re);assert.doesNotMatch(t,/认证网络不可用或会员状态无法确认时，新下载不会启动/);});
check('Mac security boundaries without bypass commands',()=>{const t=download('#tut-mac').text();for(const re of [/ad-hoc/,/Developer ID/,/公证/,/隐私与安全性/,/停止/])assert.match(t,re);assert.doesNotMatch(t,/sudo xattr|spctl.*master-disable/);});
check('intro guide is visible in embedded tutorial',()=>{assert.equal(download('#usage-guide #first-download').length,1);});
check('local document structure and asset links resolve',()=>{for(const [file,$]of Object.entries(pages)){
 const ids=new Set();$('[id]').each((_,e)=>{const id=$(e).attr('id');assert(!ids.has(id),`${file}: duplicate ${id}`);ids.add(id);});assert.equal($('h1').length,1);
 $('[href],[src]').each((_,e)=>{const raw=$(e).attr('href')||$(e).attr('src');const u=new URL(raw,'https://biodown.ye.aimeals.cn/'+(file==='index.html'?'':'download'));
 if(u.origin!=='https://biodown.ye.aimeals.cn')return;
 if(raw.startsWith('#')){assert(ids.has(decodeURIComponent(u.hash.slice(1))),`${file}: missing ${raw}`);return;}
 const aliases={'/':'index.html','/download':'download.html','/user':'user.html','/updates':'updates.html'};
 if(aliases[u.pathname]){const target=path.join(root,aliases[u.pathname]);assert(fs.existsSync(target));if(u.hash)assert(load(fs.readFileSync(target,'utf8'))('[id]').toArray().some(n=>n.attribs.id===u.hash.slice(1)),`missing route anchor ${raw}`);return;}
 if(!u.pathname.startsWith('/downloads/lite/')||u.pathname.includes('/releases/'))return;
 let local=path.join(root,u.pathname.slice('/downloads/lite/'.length));if(u.pathname.endsWith('/'))local=path.join(local,'index.html');assert(fs.existsSync(local),`${file}: missing ${raw}`);
 });
 }});
console.log(JSON.stringify({kind:'offline-static-document-checks',total:checks.length,passed:checks.filter(x=>x.pass).length,checks},null,2));if(checks.some(x=>!x.pass))process.exitCode=1;
