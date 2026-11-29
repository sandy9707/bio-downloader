const { invoke: tauriInvoke } = window.__TAURI_INTERNALS__;
function normalizeBridgeError(cause) {
  if (cause instanceof Error) return cause;
  // Rust currently rejects a message string. Do not stringify opaque objects,
  // which can contain credentials/config; retain only explicit message/code.
  const message = typeof cause === 'string' ? cause : typeof cause?.message === 'string' ? cause.message : '';
  const error = new Error(message || '本地服务请求失败');
  if (typeof cause?.code === 'string') error.code = cause.code;
  return error;
}
async function invoke(command, payload) {
  try { return await tauriInvoke(command, payload); }
  catch (cause) { throw normalizeBridgeError(cause); }
}
// Capability only: keep the original desktop API identity and authorization path.
window.__BIODL_NATIVE_HISTORY_RECOVERY__ = true;
const listeners = new Map();
let historyWrites = Promise.resolve();
let closing = false;
let revision;
let historyGeneration = 0;
let needsRead = false;
function historyCall(channel,payload) {
  const reading = channel === 'get-transfers-history';
  const generation = historyGeneration;
  const operation = historyWrites.then(async () => {
    if (!reading && generation !== historyGeneration) throw Object.assign(Error('传输快照已更新'),{code:'TRANSFER_HISTORY_SUPERSEDED'});
    if (!reading && (needsRead || revision === undefined)) throw Object.assign(Error('请重新读取传输记录'),{code:'TRANSFER_HISTORY_CONFLICT'});
    try {
      const value = await invoke('core_call',{channel:reading ? channel : 'save-transfers-history',payload:reading ? null : {...payload,expectedRevision:revision}});
      revision = value?.revision ?? null;
      if (reading) {historyGeneration++; needsRead=false;}
      return value;
    } catch (cause) {
      const error = cause instanceof Error ? cause : Error(String(cause));
      if (/传输记录已更新|另一进程保存/.test(error.message)) {needsRead=true;error.code='TRANSFER_HISTORY_CONFLICT';}
      throw error;
    }
  });
  historyWrites = operation.catch(()=>{});
  return operation;
}
const ipcRenderer = {
  invoke(channel, payload) {
    const rpc = () => invoke('core_call', {channel, payload:payload ?? null});
    if (['get-transfers-history','save-transfers-history','flush-transfers-history'].includes(channel)) return historyCall(channel,payload);
    return rpc();
  },
  send(channel,payload) { return this.invoke(channel,payload); },
  sendSync(channel,payload) { return this.invoke(channel,payload); },
  removeAllListeners(channel) { listeners.delete(channel); },
  on(channel,fn) { (listeners.get(channel) || listeners.set(channel,[]).get(channel)).push(fn); },
};
window.__TAURI__.event.listen('core-event',({payload}) => {for(const fn of listeners.get(payload.event)||[]) fn({},payload.data);});
window.__TAURI__.event.listen('save-before-close', async () => {
 if(closing)return;
 closing=true;
 try { await historyWrites; if (typeof transfersReady !== 'undefined' && transfersReady && !transferEvidenceProtected && !transferHistoryConflict && !needsRead && typeof transferSnapshot === 'function') { const snapshot = transferSnapshot(); if (JSON.stringify(snapshot) !== lastTransferSnapshot) await ipcRenderer.invoke('save-transfers-history',snapshot); } await invoke('finish_close'); }
 catch(error){closing=false;alert('无法保存传输队列，请重试：'+error.message);}
});
