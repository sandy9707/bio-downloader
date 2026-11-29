'use strict';
// Classification only. A checkpoint name is not trusted content evidence: its
// original engine still validates it before resuming. Never append/truncate here.
function diagnoseRepairSize({actualSize,expectedSize,resumeEngine=null,currentEngine=null}){
 if(!Number.isSafeInteger(actualSize)||actualSize<0)throw Error('本地文件大小无效');
 const engines=['aria2','axel','native','curl'];
 if(resumeEngine!==null&&!engines.includes(resumeEngine))throw Error('未知断点引擎');
 if(expectedSize!==null&&expectedSize!==undefined&&(!Number.isSafeInteger(expectedSize)||expectedSize<=0))throw Error('官方文件大小无效');
 if(resumeEngine)return {action:currentEngine&&currentEngine!==resumeEngine?'use-original-engine':'resume-original-engine',engine:resumeEngine,reason:'checkpoint-must-be-validated',automaticMutation:false};
 if(expectedSize===null||expectedSize===undefined)return {action:'reference-required',automaticMutation:false};
 if(actualSize===0)return {action:'download-required',automaticMutation:false};
 if(actualSize===expectedSize)return {action:'verify-content',automaticMutation:false};
 return {action:actualSize<expectedSize?'diagnose-short-file':'diagnose-extra-bytes',actualSize,expectedSize,deltaBytes:expectedSize-actualSize,reason:actualSize<expectedSize?'missing-tail-or-internal-loss-not-proven':'extra-tail-or-wrong-object-not-proven',automaticMutation:false};
}
module.exports={diagnoseRepairSize};
