import { httpUrl, safeUnsigned } from './state.mjs';
export const newProbe = () => ({ busy:null, serial:0, stopped:new Set(), message:'' });
export const batchOf = draft => draft.id.split(':')[0];
export function probeReason(state, draft) {
  if (state.busy) return '正在核验一个来源，请等待返回';
  if (state.stopped.has(batchOf(draft))) return '本批查询已因拒绝或验证要求停止；请重新显式查询';
  const source=draft.sources[draft.sourceIndex], url=httpUrl(source?.url);
  if (draft.access !== 'public') return '只有明确公开来源可以核验';
  if (!url || url.hash || !['http','https'].includes(String(source.protocol).toLowerCase())) return '仅支持无凭据、无片段的 HTTP(S) 来源';
  if (draft.size != null && (!safeUnsigned(draft.size) || draft.size===0)) return '来源大小超出安全范围或为零';
  return '';
}
export function beginProbe(state,draft,queryGeneration) {
  const reason=probeReason(state,draft); if(reason) throw new Error(reason);
  if(!safeUnsigned(queryGeneration)) throw new Error('查询代次无效');
  const source=draft.sources[draft.sourceIndex],serial=state.serial+1;
  const capture={draftId:draft.id,batch:batchOf(draft),index:draft.sourceIndex,url:source.url,protocol:source.protocol,selectionRevision:draft.selectionRevision||0,queryGeneration,sourceIdentity:`${draft.id}:${draft.sourceIndex}:${serial}`};
  return {state:{...state,serial,busy:capture,message:'正在核验单个来源的响应头…'},request:{queryGeneration,sourceIdentity:capture.sourceIdentity,url:source.url,access:draft.access,expectedSize:draft.size??null},capture};
}
export function finishProbe(state,drafts,capture,result,queryGeneration,error='') {
  if(state.busy?.sourceIdentity!==capture.sourceIdentity) return {state,drafts};
  const next={...state,busy:null};
  if(queryGeneration!==capture.queryGeneration && !result?.stopQuery) return {state:next,drafts};
  if(error) return {state:{...next,message:`来源核验失败：${error}`},drafts};
  if(result?.queryGeneration!==capture.queryGeneration || result?.sourceIdentity!==capture.sourceIdentity || result.pending!==false || typeof result.available!=='boolean' || typeof result.stopQuery!=='boolean' || (result.observedSize!==null && !safeUnsigned(result.observedSize))) return {state:{...next,message:'核验回执不匹配或数值不安全，未修改候选'},drafts};
  // Refusal belongs to the whole query batch even if the user switched source while waiting.
  if(result.stopQuery) {
    const stopped=new Set(state.stopped);stopped.add(capture.batch);
    return {state:{...next,stopped,message:`本批来源已停止：${result.error||'需要验证或授权'}${result.httpStatus?`（HTTP ${result.httpStatus}）`:''}。请重新显式查询；不会取消已提交的传输。`},drafts:drafts.map(d=>batchOf(d)===capture.batch?{...d,access:'unknown',selected:false,sources:d.sources.map(s=>({...s,available:false,pending:false}))}:d)};
  }
  const draft=drafts.find(d=>d.id===capture.draftId),source=draft?.sources[capture.index];
  if(!draft || draft.sourceIndex!==capture.index || (draft.selectionRevision||0)!==capture.selectionRevision || source?.url!==capture.url || source?.protocol!==capture.protocol) return {state:{...next,message:'来源已切换，旧核验结果已丢弃'},drafts};
  const available=result.available && result.access==='public' && !result.error;
  return {state:{...next,message:available?'✅ 所选来源响应头核验通过，可直接点击下方按钮开始下载。':`来源不可提交：${result.error||result.access}${result.httpStatus?`（HTTP ${result.httpStatus}）`:''}`},drafts:drafts.map(d=>d.id!==capture.draftId?d:{...d,selected:available?d.selected:false,sources:d.sources.map((s,i)=>i===capture.index?{...s,available,pending:false,headerVerified:available,probeError:result.error||null,httpStatus:result.httpStatus??null,observedSize:result.observedSize??s.observedSize}:s)})};
}
