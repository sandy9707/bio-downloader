'use strict';
// Offline HRA fixtures fail closed even if an accidental default transport catches
// its own error. Verify at process exit, not only at the point of connection.
const net=require('node:net'),tls=require('node:tls');
let attempts=0;
function deny(){attempts++;throw new Error('OFFLINE_HRA_TEST_NETWORK_FORBIDDEN');}
net.Socket.prototype.connect=deny;
net.connect=deny;net.createConnection=deny;tls.connect=deny;
if(typeof globalThis.fetch==='function')globalThis.fetch=deny;
process.on('exit',()=>{if(attempts){console.error(`OFFLINE_HRA_NETWORK_GUARD_FAILED: ${attempts} attempted connections`);process.exitCode=1;}else console.log('OFFLINE_HRA_NETWORK_GUARD_OK: 0 attempted connections');});
