export function mountLinuxWeb(root, invoke) {
  const field = name => root.querySelector(`[name="${name}"]`);
  const button = name => root.querySelector(`[data-ssh="${name}"]`);
  const status = root.querySelector('[role="status"]');
  if (!button('scan') || !status) return async () => {};
  let fingerprint = '', port = 0, busy = false;
  const target = () => ({host:field('host').value.trim(), username:field('username').value.trim(), port:Number(field('port').value), remote:Number(field('remote').value), local:Number(field('local').value)});
  function controls() {
    for (const input of root.querySelectorAll('input')) input.disabled = busy || !!port;
    button('scan').disabled = busy || !!port;
    button('connect').disabled = busy || !!port || !fingerprint;
    button('open').disabled = button('disconnect').disabled = busy || !port;
    button('refresh').disabled = busy;
  }
  root.addEventListener('input', () => {fingerprint=''; status.textContent='请重新获取主机指纹。'; controls();});
  async function act(action) {
    if (busy) return;
    busy=true; controls();
    try {
      if (action==='scan') {
        fingerprint=''; status.textContent='正在获取主机指纹…';
        fingerprint=(await invoke('linux_web_scan',{target:target()})).fingerprint;
        status.textContent=`服务器 Ed25519 指纹 ${fingerprint}。请与管理员提供的指纹核对，然后确认连接。`;
      } else if(action==='connect') {
        status.textContent='正在认证并建立转发…';
        port=await invoke('linux_web_connect',{target:target(),fingerprint});
        await invoke('linux_web_open');status.textContent=`已连接，系统浏览器已打开本机端口 ${port}。`;
      } else if(action==='refresh') {
        port=await invoke('linux_web_status');status.textContent=port?`已连接，本机端口 ${port}`:'尚未连接';
      } else if(action==='disconnect') {
        await invoke('linux_web_disconnect');port=0;fingerprint='';status.textContent='已断开 SSH 隧道。';
      } else if(action==='open') { await invoke('linux_web_open');status.textContent='已请求系统浏览器打开 Linux Web。'; }
    } catch(error) {status.textContent=String(error);}
    finally {busy=false; controls();}
  }
  for (const item of root.querySelectorAll('[data-ssh]')) item.addEventListener('click', () => void act(item.dataset.ssh));
  controls();return () => void act('refresh');
}
