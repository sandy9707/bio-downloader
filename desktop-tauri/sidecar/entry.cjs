'use strict';
const path = require('node:path');
const readline = require('node:readline');
const root = path.join(__dirname, 'app');
process.env.BIODL_HEADLESS = '1';
process.env.BIODL_LITE_DATA_DIR = require(path.join(root,'src/main/lite-profile')).desktopProfile();
process.resourcesPath = __dirname;
const write = process.stdout.write.bind(process.stdout);
// Keep the pipe private to framed RPC. Application loggers write to stderr.
process.stdout.write = process.stderr.write.bind(process.stderr);
const send = frame => write(JSON.stringify(frame) + "\n");
const core = require('./dispatch.cjs').createDispatcher({ appRoot: root, emit: (event, data) => send({event, data}) });
const lines = readline.createInterface({input:process.stdin, crlfDelay:Infinity});
let exiting = false;
async function close() { if(exiting) return; exiting=true; await core.close(); process.exit(0); }
lines.on('line', async raw => {
  let req; try {
    req = JSON.parse(raw);
    if (req.shutdown) return await close();
    if (!Number.isSafeInteger(req.id) || typeof req.channel !== 'string') return;
    const result = await core.call(req.channel, req.payload);
    send({id:req.id, result:result ?? null});
  } catch (err) { if(req?.id) send({id:req.id,error: {message:String(err.message || '请求失败'),code:err.code}}); }
});
lines.on('close', close);
process.on('SIGTERM',close);
