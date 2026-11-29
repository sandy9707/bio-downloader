'use strict';
const assert = require('assert/strict'), fs = require('fs'), os = require('os'), path = require('path');
const { spawnSync } = require('child_process');
const root = path.resolve(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'biodl-cncb-shared-main-'));
try {
  for (const first of ['project', 'file']) for (const status of [429, 503]) {
    const directory = path.join(temp, first + status);
    const result = spawnSync(process.execPath, ['-e', `
      require(${JSON.stringify(path.join(__dirname, 'check-native-app.js'))});
      const assert=require('assert/strict'),axios=require('axios'); let calls=0;
      axios.get=async url=>{if(new URL(url).hostname==='www.ebi.ac.uk')throw Error('fixture ENA unavailable');assert.equal(new URL(url).hostname,'ngdc.cncb.ac.cn');calls++;throw Object.assign(Error('fixture'),{response:{status:${status},headers:{'retry-after':'60'}}});};
      axios.create=()=>axios;
      require(${JSON.stringify(path.join(root, 'src/main/ncbi-runs.js'))}).createNcbiRunResolver=()=>async()=>{await new Promise(resolve=>setImmediate(resolve));return {runs:['ERR1'],count:1,complete:true,metadataSource:'ncbi'};};
      const main=require(${JSON.stringify(path.join(root, 'main.js'))});
      const project=async()=>{const r=await main.callIpcHandler('query-bioproject',{project:'PRJNA1'});assert.deepEqual(r.runs,['ERR1']);assert.equal(r.evidence[0].state,'rate_limited');assert.equal(r.evidence[0].status,${status});};
      const file=async()=>{await assert.rejects(main.callIpcHandler('check-download-size',{type:'sra_raw',inputVal:'ERR1'}),/rate_limited/);};
      (async()=>{await ${first === 'project' ? 'project' : 'file'}();await ${first === 'project' ? 'file' : 'project'}();assert.equal(calls,1);console.log('SHARED_MAIN_PHASE_OK');})().catch(e=>{console.error(e);process.exitCode=1});
    `], { env: { ...process.env, BIODL_LITE_DATA_DIR: directory, BIODL_HEADLESS: '1' }, encoding: 'utf8', timeout: 10000 });
    assert.ifError(result.error); assert.equal(result.status, 0, result.stderr); assert.equal(result.signal, null);
    assert.match(result.stdout, /SHARED_MAIN_PHASE_OK/);
    const state = JSON.parse(fs.readFileSync(path.join(directory, 'cncb-cooldowns.json'), 'utf8'));
    assert(state.discoveryUntil > Date.now()); assert.equal(state.transferUntil, 0);
  }
  for (const mismatch of [false, true]) {
    const result = spawnSync(process.execPath, ['-e', `
      require(${JSON.stringify(path.join(__dirname, 'check-native-app.js'))});
      const assert=require('assert/strict'),axios=require('axios'); const calls=[];let query;
      axios.create=()=>axios;
      axios.get=async target=>{
        const url=new URL(target);calls.push(url.pathname);
        if(url.hostname==='ngdc.cncb.ac.cn')return {status:200,data:'<html></html>'};
        assert.equal(url.hostname,'www.ebi.ac.uk');
        if(url.pathname.endsWith('/search')){query=url.searchParams.get('query');return {status:200,data:[{run_accession:'ERR1',sample_accession:'SAMEA1'},{run_accession:'ERR2',sample_accession:'SAMEA1'}]};}
        assert(url.pathname.endsWith('/count'));assert.equal(url.searchParams.get('query'),query);
        return {status:200,data:{count:${JSON.stringify(mismatch ? '3' : '2')}}};
      };
      require(${JSON.stringify(path.join(root, 'src/main/ncbi-runs.js'))}).createNcbiRunResolver=()=>async()=>{throw Error('fixture NCBI unavailable');};
      const main=require(${JSON.stringify(path.join(root, 'main.js'))});
      (async()=>{
        const pending=main.callIpcHandler('query-biosample',{biosample:'SAMEA1'});
        if(${mismatch})await assert.rejects(pending,error=>{assert.match(error.message,/清单暂未确认/);assert(error.evidence.some(e=>e.provider==='ena'&&e.error.includes('2/3')));return true;});
        else {const r=await pending;assert.equal(r.complete,true);assert.equal(r.count,2);assert.equal(r.metadataSource,'ena');assert.equal(r.evidence.at(-1).expectedCount,2);}
        assert.deepEqual(calls.sort(),['/gsa/search','/ena/portal/api/search','/ena/portal/api/count'].sort());
        console.log('ENA_MAIN_COUNT_OK');
      })().catch(e=>{console.error(e);process.exitCode=1});
    `], { env: { ...process.env, BIODL_LITE_DATA_DIR: path.join(temp, 'ena-' + mismatch), BIODL_HEADLESS: '1' }, encoding: 'utf8', timeout: 10000 });
    assert.ifError(result.error); assert.equal(result.status, 0, result.stderr); assert.equal(result.signal, null);
    assert.match(result.stdout, /ENA_MAIN_COUNT_OK/);
  }
  console.log('CNCB_SHARED_MAIN_OK: real project/file IPC share one discovery cooldown in both directions for 429/503 (offline).');
} finally {
  const absolute = fs.realpathSync(temp); assert(path.dirname(absolute) === fs.realpathSync(os.tmpdir()) && path.basename(absolute).startsWith('biodl-cncb-shared-main-'));
  fs.rmSync(absolute, { recursive: true, force: true });
}
