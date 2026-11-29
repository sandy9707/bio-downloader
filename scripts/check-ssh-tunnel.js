const assert = require('assert'), crypto = require('crypto'), net = require('net');
const fs = require('fs'), path = require('path'), os = require('os');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'biodl-ssh-web-'));
process.env.BIODL_LITE_DATA_DIR = profile; process.env.BIODL_HEADLESS = '1';
let webApp, server, tunnel;
const connections = new Set();
function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); });
  });
}
(async () => {
  const { BiodlServer } = require('../packages/cli/server');
  const { Server } = require('ssh2');
  const { SshTunnel } = require('../src/main/ssh-tunnel');
  const hostKey = crypto.generateKeyPairSync('rsa',{modulusLength:2048}).privateKey.export({type:'pkcs1',format:'pem'});
  webApp = new BiodlServer({ host: '127.0.0.1', port: 0 });
  await webApp.start(); const web = webApp.server;
  const fixturePassword = ['offline', 'ssh', 'fixture'].join('-');
  let auths=0, allowForward=true;
  server = new Server({hostKeys:[hostKey]}, client => {
    connections.add(client);client.on('error',()=>{});client.on('close',()=>connections.delete(client));
    client.on('authentication', ctx=>{ auths++; if(ctx.method==='password'&&ctx.username==='fixture'&&ctx.password===fixturePassword)ctx.accept();else ctx.reject(); });
    client.on('ready',()=>client.on('tcpip',(accept,reject,info)=>{
      if(!allowForward)return reject();
      assert.equal(info.destIP,'127.0.0.1');assert.equal(info.destPort,web.address().port);
      const socket=net.connect(info.destPort,info.destIP,()=>{const channel=accept();socket.pipe(channel);channel.pipe(socket);channel.on('close',()=>socket.destroy());channel.on('error',()=>socket.destroy());});socket.on('error',()=>reject());
    }));
  });
  await listen(server);
  tunnel = new SshTunnel();
  const options={host:'127.0.0.1',port:server.address().port,username:'fixture',password:fixturePassword,remotePort:web.address().port};
  try {
    for (const key of ['port', 'remotePort']) {
      for (const value of [0, '', -1, 65536, 1.5, 'invalid']) await assert.rejects(tunnel.start({ ...options, [key]: value }), /端口必须/);
    }
    for (const value of [-1, 1, 65536, 1.5, 'invalid']) await assert.rejects(tunnel.start({ ...options, localPort: value }), /本机端口/);
    assert.equal(auths, 0); assert.equal(tunnel.connection, null); assert.equal(tunnel.connecting, false);
    await assert.rejects(tunnel.start({ ...options, password: undefined, privateKey: ['invalid', 'fixture', 'key'].join('-') }), /privateKey|key/i);
    assert.equal(tunnel.connection, null, 'synchronous connect failure must release client');
    assert.equal(tunnel.connecting, false); assert.equal(tunnel.listener, null); assert.equal(auths, 0);
    const trust=await tunnel.start(options);assert(trust.requiresTrust);assert.equal(auths,0,'untrusted host must not receive credentials');assert.match(trust.fingerprint,/^SHA256:/);
    await assert.rejects(tunnel.start(options,'SHA256:changed'),/指纹/);assert.equal(auths,0);
    const live=await tunnel.start(options,trust.fingerprint);assert(live.connected);assert.equal(tunnel.listener.address().address,'127.0.0.1');
    assert((await(await fetch(live.url)).text()).includes('appBrandName'));
    assert.notEqual(new URL(live.url).port, String(web.address().port));
    const rpc = await fetch(live.url + '/api/ipc', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: live.url }, body: JSON.stringify({ channel: 'get-settings' }) });
    assert.equal(rpc.status, 200); assert.equal((await rpc.json()).success, true);
    const denied = await fetch(live.url + '/api/ipc', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' }, body: '{}' }); assert.equal(denied.status, 403);
    const controller = new AbortController(); let deadline;
    try {
      const stream = await fetch(live.url + '/api/events', { signal: controller.signal, headers: { Origin: live.url } });
      assert.equal(stream.status, 200);
      const reader = stream.body.getReader(); await reader.read();
      for (const receivedBytes of [512, 1024]) {
        require('../main').eventBus.emit('download-progress', { index: 7, receivedBytes });
        const packet = await Promise.race([reader.read(), new Promise((_, reject) => { deadline = setTimeout(() => reject(Error('SSH SSE timeout')), 2000); })]);
        clearTimeout(deadline);
        const text = Buffer.from(packet.value).toString();
        assert(text.includes('download-progress') && text.includes('"receivedBytes":' + receivedBytes));
      }
      await assert.rejects(tunnel.start(options,trust.fingerprint),/先断开/);
      assert.equal(webApp.sseClients.size, 1, 'SSE must still be active before SSH disconnect');
      const ended = reader.read().then(packet => packet.done ? 'ended' : 'unexpected-data', () => 'errored');
      tunnel.stop(); assert(!tunnel.status().connected);
      const terminal = await Promise.race([ended, new Promise((_, reject) => { deadline = setTimeout(() => reject(Error('SSH disconnect did not terminate active SSE')), 2000); })]);
      clearTimeout(deadline); assert(['ended', 'errored'].includes(terminal));
      const closedBy = Date.now() + 2000;
      while (webApp.sseClients.size && Date.now() < closedBy) await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(webApp.sseClients.size, 0, 'SSH disconnect releases active Web SSE subscription without client abort');
      assert.equal(controller.signal.aborted, false);
    } finally { clearTimeout(deadline); controller.abort(); }
    await assert.rejects(tunnel.start({...options,password:'wrong'},trust.fingerprint),/认证失败/);
    allowForward=false;await assert.rejects(tunnel.start(options,trust.fingerprint),/Web 端口/);allowForward=true;
    const occupied=net.createServer();await new Promise(r=>occupied.listen(0,'127.0.0.1',r));
    try {await assert.rejects(tunnel.start({...options,localPort:occupied.address().port},trust.fingerprint),/占用/);}finally{occupied.close();}
    const pending = tunnel.start(options, trust.fingerprint);
    const cancelled = assert.rejects(pending, /连接已取消/);
    tunnel.stop(); await cancelled;
    assert.equal(tunnel.connecting, false); assert.equal(tunnel.listener, null); assert.equal(tunnel.connection, null);
    let acceptSocket;
    const accepted = new Promise(resolve => { acceptSocket = resolve; });
    const silent = net.createServer(socket => { socket.on('error', () => {}); socket.resume(); acceptSocket(socket); });
    await new Promise(resolve => silent.listen(0, '127.0.0.1', resolve));
    let stuckSocket;
    try {
      const handshake = tunnel.start({ ...options, port: silent.address().port }, trust.fingerprint);
      const stopped = assert.rejects(handshake, /连接已取消/);
      stuckSocket = await accepted;
      const socketClosed = new Promise(resolve => stuckSocket.once('close', resolve));
      tunnel.stop(); await stopped;
      let timeout;
      try { await Promise.race([socketClosed, new Promise((_, reject) => { timeout = setTimeout(() => reject(Error('cancelled SSH socket still open')), 2000); })]); }
      finally { clearTimeout(timeout); }
      assert.equal(tunnel.connecting, false); assert.equal(tunnel.connection, null);
    } finally { stuckSocket?.destroy(); await new Promise(resolve => silent.close(resolve)); }
    const resumed=await tunnel.start(options,trust.fingerprint);assert((await(await fetch(resumed.url)).text()).includes('appBrandName'));tunnel.stop();
    console.log('SSH_TUNNEL_OK',JSON.stringify({platform:process.platform,loopbackOnly:true,untrustedNoCredentials:true,changedKeyRejected:true,realHttp:true,deniedForward:true,portConflict:true,reconnect:true}));
  } finally { tunnel.stop(); }
})().catch(e=>{console.error(e);process.exitCode=1}).finally(async () => {
  tunnel?.stop();
  for (const client of connections) client.end();
  if (server?.address()) server.close();
  webApp?.server?.closeAllConnections();
  if (webApp) await webApp.stop();
}).finally(() => {
  const absolute = fs.realpathSync(profile); assert(path.dirname(absolute) === fs.realpathSync(os.tmpdir()) && path.basename(absolute).startsWith('biodl-ssh-web-'));
  fs.rmSync(absolute, { recursive: true, force: true });
});
