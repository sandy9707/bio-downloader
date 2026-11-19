document.addEventListener('DOMContentLoaded', () => {
  const versionField = document.getElementById('settingsAppVersion');
  if (!versionField || !window.__TAURI_INTERNALS__) return;
  const controls = document.createElement('div');
  controls.style.marginTop = '0.65rem';
  const button = (id, text) => {
    const element = document.createElement('button');
    Object.assign(element, { id, type: 'button', className: 'btn btn-secondary', textContent: text });
    controls.append(element);
    return element;
  };
  const check = button('checkStableUpdate', '检查更新');
  const install = button('installStableUpdate', '安装更新并重启');
  install.hidden = true;
  const message = document.createElement('div');
  message.setAttribute('role', 'status');
  controls.append(message);
  versionField.parentElement.after(controls);
  const invoke = window.__TAURI_INTERNALS__.invoke;
  let version;
  check.onclick = async () => {
    check.disabled = true;
    install.hidden = true;
    message.textContent = '正在检查稳定版本…';
    try {
      const update = await invoke('check_stable_update');
      version = update?.version;
      message.textContent = update ? `可更新至 ${version}。${update.notes || ''}` : '当前已是最新版本';
      install.hidden = !version;
    } catch (error) { message.textContent = String(error); }
    finally { check.disabled = false; }
  };
  install.onclick = async () => {
    if (!version) return;
    if ((typeof isDownloading !== 'undefined' && isDownloading) ||
        (typeof activeDownloads !== 'undefined' && activeDownloads.some(item => ['downloading','running','waiting'].includes(item.status)))) {
      message.textContent = '请先暂停正在进行的下载，再安装更新。';
      return;
    }
    install.disabled = true;
    check.disabled = true;
    message.textContent = '正在下载和验证安装包，完成后软件将重启…';
    try { await invoke('install_stable_update', { version }); }
    catch (error) { message.textContent = String(error); }
    finally { install.disabled = false; check.disabled = false; }
  };
});
