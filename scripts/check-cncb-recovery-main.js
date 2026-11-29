'use strict';
// Exercise the selected file from the normal FASTQ IPC, through default engine
// selection and the actual worker. Redirect only HTTP transport to loopback.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { isMainThread } = require('node:worker_threads');
const axios = require('axios');
const recovery = require('../src/main/native-transfer/cncb-recovery');
const { Journal } = require('../src/main/native-transfer/journal');
const { selectEngine } = require('../src/main/download-engines');
const official = run => `https://download.cncb.ac.cn/gsa5/CRA1/${run}/${run}.fastq.gz`;

function useLoopback(base) {
  require('./check-native-app');
  const adapter = axios.getAdapter('http');
  axios.defaults.adapter = config => {
    const url = new URL(config.url);
    if (url.hostname === 'download.cncb.ac.cn') return adapter({...config,url:base + url.pathname,proxy:false,httpsAgent:undefined,httpAgent:undefined});
    assert.equal(url.hostname,'127.0.0.1');
    return adapter(config);
  };
}
if (!isMainThread) useLoopback(process.env.BIODL_TEST_CNCB_LOOPBACK);

async function regression() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'biodl-cncb-route-')));
  const profile = path.join(root, 'profile'), out = path.join(root,'files');
  process.env.BIODL_LITE_DATA_DIR = profile;
  process.env.BIODL_HEADLESS = '1';
  process.env.BIODL_TEST_NETWORK_AUDIT = path.join(root,'external-network.log');
  fs.writeFileSync(process.env.BIODL_TEST_NETWORK_AUDIT,'');
  const small = zlib.gzipSync(Buffer.from('@fixture\nAAAA\n+\nIIII\n'));
  // Two gzip members, just over one 8 MiB piece. All bytes are synthetic.
  const bytes = Buffer.concat([small,zlib.gzipSync(Buffer.alloc(recovery.PIECE_SIZE,65),{level:0})]);
  const strong = '"local-generation"', requests = [];
  const fileFor = run => run === 'CRR1' ? bytes : small;
  const md5 = data => crypto.createHash('md5').update(data).digest('hex');
  const server = http.createServer((req,res) => {
    const run = req.url.split('/')[3], data = fileFor(run);
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
    const lo = range ? Number(range[1]) : 0, hi = range?.[2] ? Number(range[2]) : data.length-1;
    requests.push({run,range:req.headers.range,ifMatch:req.headers['if-match']});
    const tag = run === 'CRR2' ? 'W/"weak"' : run === 'CRR5' && req.headers['if-match'] ? '"changed"' : strong;
    res.writeHead(range?206:200, {ETag:tag,'Content-Length':hi-lo+1,'Content-Type':'application/octet-stream',...(range?{'Content-Range':`bytes ${lo}-${hi}/${data.length}`}:{})});
    res.end(req.method === 'HEAD' ? undefined : data.subarray(lo,hi+1));
  });
  try {
    await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    process.env.BIODL_TEST_CNCB_LOOPBACK = base;
    useLoopback(base);
    // Set worker preloads explicitly. Mutating the parent's process.execArgv
    // does not configure a newly created worker on all supported Node versions.
    const threads = require('node:worker_threads'), RealWorker = threads.Worker;
    threads.Worker = class LoopbackWorker extends RealWorker {
      constructor(entry, options) {
        super(entry,{...options,execArgv:['--require',require.resolve('./check-native-app'),'--require',__filename]});
      }
    };
    // The discovery parser has separate official-workbook tests. This fixture
    // substitutes its host-owned result, never a renderer-supplied manifest.
    let discoveries = 0;
    require('../src/main/cncb-source').createCncbSource = () => async run => {
      discoveries++;
      if (run === 'CRR3') return {state:'verification_required'};
      const data = fileFor(run);
      return {state:'official_file_link',files:[{url:official(run),name:`${run}.fastq.gz`,size:data.length,md5:md5(data),format:'fastq',source:'cncb',manifestProvenance:'cncb-official-manifest'}]};
    };
    const main = require('../main'), events = [];
    main.eventBus.on('download-status',e => events.push(e));
    const settings = () => main.callIpcHandler('get-settings');
    const sourceFile = async run => (await main.callIpcHandler('check-download-size',{type:'ebi_raw',inputVal:run,source:'cncb-fastq'}))[0];
    const submit = (file, index) => main.callIpcHandler('start-download',{files:[{...file,originalIndex:index}],targetDir:out,maxConcurrent:1});
    const directory = path.join(profile,'cncb-recovery-journals');
    const destination = f => path.join(out,f.folder || '',f.name);
    const journal = f => recovery.recoveryJournalPath(destination(f),directory);
    assert.equal((await settings()).cncbRecoveryEnabled,true);
    assert.deepEqual([(await settings()).downloadEngines.http,(await settings()).downloadEngines.bio],['aria2','inherit']);
    const selected = await sourceFile('CRR1');
    assert.equal(selected.engine,undefined);
    const result = await submit(selected,1);
    assert.equal(result.completed,1,JSON.stringify(result.outcomes));
    assert.equal(result.outcomes[0].engine,'native');
    assert.equal(result.outcomes[0].verification.transport.remoteChecksumVerified,true);
    assert.equal(result.outcomes[0].verification.transport.gzipVerified,true);
    assert.deepEqual(fs.readFileSync(destination(selected)),bytes);
    assert(requests.some(r=>r.run==='CRR1'&&r.ifMatch===strong));
    const state = await Journal.open(journal(selected));
    try {
      assert.equal(state.records[0].recovery.strategy,'cncb-strong-etag-v1');
      assert.equal(state.records.filter(r=>r.type==='piece').length,2);
      assert(state.records.some(r=>r.type==='complete'&&r.gzipVerified&&r.remoteChecksumVerified));
    } finally { await state.close(); }
    assert(events.some(e=>e.index===1 && e.engine==='native' && e.connectionLimit===2));
    assert.equal((await submit(selected,11)).completed,1,'existing completed recovery uses its own journal');

    const weak = await sourceFile('CRR2');
    const ordinary = await submit(weak,2);
    assert.equal(ordinary.completed,1,JSON.stringify(ordinary.outcomes));
    assert.equal(ordinary.outcomes[0].engine,'aria2');
    assert.equal(ordinary.outcomes[0].verification.status,'verified');
    assert.deepEqual(fs.readFileSync(destination(weak)),small);assert(!fs.existsSync(journal(weak)));
    const untrusted = {...weak,folder:'CRR3',name:'CRR3.fastq.gz',url:official('CRR3'),manifestProvenance:'cncb-official-manifest'};
    const unproven = await submit(untrusted,3);
    assert.equal(unproven.completed,1);assert.equal(unproven.outcomes[0].engine,'aria2');
    assert(!events.some(e=>e.index===3&&e.engine==='native'));assert(!fs.existsSync(journal(untrusted)));
    const conflicted = await sourceFile('CRR6');
    const conflict = await submit({...conflicted,md5:'0'.repeat(32)},6);
    assert.equal(conflict.completed,0);assert.equal(conflict.outcomes[0].errorCode,'RECOVERY_MANIFEST');
    assert(!fs.existsSync(destination(conflicted)) && !fs.existsSync(journal(conflicted)));
    const disabled = await sourceFile('CRR4');
    await main.callIpcHandler('save-settings',{cncbRecoveryEnabled:false});
    assert.equal((await settings()).cncbRecoveryEnabled,false);
    const optedOut = await submit(disabled,4);
    assert.equal(optedOut.completed,1);assert.equal(optedOut.outcomes[0].engine,'aria2');assert(!fs.existsSync(journal(disabled)));

    await main.callIpcHandler('save-settings',{cncbRecoveryEnabled:true});
    const changed = await sourceFile('CRR5');
    const stopped = await submit(changed,5);
    assert.equal(stopped.completed,0);assert.equal(stopped.outcomes[0].engine,'native');
    assert(!events.some(e=>e.index===5&&e.engine==='aria2'));
    const part = destination(changed)+'.biodl-part', savedPart = fs.readFileSync(part), savedJournal = fs.readFileSync(journal(changed));
    await main.callIpcHandler('save-settings',{cncbRecoveryEnabled:false});
    assert.equal((await submit(changed,15)).completed,0);
    assert.deepEqual(fs.readFileSync(part),savedPart);assert.deepEqual(fs.readFileSync(journal(changed)),savedJournal);
    assert(!fs.existsSync(destination(changed)));
    const orphan = {...changed,name:'journal-only.fastq.gz'};
    const orphanJournal = journal(orphan);
    fs.writeFileSync(orphanJournal, savedJournal, {flag:'wx'});
    await main.callIpcHandler('save-settings',{stagingEnabled:true,stagingDir:path.join(root,'staging')});
    const orphanResult = await submit(orphan,16);
    assert.equal(orphanResult.completed,0);assert.equal(orphanResult.outcomes[0].errorCode,'RECOVERY_STATE');
    assert.deepEqual(fs.readFileSync(orphanJournal),savedJournal);assert(!fs.existsSync(destination(orphan)));
    const routed = {...selected,url:official('CRR8'),name:'legacy.fastq.gz'};
    const legacy = destination(routed);
    for (const [suffix, engine] of [['.aria2','aria2'],['.st','axel'],['.biodl-journal','native'],['.biodl-part','native'],['','aria2']]) {
      const name = legacy + suffix, sentinel = Buffer.from('old checkpoint bytes');
      fs.writeFileSync(name,sentinel,{flag:'wx'});
      const opts = await recovery.selectRecovery({file:routed,filename:legacy,settings:{cncbRecoveryEnabled:true},journalDirectory:directory,journalExists:false,lookupManifest:()=>assert.fail('old checkpoints must not be promoted')});
      assert.equal(opts,null);assert.equal(selectEngine(routed,{},legacy),engine);assert.deepEqual(fs.readFileSync(name),sentinel);
      assert.equal(path.dirname(fs.realpathSync(name)),path.dirname(legacy));fs.unlinkSync(name);
    }
    assert(discoveries>=5);assert.equal(fs.readFileSync(process.env.BIODL_TEST_NETWORK_AUDIT,'utf8'),'');
    console.log('PASS default FASTQ selection -> real native worker, two durable pieces, MD5/gzip, published resume; guarded aria2 for weak ETag, unconfirmed manifest and opt-out; changed ETag and old checkpoints preserved (loopback).');
  } finally {
    server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
    assert(path.dirname(root)===fs.realpathSync(os.tmpdir())&&path.basename(root).startsWith('biodl-cncb-route-'));fs.rmSync(root,{recursive:true,force:true});
  }
}
if (require.main === module && isMainThread) regression().catch(e=>{console.error(e);process.exitCode=1;});
