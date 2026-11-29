'use strict';
if (process.argv[2] !== '--live') require('./hra-test-network-guard.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { queryHraProject } = require('../src/main/hra-project');

const acc = 'HRA006275', run = 'HRR1476867';
const base = 'https://ngdc.cncb.ac.cn/gsa-human/';
const project = `${base}browse/${acc}`, detail = `${base}browse/runDetail/${run}`;
const archive = `https://download.cncb.ac.cn/gsa-human/${acc}/`;
const names = [`${run}_f1.fq.gz`, `${run}_r2.fq.gz`];
const md5s = ['2a7750a8a521d75f64d940d3cf32e7f1', '6e2e818777ea8781679255be75fca57b'];
const fixture = name => fs.readFileSync(path.join(__dirname, 'fixtures/hra', name));
const realRun = fixture('HRR1476867.html').toString();
const catalogue = fixture('open-catalogue.xlsx');
const workbook = fixture('one-run-metadata.xlsx');
const challenge = '<html><head><title>SecurityCheck</title></head><body>Verifying your browser</body></html>';
function landing(access = 'Open access', more = '') {
  return `<html><input id="idacc" value="${acc}"><div class="col-md-12"><div class="col-md-2"><span><b>访问方式：</b></span></div><div class="col-md-9">${access}</div></div>${more}<div class="panel"><div class="panel-heading">数据下载</div><a href="${archive.slice(0, -1)}">HTTPS</a></div></html>`;
}
const dataRows = names.map(name => ({runAcc: run, runFileName: name, studyAcc: null, studyId: 9007}));
function response(rows, query, extra = {}) {
  const pageNo = Number(query.get('pageNo')), pageSize = Number(query.get('pageSize'));
  return JSON.stringify({accession: acc, pageNo, pageSize, totalCount: rows.length,
    runViews: rows.slice((pageNo - 1) * pageSize, pageNo * pageSize), ...extra});
}
function mock({root = landing(), rows = dataRows, table, runPage = realRun, metadata, manifest,
  index, runIndex, signal, extra = {}} = {}) {
  const calls = [];
  const page = async (url, headers, options) => {
    calls.push(url);
    assert.equal(options.signal, signal);
    if (url === project) { if (root instanceof Error) throw root; return root; }
    if (url === base + 'file/downLoadFilterFiles') {
      assert.equal(options.method, 'POST'); assert.equal(options.binary, true);
      assert.equal(new URLSearchParams(options.data).get('accession'), acc);
      return catalogue;
    }
    const u = new URL(url);
    if (u.pathname === '/gsa-human/ajaxb/runinstudy') {
      assert.equal(u.searchParams.get('accession'), acc);
      return table ? table(u.searchParams) : response(rows, u.searchParams);
    }
    if (url === detail) {
      assert.equal(headers.Referer, project); assert.equal(headers.Accept, 'text/html');
      if (runPage instanceof Error) throw runPage;
      return runPage;
    }
    if (url === archive && index) return index;
    if (url === archive + 'md5sum.txt' && manifest) return manifest;
    if (url === archive + run + '/' && runIndex) return runIndex;
    if (u.pathname === '/gsa-human/file/exportExcelFile' && metadata) return metadata;
    throw Object.assign(new Error(`Unavailable metadata ${u.pathname}`), {response:{status:404}});
  };
  return {calls, result: () => queryHraProject(' hra006275 ', {page, signal, resolveFiles:true, ...extra})};
}
function assertPair(files) {
  assert.equal(files.length, 2);
  for (const [i, file] of files.entries()) {
    assert.equal(file.run, run); assert.equal(file.name, names[i]);
    assert.equal(file.httpsUrl, `${archive}${run}/${names[i]}`);
    assert.equal(file.ftpUrl, `ftp://download.big.ac.cn/gsa-human/${acc}/${run}/${names[i]}`);
    assert.equal(file.size, undefined, 'rounded GB is not an exact byte count');
  }
}
async function offline() {
  for (const value of ['', 'HRR1476867', 'HRA1', `${acc}/../`, acc + '?q', ['HRA006275']]) {
    await assert.rejects(queryHraProject(value, {page() {assert.fail('network on invalid input');}}), {code:'HRA_INVALID_ACCESSION'});
  }
  const ok = mock(); const open = await ok.result();
  assert.equal(open.access, 'open'); assert.equal(open.partial, false); assertPair(open.files);
  assert.equal(ok.calls.filter(url => url === detail).length, 1);

  const apply = `<a href="request/${acc}">申请数据</a>`;
  const controlled = mock({root:landing('Controlled access ' + apply)});
  const locked = await controlled.result();
  assert.equal(locked.access, 'controlled'); assert.equal(locked.applicationUrl, `${base}request/${acc}`);
  assert.deepEqual(locked.files, []); assert.deepEqual(controlled.calls, [project]);
  for (const root of [landing('Unknown'), landing('Open access and Controlled access'), landing('Unknown', '<p>Open access</p>'), landing().replace('value="'+acc, 'value="HRA000008')]) {
    const f = mock({root}); await assert.rejects(f.result(), /访问|编号/); assert.deepEqual(f.calls, [project]);
  }
  const blocked = mock({root:landing('Open access').replace('href="'+archive.slice(0,-1)+'"', 'href="#unreleased"')});
  await assert.rejects(blocked.result()); assert.deepEqual(blocked.calls,[project]);

  const checked = mock({root:challenge}); await assert.rejects(checked.result(), {code:'HRA_VERIFICATION_REQUIRED',providerBlocked:true,access:'unknown'});
  assert.deepEqual(checked.calls,[project]);
  const temporary = mock({root:new Error('temporary network failure')}); assertPair((await temporary.result()).files);
  assert(temporary.calls.includes(base + 'file/downLoadFilterFiles'));
  await assert.rejects(queryHraProject(acc, {page: async () => challenge}), {code:'HRA_VERIFICATION_REQUIRED'});
  await assert.rejects(queryHraProject(acc, {page:async () => {throw new Error('offline');}}), {code:'HRA_NETWORK'});
  let calls = 0;
  await assert.rejects(queryHraProject(acc, {page:async () => {calls++; throw Object.assign(new Error('HTTP 429'),{response:{status:429}});}}), {code:'HRA_RATE_LIMITED'});
  assert.equal(calls,1);

  const scope = mock({runPage:realRun.replace('browse/HRA006275','browse/HRA999999')});
  const mismatch = await scope.result(); assert.equal(mismatch.partial,true); assert.deepEqual(mismatch.files,[]);
  const href = `ftp://download.big.ac.cn/gsa-human/${acc}/${run}/${names[1]}`;
  for (const bad of [href.replace('big.ac.cn','other.example'), href.replace(names[1],names[0]),
    href.replace(run+'/', 'HRR000001/'), href.replace(acc,'HRA000001'), href+'?suffix', href.replace('ftp://','ftp://user@'),
    href.replace(names[1], `junk/../${names[1]}`), href.replace(names[1],'%2F'+names[1])]) {
    const f = await mock({runPage:realRun.replace(href,bad)}).result();
    assert.equal(f.partial,true); assert.equal(f.files[1].ftpUrl,null); assert.equal(f.files[0].ftpUrl.includes(names[0]),true);
  }
  const arbitrary = 'cell map.bam';
  const arbitraryHtml = realRun.split(names[0]).join(arbitrary).replaceAll(`/${arbitrary}\"`,`/${encodeURIComponent(arbitrary)}\"`);
  assert.equal((await mock({rows:[{...dataRows[0],runFileName:arbitrary},dataRows[1]],runPage:arbitraryHtml}).result()).files[0].name, arbitrary);

  const listed = `<html><title>Index of /gsa-human/${acc}/</title><h1>Index of /gsa-human/${acc}/</h1><pre><a href="${run}/">${run}/</a><a href="md5sum.txt">md5sum.txt</a></pre></html>`;
  const manifest = names.map((name,i) => `${md5s[i]}\t/${acc}/${run}/${name}`).join('\n');
  const imported = await mock({root:new Error('temporary network failure'),runPage:new Error('temporary network failure'),manifest,index:listed,extra:{workbook}}).result();
  assert.equal(imported.partial,true); assert.deepEqual(imported.files.map(f=>f.name),names);
  assert(imported.files[0].ftpUrl.endsWith(names[0])); assert.equal(imported.files[1].ftpUrl,null);
  assert.deepEqual(imported.files.map(f=>f.md5),md5s);
  assert.deepEqual(imported.files.map(f=>f.httpsUrl),names.map(n=>`${archive}${run}/${n}`));
  const exported = landing().replace('</html>',`<a id="csvHumanFile_open" onclick="downHumanExcel('/data/gsa-Human/webApp/gsa-human/batchExcel/human/${acc}/${acc}.xlsx');">${acc}.xlsx</a><script>var study_id = '9007'; var requestFlag= '0'; var url = '/gsa-human/file/exportExcelFile?fileName=';</script></html>`);
  const fromPage = mock({root:exported,runPage:new Error('temporary network failure'),index:listed,manifest,metadata:workbook});
  const merged = await fromPage.result(); assert.equal(merged.files[0].ftpUrl, imported.files[0].ftpUrl); assert.equal(merged.files[1].ftpUrl,null);
  assert(fromPage.calls.some(s=>s.includes('exportExcelFile?')));
  const indexRun = `<html><h1>Index of /gsa-human/${acc}/${run}/</h1><pre>\n${names.map((name,i)=>`<a href="${name}">${name}</a>   08-Jul-2025 10:11       ${i+10}`).join('\n')}\n<a href="stats.xml">stats.xml</a>   08-Jul-2025 10:11      4\n</pre></html>`;
  const enriched = await mock({index:listed, manifest, runIndex:indexRun}).result();
  assert.equal(enriched.partial,false); assert.deepEqual(enriched.files.map(f=>f.md5),md5s);
  assert.deepEqual(enriched.files.map(f=>f.size),[undefined,undefined], 'do not scan directories only to fill size');
  const denied = mock({runPage:Object.assign(new Error('denied'),{response:{status:403}}),index:listed,manifest});
  await assert.rejects(denied.result(), {code:'HRA_DENIED',providerBlocked:true,access:'unknown',files:[],runs:[]});
  assert(!denied.calls.some(url=>url.startsWith(archive)));
  const english = await mock({root:landing().replace('访问方式：','Data Accessibility:').replace('数据下载','Dataset Download'),runPage:realRun.replace('文件名称','Archived file name').replace('下载','Download')}).result();
  assertPair(english.files);
  const headUrls = [];
  const exactHead = async (url, config) => {
    headUrls.push(url); assert.equal(config.method,'HEAD'); assert.equal(config.maxRedirects,0);
    assert.equal(config.headers['Accept-Encoding'],'identity');
    return {status:200,headers:{'content-type':headUrls.length === 1 ? 'application/octet-stream' : 'text/html','content-length':'16276644395'}};
  };
  const withHead = await mock({extra:{head:exactHead}}).result();
  assert.deepEqual(headUrls,[], 'metadata must never probe files');
  assert.equal(withHead.files[0].size,undefined); assert.equal(withHead.files[1].size,undefined);
  let throttled = 0;
  await mock({extra:{head:async () => { throttled++; throw Object.assign(Error('rate limited'), {response:{status:429}}); }}}).result();
  assert.equal(throttled,0, 'provider HEAD refusal belongs to independent probe tests');
  const indexed = await mock({runPage:new Error('temporary network failure'),index:listed,runIndex:indexRun}).result();
  assert(indexed.partial); assert.deepEqual(indexed.files.map(f=>[f.name,f.size,f.ftpUrl]),names.map((n,i)=>[n,i+10,null]));

  const pending = await mock({runPage:new Error('temporary network failure')}).result();
  assert.equal(pending.files.length,2,'preserve metadata candidates without invented URLs');
  assert(pending.files.every(f=>f.httpsUrl===null && f.ftpUrl===null && f.fileKey===`${f.run}/${f.name}`));
  const repairedDigest = await mock({extra:{workbook}}).result();
  assert.deepEqual(repairedDigest.files.map(f=>f.md5),md5s,'reuse workbook bytes after independent Run evidence');
  const dup = await mock({rows:[...dataRows,dataRows[0]]}).result(); assert.equal(dup.files.length,2); assert.equal(dup.partial,true);
  const wide = Array.from({length:23},(_,i)=>({runAcc:run,runFileName:`file${i}.bam`,studyId:9007}));
  for (const table of [q=>response(wide,q, Number(q.get('pageNo'))===2 ? {pageNo:1} : {}),
    q=>response(wide,q, Number(q.get('pageNo'))===2 ? {totalCount:25} : {}),
    q=>response(dataRows,q,{accession:'HRA900000'}),q=>response(dataRows,q,{runViews:[{...dataRows[0],studyAcc:'HRA900000'}]}),
    q=>response(dataRows,q,{runViews:[]})]) {
    const incomplete=await mock({table}).result(); assert(incomplete.partial); assert(incomplete.warnings.length>0);
  }
  const abort = new AbortController(); abort.abort(); await assert.rejects(mock({signal:abort.signal}).result(),{name:'AbortError'});
  console.log('HRA focused checks passed: official file rows, permission gates, pagination, wrong R2, archive manifest/index, partial results, cancellation.');
}
async function main() {
  await offline();
  if (process.argv[2] === '--live') {
    const r = await queryHraProject(process.argv[3] || acc);
    const count = key => r.files.filter(f => f[key]).length;
    console.log(JSON.stringify({accession:r.accession,access:r.access,status:r.status,applicationUrl:r.applicationUrl,
      runs:new Set(r.files.map(f=>f.run)).size,files:r.files.length,https:count('httpsUrl'),ftp:count('ftpUrl'),md5:count('md5'),exactSizes:r.files.filter(f=>Number.isSafeInteger(f.size)).length,partial:r.partial,warnings:r.warnings},null,2));
  }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
