'use strict';
const fs = require('fs');
// Host-derived results only. Renderer supplies identity, never verification data.
async function verifyWithHistory({ manualMd5, store, liveView }, payload, notify) {
  const conflict = () => Object.assign(Error('MD5 校验结果未保存：文件或任务已变化，请刷新记录后重试'), { code:'MD5_HISTORY_CHANGED' });
  if (!payload || typeof payload.savePath !== 'string' || !payload.file?.url) throw conflict();
  const same = (a,b) => a.originalIndex === b.originalIndex && a.url === b.url && a.targetDir === b.targetDir && a.liveToken === b.liveToken && a.savePath === b.savePath;
  const history = store.read();
  const candidates = history.completed.filter(row => row.savePath === payload.savePath && row.url === payload.file.url && (!payload.transfer || ['originalIndex','url','targetDir','liveToken'].every(key => row[key] === payload.transfer[key])));
  if (candidates.length !== 1) throw conflict();
  const original = candidates[0];
  const fingerprint = () => {
    const stat = fs.statSync(payload.savePath, {bigint:true});
    if (!stat.isFile()) throw conflict();
    return [fs.realpathSync(payload.savePath),stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].map(String).join('|');
  };
  const before = fingerprint();
  // Authoritative task metadata prevents client-supplied MD5/reference injection.
  const result = await manualMd5.verify({id:payload.id,savePath:original.savePath,file:{...original.fileObj,...original,url:original.url}},notify);
  if (result.cancelled || !result.verification) return result;
  if (fingerprint() !== before) throw conflict();
  const current = store.read();
  const rows = current.completed.filter(row => same(row,original));
  if (rows.length !== 1) throw conflict();
  const {tailEvidence:_ignored,...verified} = result.verification;
  const verification = {...verified,...(rows[0].verification?.tailEvidence ? {tailEvidence:rows[0].verification.tailEvidence} : {})};
  const next = {...current,completed:current.completed.map(row => row === rows[0] ? {...row,verification} : row)};
  const commit = () => {
    if (fingerprint() !== before) throw conflict();
    return store.save(next,{expectedRevision:current.revision || null});
  };
  try {
    if (liveView) liveView.commitCompletedVerification(rows[0],verification,commit);
    else commit();
  } catch (error) {
    error.message = 'MD5 校验结果未保存：' + error.message;
    throw error;
  }
  return {...result,verification};
}
module.exports = {verifyWithHistory};
