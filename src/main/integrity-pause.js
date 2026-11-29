'use strict';
// Preserve the original task's wake slot, but make internal repair aborts wake
// the same wait. Restore only our own slot; never overwrite a newer waiter.
function waitIntegrityResume(entry,signal){
 if(signal?.aborted)return Promise.reject(signal.reason||Object.assign(Error('Cancelled'),{code:'ABORT_ERR'}));
 return new Promise((resolve,reject)=>{
  const previous=entry.wake;let settled=false;
  function finish(error){if(settled)return;settled=true;signal?.removeEventListener('abort',abort);if(entry.wake===wake)entry.wake=previous;error?reject(error):resolve();}
  function wake(){finish();}
  function abort(){finish(signal.reason||Object.assign(Error('Cancelled'),{code:'ABORT_ERR'}));}
  entry.wake=wake;signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted)abort();
 });
}
module.exports={waitIntegrityResume};
