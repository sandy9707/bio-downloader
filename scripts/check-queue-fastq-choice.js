'use strict';
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const vm = require('node:vm');
const zlib = require('node:zlib');
const {chooseFastq, probeFastq} = require('../src/main/fastq-source-choice');
const source = readFileSync(require.resolve('../renderer.js'),'utf8');
const block = (before,after) => source.slice(source.indexOf(before),source.indexOf(after,source.indexOf(before)));
async function main() {
  const file = {name:'SRR1.fastq.gz',format:'fastq',source:'ena',libraryLayout:'SINGLE'};
  const pair = [1,2].map(mate => ({...file,source:'cncb',libraryLayout:'PAIRED',name:`SRR1_${mate}.fastq.gz`}));
  let calls = 0;
  const api = {cncb:async()=>pair,ena:async()=>{calls++;return [file];}};
  assert.deepEqual(await chooseFastq(['srr1'],'fastq-auto',api),pair);
  assert.equal(calls,0);
  for (const missing of [[pair[0]],[{...pair[0],name:'SRR1.sra',format:'sra'}],[]]) {
    api.cncb=async()=>missing;
    await assert.rejects(chooseFastq(['SRR1'],'cncb-fastq',api),/CNCB/);
    const result = await chooseFastq(['SRR1'],'fastq-auto',api);
    assert.match(result[0].warning,/回退/); assert.equal(result[0].source,'ena');
  }
  for (const [text,valid] of [['@read\nACGT\n+\n!!!!\n',true],['NCBI.sra',false]]) {
    const data = zlib.gzipSync(text);
    const req = probeFastq({url:'fixture',size:data.length},{get:async()=>({status:206,headers:{'content-range':`bytes 0-${data.length-1}/${data.length}`},data})});
    if(valid) await req; else await assert.rejects(req,/FASTQ/);
  }
  const el=()=>({children:[],setAttribute(){},appendChild(child){this.children.push(child);}});
  const list=el(); Object.defineProperty(list,'innerHTML',{set(){this.children=[];}});
  const currentQueue=Array.from({length:19},(_,i)=>({name:'file'+i,url:'u'+i}));
  const messages=[];
  const context=vm.createContext({currentQueue,queuePage:1,window:{},document:{createElement:el,getElementById:id=>id==='queueList'?list:null,querySelector:()=>null},activeDownloads:[],editingIndex:-1,connectionText:()=>'',transferSourceLabel:()=>'',escapeHtml:String,isDownloading:false,defaultDir:'/tmp',showToast:text=>messages.push(text)});
  vm.runInContext(block('const queuePageSize','// 【直连下载调度逻辑】')+block('async function startDownload(','let desktopSubmission'),context);
  context.renderQueue();assert.equal(list.children.length,10);
  context.changeQueuePage(3);assert.equal(list.children.length,5);assert.match(list.children.at(-1).innerHTML,/上一页.*第 3 \/ 3 页.*下一页/);
  context.queueSelection('none');await context.startDownload();assert.match(messages.pop(),/勾选/);assert.equal(currentQueue.length,19);
  context.selectQueueItem(17,true);context.queueSelection('invert');context.changeQueuePage(1);context.changeQueuePage(3);
  assert.equal(vm.runInContext('currentQueue.filter(f=>!queueExcluded.has(f)).length',context),18);
  assert.doesNotMatch(list.children[2].innerHTML,/checkbox[^>]*checked\s+onchange/);
  assert.equal(currentQueue.length,19);
  console.log('PASS eight-row pages, selection across pages, all unchecked starts zero, strict mirrors, paired/orphan, format probe and ENA fallback');
}
main().catch(err=>{console.error(err);process.exitCode=1;});
