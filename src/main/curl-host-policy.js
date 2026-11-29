'use strict';
const path = require('node:path');
const fs = require('node:fs');
const { pipeline } = require('node:stream/promises');
const { Writable } = require('node:stream');
const { createGunzip } = require('node:zlib');
function fail(code, message) { return Object.assign(new Error(message), { code }); }
// Resolve in the host, never allow a worker to silently execute an unknown PATH curl.
function requireCurlBinary(candidate, probe) {
  const binary = candidate?.path;
  if (typeof binary !== 'string' || !path.isAbsolute(binary)) throw fail('CURL_BINARY_REQUIRED', 'BioDownloader curl 分段需要可用的 curl 绝对路径，请检查下载工具设置');
  const result = probe(binary);
  const output = `${result.stdout || ''}\n${result.stderr || ''}`;
  const protocols = /^Protocols:\s*(.*)$/im.exec(output)?.[1].toLowerCase().split(/\s+/) || [];
  if (result.status !== 0 || !/^curl\s+\d+/im.test(output) || !protocols.includes('https') || !protocols.includes('http') || !/^Features:.*\bSSL\b/im.test(output)) {
    throw fail('CURL_CAPABILITY_REQUIRED', '当前 curl 缺少可验证的 HTTP/HTTPS TLS 能力，已停止分段下载');
  }
  return binary;
}
async function verifyCurlGzip(filename, checkControl, outputBudget = 1024 ** 4) {
  const before = await fs.promises.stat(filename, { bigint: true });
  let output = 0, controlError;
  const check = async () => {
    try { await checkControl(); } catch (error) { controlError = error; throw error; }
  };
  await check();
  try {
    await pipeline(fs.createReadStream(filename), createGunzip(), new Writable({write(chunk, _encoding, done) {
      Promise.resolve().then(check).then(() => {
        output += chunk.length;
        if (output > outputBudget) throw fail('GZIP_BUDGET', 'gzip 全流校验超过预算，未确认完成');
      }).then(()=>done(),done);
    }}));
  } catch(error) {
    // Control/lease failures and filesystem errors are not corrupt gzip data.
    if (controlError) throw controlError;
    if (!['Z_DATA_ERROR', 'Z_BUF_ERROR'].includes(error.code)) throw error;
    throw Object.assign(fail('GZIP_INVALID', 'gzip 全流校验失败，原文件已保留，未确认完成'),{cause:error});
  }
  await checkControl();
  const after = await fs.promises.stat(filename, { bigint:true });
  if (['dev','ino','size','mtimeNs','ctimeNs'].some(k=>before[k]!==after[k])) throw fail('DATA_CHANGED','gzip 校验期间文件变化，未确认完成');
  return {gzipVerified:true,gzipOutputBytes:output};
}
module.exports = { requireCurlBinary, verifyCurlGzip };
