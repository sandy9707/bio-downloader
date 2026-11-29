'use strict';
const assert = require('node:assert/strict');
const { createLiteIdentitySession } = require('../src/main/lite-identity-session');
(async () => {
 for (const [input, expected, message] of [
  ['IDENTITY_REJECTED','IDENTITY_REJECTED','账号或密码不正确，请核对后重试'],
  ['IDENTITY_TIMEOUT','IDENTITY_TIMEOUT','登录请求超时，请检查网络后重试'],
  ['ECONNRESET','IDENTITY_UNAVAILABLE','登录服务暂不可用，请稍后重试']
 ]) {
  const session = createLiteIdentitySession({login:async()=>{throw Object.assign(Error('private upstream details'),{code:input});},fetchEntitlement:async()=>({})});
  await assert.rejects(session.signIn({username:'fixture'}), error => error.code === expected && error.message === message);
  assert.equal(session.snapshot().authenticated,false);
 }
 console.log('PASS safe login error classification: rejection, timeout, unavailable');
})().catch(error=>{console.error(error);process.exitCode=1;});
