import { httpUrl } from './state.mjs';
// Keep source text in the input only; never cache it with task state or storage.
export function mountSourceAuthorization({ panel, form, input, cancel, label, current, allowed, invoke, sync, report }) {
  let binding = null, generation = 0, busy = false;
  const same = b => { const t = current(b?.key.id); return b && t && t.process_epoch === b.epoch && t.key.generation === b.key.generation && allowed(t); };
  function close() { generation++; binding = null; busy = false; input.value = ''; panel.hidden = true; input.disabled = false; }
  function open(task) {
    close();
    if (!allowed(task)) return;
    binding = { epoch:task.process_epoch, key:{...task.key} };
    label.textContent = `为 ${task.name} 重新提供原下载链接（不会自动启动）`;
    panel.hidden = false; input.focus();
  }
  function reconcile() { if (binding && !same(binding)) close(); }
  async function submit(event) {
    event.preventDefault();
    if (busy || !same(binding)) { if (!busy) close(); return; }
    if (!httpUrl(input.value) || input.value.length > 8192 || /[\x00-\x20]/.test(input.value)) { report('请输入不含账号密码的原始 HTTP(S) 链接，不要更换地址或修改参数。', true); return; }
    const b = binding, ticket = generation;
    busy = true; input.disabled = true;
    try {
      const call = invoke('reauthorize_transfer_source', { request:{ key:{...b.key}, url:input.value } });
      input.value = '';
      await call;
      if (ticket !== generation) return;
      if (!same(b)) { close(); return; }
      close();
      await sync(); // Only native snapshots may clear needs_authorization.
      const task = current(b.key.id);
      if (task?.process_epoch === b.epoch && task.key.generation === b.key.generation) report('原来源已重新提供；未启动下载。请确认任务状态后显式点击恢复。', false);
    } catch {
      if (ticket !== generation) return;
      close(); report('来源授权未确认：链接必须与原始来源完全一致。原文件保留，请同步任务确认后重试。', true);
      await sync();
    } finally { if (ticket === generation) { busy = false; input.disabled = false; } }
  }
  form.addEventListener('submit', submit);
  cancel.addEventListener('click', close);
  close();
  return { open, close, reconcile };
}
