'use strict';
const assert = require('node:assert/strict');
const { load } = require('cheerio');
const { createAccessionResolver } = require('../src/main/accession-metadata');
const acc = 'PRJNA12';
const gate = () => { let open; const wait = new Promise(resolve => { open = resolve; }); return { wait, open }; };
const valid = { accession:acc, runs:['SRR1','SRR2'], count:2, complete:true, metadataSource:'ncbi' };
const html = body => `<html><body>${body}</body></html>`;
const project = html(`<table><tr><th>项目编号</th><td>${acc}</td></tr></table><table id="gwh"><tr><td>Experiment (1) <a id="option_exp">show</a></td></tr><tr id="exp_open_0"><td><a href="../gsa/browse/insdc/SRA10/SRX10">SRX10</a></td></tr></table>`);
const experiment = html(`<table><tr><th>实验编号</th><td>SRX10</td></tr><tr><th>项目编号</th><td><a href="../bioproject/browse/insdc/${acc}">${acc}</a></td></tr></table><table><tr><th>Run编号</th><th>发布日期</th></tr><tr><td><a href="browse/insdc/SRA10/SRR1">SRR1</a></td><td>2020</td></tr><tr><td><a href="browse/insdc/SRA10/SRR2">SRR2</a></td><td>2020</td></tr></table>`);
function fixture({ pages=[project,experiment], ncbi=async()=>valid, rows, count='2', enaGate, timeoutMs }={}) {
  const calls=[], signals=[];
  rows ??= valid.runs.map(run_accession=>({run_accession,study_accession:acc}));
  const get = async (url, options) => {
    const u=new URL(url), endpoint=u.pathname.split('/').pop(); calls.push(endpoint);signals.push(options.signal);
    assert.equal(u.hostname,'www.ebi.ac.uk');assert.equal(options.proxy,false);
    assert.equal(u.searchParams.get('query'),`study_accession="${acc}"`);
    if(enaGate)await enaGate.wait;
    return {status:200,data:endpoint==='count'?{count}:rows};
  };
  const page=async (url,headers,{signal})=>{
    const i=calls.filter(s=>s==='cncb').length; calls.push('cncb'); signals.push(signal);
    if (!i) assert.equal(url,`https://ngdc.cncb.ac.cn/bioproject/browse/insdc/${acc}`);
    else { assert.equal(url,'https://ngdc.cncb.ac.cn/gsa/browse/insdc/SRA10/SRX10'); assert.equal(headers.Referer,`https://ngdc.cncb.ac.cn/bioproject/browse/insdc/${acc}`); }
    const response=pages[i]; if(response instanceof Error)throw response;return response;
  };
  const resolve=createAccessionResolver(get,load,(a,signal)=>{calls.push('ncbi');signals.push(signal);return ncbi(a,signal);},{page,timeoutMs});
  return {calls,signals,resolve:(signal)=>resolve(acc,signal)};
}
(async()=>{
  for(const winner of ['cncb','ncbi','ena']) {
    const hold=gate(), f=fixture({pages:winner==='cncb'?[project,experiment]:[hold.wait],ncbi:winner==='ncbi'?async()=>valid:()=>hold.wait,enaGate:winner==='ena'?null:hold});
    const r=await f.resolve();assert.equal(r.metadataSource,winner);assert.deepEqual(r.runs,valid.runs);
    assert(['cncb','ncbi','search','count'].every(s=>f.calls.includes(s)),'all providers start before any winner');
    assert(f.signals.every(s=>s.aborted),'losing I/O is aborted, even if a transport ignores cancellation');hold.open();
  }
  const incomplete=async()=>({...valid,complete:false});
  for (const early of ['empty','malformed','partial']) {
    const late = gate();
    const ncbi = async () => {
      if (early === 'empty') return {...valid,count:0,runs:[]};
      if (early === 'malformed') return {...valid,count:1,runs:['bad']};
      return incomplete();
    };
    const race = fixture({pages:['<html>'],ncbi,enaGate:late});
    const pending = race.resolve();
    await new Promise(resolve => setImmediate(resolve));
    late.open();
    assert.equal((await pending).metadataSource,'ena',`fast ${early} response cannot win`);
  }
  for(const [input, detail, state] of [[project.replace('(1)','(2)'),experiment,'incomplete'],[project,experiment.replace(acc,'PRJNA99'),'invalid'],[project,experiment.replace('</table><','</table><a rel="next"></a><'),'pagination'],[project,experiment.replace('</html>',''),'truncated'],[project,experiment.replaceAll('SRR2','SRR1'),'invalid'],[project,'<title>SecurityCheck</title>','verification_required'],[project,new Error('ETIMEDOUT'),'timeout']]) {
    const f=fixture({pages:[input,detail],ncbi:incomplete,count:'3'});
    await assert.rejects(f.resolve(),e=> e.evidence?.some(p=>p.provider==='cncb'&&p.state===state)&& e.evidence.some(p=>p.provider==='ena'&&p.state==='incomplete'));
  }
  for(const [rows,count,state] of [[[], '0','no_records'],[[{run_accession:'bad',study_accession:acc}],'1','invalid'],[[{run_accession:'SRR8',study_accession:'PRJNA99'}],'1','invalid'],[[{run_accession:'SRR8',study_accession:acc},{run_accession:'SRR8',study_accession:acc}],'2','invalid'],[undefined,'2.0','invalid'],[undefined,['2'],'invalid'],[undefined,'9007199254740992','invalid'],[undefined,'3','incomplete']]) {
    await assert.rejects(fixture({pages:['<html>'],ncbi:incomplete,rows,count}).resolve(),e=>e.evidence?.some(p=>p.provider==='ena'&&p.state===state));
  }
  const hold=gate(); const waiting={pages:[hold.wait],ncbi:()=>hold.wait,enaGate:hold};
  await assert.rejects(fixture({...waiting,timeoutMs:15}).resolve(),e=>e.evidence?.every(p=>p.state==='timeout'));
  const controller=new AbortController(), cancelled=fixture(waiting).resolve(controller.signal);controller.abort();await assert.rejects(cancelled,{name:'AbortError'});hold.open();
  const empty=fixture({pages:[project.replace('(1)','(0)').replace(/<tr id="exp_open_0">.*?<\/tr>/,'')],ncbi:async()=>({...valid,runs:[],count:0}),rows:[],count:'0'});
  await assert.rejects(empty.resolve(),e=>e.evidence?.every(p=>p.state==='no_records')&&/未查询到/.test(e.message));
  console.log('PASS complete CNCB/NCBI/ENA winners, exact project and experiment membership, truncated/paged/duplicate/empty/timeout/all-empty and cancellation.');
})().catch(e=>{console.error(e);process.exitCode=1});
