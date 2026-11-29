'use strict';
const assert=require('assert/strict'),{load}=require('cheerio'),{deflateRawSync}=require('zlib');
const {parseCncbWorkbook,crc32}=require('../src/main/cncb-xlsx');
const {createCncbNative,createCncbSource,officialNativeFile}=require('../src/main/cncb-source');
const {createProjectSources}=require('../src/main/project-sources');
// Synthetic public-schema fixture: headers and row values independently verified
// against official exportExcelFile POST CRA029136, 2026-11-13; no raw reads.
const cra='CRA029136',run='CRR2061509',project='PRJCA045020';
const records=[['Accession','BioProject accession','Run data file type','Read filename 1','Read file1 MD5','DownLoad Read file1','Read filename 2','Read file2 MD5','DownLoad  Read file2'],[run,project,'fastq','CRR2061509_r1.fastq.gz (32745585265 bytes)','3d36f96070a7a4b4209713e80cde1b7c','ftp://download.big.ac.cn/gsa5/CRA029136/CRR2061509/CRR2061509_r1.fastq.gz','CRR2061509_r2.fastq.gz (33620495575 bytes)','e532b236a37f3e942892c907b213e6f4','ftp://download.big.ac.cn/gsa5/CRA029136/CRR2061509/CRR2061509_r2.fastq.gz']];
const esc=s=>s.replace(/&/g,'&amp;').replace(/</g,'&lt;');
function workbook(rows=records) {
 const xml='<worksheet><sheetData>'+rows.map((r,i)=>'<row>'+r.map((v,j)=>`<c r="${String.fromCharCode(65+j)}${i+1}" t="inlineStr"><is><t>${esc(v)}</t></is></c>`).join('')+'</row>').join('')+'</sheetData></worksheet>';
 return zip([['xl/worksheets/sheet3.xml',xml]]);
}
function zip(entries){const parts=[],dirs=[];let off=0;for(const [name,text] of entries){const data=Buffer.from(text),compressed=deflateRawSync(data),n=Buffer.from(name),h=Buffer.alloc(30),d=Buffer.alloc(46);h.writeUInt32LE(0x04034b50);h.writeUInt16LE(20,4);h.writeUInt16LE(8,8);h.writeUInt32LE(crc32(data),14);h.writeUInt32LE(compressed.length,18);h.writeUInt32LE(data.length,22);h.writeUInt16LE(n.length,26);d.writeUInt32LE(0x02014b50);d.writeUInt16LE(8,10);d.writeUInt32LE(crc32(data),16);d.writeUInt32LE(compressed.length,20);d.writeUInt32LE(data.length,24);d.writeUInt16LE(n.length,28);d.writeUInt32LE(off,42);parts.push(h,n,compressed);dirs.push(d,n);off+=30+n.length+compressed.length;}const dir=Buffer.concat(dirs),end=Buffer.alloc(22);end.writeUInt32LE(0x06054b50);end.writeUInt16LE(entries.length,8);end.writeUInt16LE(entries.length,10);end.writeUInt32LE(dir.length,12);end.writeUInt32LE(off,16);return Buffer.concat([...parts,dir,end]);}
const urls=[1,2].map(m=>`https://download.cncb.ac.cn/gsa5/${cra}/${run}/${run}_r${m}.fastq.gz`);
const projectHtml=`<a href="/gsa/browse/${cra}">${cra}</a> GSA (1)`;
const craHtml=`<form name="download"><input name="type" value="3"><input name="dlAcession" value="${cra}"></form><script>f.action='/gsa/file/exportExcelFile';</script>`;
let partial=false,challenge=false,requirePost=true,posted=0;
const page=async(url,headers,options)=>{if(challenge)return '<title>SecurityCheck</title>';if(url.includes('exportExcelFile')){
  if (options.method === 'POST') { posted++; assert.equal(options.data, `type=3&dlAcession=${cra}`); }
  else { assert.equal(new URL(url).search, `?type=3&dlAcession=${cra}`); if (requirePost) throw Object.assign(Error('method'), { response:{status:405} }); }
  return workbook(); }if(url.includes('bioproject'))return projectHtml;if(url.includes('/search'))return `<a href="browse/${cra}/${run}">${run}</a>`;if(url.endsWith(run))return 'PAIRED'+urls.slice(0,partial?1:2).map(u=>`<a href="${u}">file</a>`).join('');return craHtml;};
(async()=>{
 const rows=parseCncbWorkbook(workbook(),load,cra);assert.equal(rows[0].files[0].size,32745585265);assert.equal(rows[0].files[1].md5,'e532b236a37f3e942892c907b213e6f4');
 const broken=workbook();broken[30+Buffer.byteLength('xl/worksheets/sheet3.xml')+10]^=1;assert.throws(()=>parseCncbWorkbook(broken,load,cra));
 assert.throws(()=>parseCncbWorkbook(zip([['xl/a.xml','a'],['xl/a.xml','a']]),load,cra),/unsafe/);
 const native=createCncbNative(page,load);assert.deepEqual((await native.resolve(project)).runs,[run]);assert(posted);requirePost=false;
 const discover=createCncbSource(()=>{},load,{page});const found=await discover(run);assert.equal(found.files.length,2);assert.equal(found.files[0].format,'fastq');assert.equal(found.files[0].url,urls[0]);assert(!found.mapping);
 // A CRR search may return its experiment and only the first page of Run links.
 const searchShell=`<div id="search" data-db="GSA" data-tip="${run}"></div><a href="browse/${cra}">${cra}</a>`;
 const indirect = (searchPage, projectLink) => createCncbNative(async (url, headers, options) => {
   if (url.includes('/search?')) return searchPage;
   if (url.endsWith('/'+cra)) return craHtml + projectLink;
   return page(url,headers,options);
 },load).discover(run);
 assert.deepEqual((await indirect(searchShell,`<a href="browse/${cra}/${run}">${run}</a>`)).files.map(f=>f.url),urls);
 assert.equal((await indirect(searchShell,'')).files,undefined);
 assert.equal((await indirect(searchShell.replace(`data-tip="${run}"`,'data-tip="CRR1"'),'')).files,undefined);
 partial=true;assert.equal((await discover(run)).state,'incomplete_files');partial=false;challenge=true;assert.equal((await discover(run)).state,'verification_required');challenge=false;
 assert(!officialNativeFile(urls[0].replace('download.cncb.ac.cn','evil.invalid'),run));
 const sources=createProjectSources({discover,ena:{list:async()=>[]},head:async u=>({status:200,headers:{'content-length':String(u===urls[0]?32745585265:33620495575)}})});
 const checked=await sources.resolve(run,'cncb');assert.equal(checked.state,'available');assert.equal(checked.files[0].format,'fastq');assert.equal(checked.files[0].md5,rows[0].files[0].md5);assert.equal(checked.files[0].source,'cncb');
 assert.equal((await sources.resolve(run,'aws')).state,'unknown');assert.equal((await sources.resolve(run,'ena')).state,'unknown');assert.equal((await sources.resolve('DRR1252881','ena')).state,'no_files');
 const conflict=createProjectSources({discover,head:async()=>({status:200,headers:{'content-length':'123'}})});assert.equal((await conflict.resolve(run,'cncb')).state,'unknown');
 console.log('PASS CNCB native official-schema XLSX bytes/md5, ZIP CRC/duplicates, CRA/PRJCA, pairs/challenge, no inferred mappings/AWS, source/format preserved, size conflict');
})().catch(e=>{console.error(e);process.exitCode=1});
