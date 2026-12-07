/* BioDownloader Pro — Linux Headless Web Bridge (injected by Rust HTTP server) */
(() => {
  'use strict';
  if (window.__TAURI__ && window.__TAURI__.__biodlHeadlessBridge) return;

  const listeners = new Map();
  let eventSource = null;

  function ensureEventSource() {
    if (eventSource && eventSource.readyState !== 2) return eventSource;
    const es = new EventSource('/api/events');
    for (const name of [
      'transfer-snapshot',
      'pro-update-progress',
      'browser-enqueue',
      'acceleration-status-changed',
    ]) {
      es.addEventListener(name, ev => {
        let payload = null;
        try { payload = JSON.parse(ev.data); } catch { return; }
        const set = listeners.get(name);
        if (!set) return;
        for (const cb of [...set]) {
          try { cb({ event: name, payload }); } catch { /* isolate listener error */ }
        }
      });
    }
    eventSource = es;
    return es;
  }

  async function rawInvoke(command, args) {
    let response;
    try {
      response = await fetch('/api/invoke', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ command, args: args === undefined ? {} : args }),
      });
    } catch (_) {
      throw new Error('无法连接到 Linux 本地服务，请确认 biodl start 与 SSH 端口转发仍在运行');
    }
    if (response.status === 401) {
      window.location.reload();
      throw '会话令牌已失效，请重新解锁';
    }
    let body;
    try {
      body = await response.json();
    } catch (_) {
      throw `服务端返回无效响应（HTTP ${response.status}）`;
    }
    if (!body || body.ok !== true) {
      throw String((body && body.error) || `请求失败（HTTP ${response.status}）`);
    }
    if (body.sideEffect && typeof body.sideEffect.openUrl === 'string') {
      const target = body.sideEffect.openUrl;
      if (/^https?:\/\//i.test(target)) {
        window.open(target, '_blank', 'noopener,noreferrer');
      }
    }
    return body.result;
  }

  // Built-in safe server directory picker modal (backed by allowlisted headless_list_dir)
  function openServerDirModal() {
    return new Promise(resolve => {
      const overlay = document.createElement('div');
      overlay.style.cssText = 'position:fixed;inset:0;z-index:99999;background:rgba(15,23,42,.55);display:flex;align-items:center;justify-content:center;padding:16px;';
      const card = document.createElement('div');
      card.style.cssText = 'width:min(560px,96vw);max-height:82vh;display:flex;flex-direction:column;background:var(--surface,#fff);color:var(--ink,#1e293b);border:1px solid var(--border,#cbd5e1);border-radius:12px;box-shadow:0 24px 60px rgba(0,0,0,.28);overflow:hidden;font-family:inherit;';

      const header = document.createElement('div');
      header.style.cssText = 'padding:14px 18px;border-bottom:1px solid var(--border,#e2e8f0);display:flex;justify-content:space-between;align-items:center;font-weight:700;font-size:15px;';
      header.textContent = '选择服务器保存目录（仅限已授权根目录）';
      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.textContent = '×';
      closeBtn.style.cssText = 'border:none;background:transparent;font-size:20px;cursor:pointer;color:inherit;padding:0 6px;';
      header.appendChild(closeBtn);

      const body = document.createElement('div');
      body.style.cssText = 'padding:14px 18px;display:flex;flex-direction:column;gap:10px;overflow:auto;flex:1;';

      const inputRow = document.createElement('div');
      inputRow.style.cssText = 'display:flex;gap:8px;';
      const pathInput = document.createElement('input');
      pathInput.type = 'text';
      pathInput.placeholder = '输入已授权根目录下的绝对路径，或在下方点选…';
      pathInput.style.cssText = 'flex:1;padding:8px 10px;border:1px solid var(--border,#cbd5e1);border-radius:8px;font-size:13px;background:var(--bg,#fff);color:inherit;';
      const upBtn = document.createElement('button');
      upBtn.type = 'button';
      upBtn.textContent = '上级';
      upBtn.style.cssText = 'padding:8px 12px;border:1px solid var(--border,#cbd5e1);border-radius:8px;cursor:pointer;background:transparent;color:inherit;font-size:13px;';
      inputRow.append(pathInput, upBtn);

      const status = document.createElement('div');
      status.style.cssText = 'font-size:12px;color:var(--muted,#64748b);min-height:18px;';

      const list = document.createElement('div');
      list.style.cssText = 'border:1px solid var(--border,#e2e8f0);border-radius:8px;min-height:180px;max-height:300px;overflow:auto;padding:6px;display:flex;flex-direction:column;gap:4px;';

      const footer = document.createElement('div');
      footer.style.cssText = 'padding:12px 18px;border-top:1px solid var(--border,#e2e8f0);display:flex;justify-content:flex-end;gap:8px;';
      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.textContent = '取消';
      cancelBtn.style.cssText = 'padding:7px 14px;border:1px solid var(--border,#cbd5e1);border-radius:8px;background:transparent;color:inherit;cursor:pointer;';
      const okBtn = document.createElement('button');
      okBtn.type = 'button';
      okBtn.textContent = '选择此目录';
      okBtn.style.cssText = 'padding:7px 16px;border:none;border-radius:8px;background:#4f46e5;color:#fff;font-weight:600;cursor:pointer;';
      footer.append(cancelBtn, okBtn);

      body.append(inputRow, status, list);
      card.append(header, body, footer);
      overlay.appendChild(card);
      document.body.appendChild(overlay);

      let parentPath = null;
      const done = val => {
        document.removeEventListener('keydown', onKey);
        overlay.remove();
        resolve(val);
      };
      const onKey = e => { if (e.key === 'Escape') done(null); };
      document.addEventListener('keydown', onKey);
      closeBtn.onclick = () => done(null);
      cancelBtn.onclick = () => done(null);

      async function load(dirPath) {
        status.textContent = '正在读取目录…';
        status.style.color = 'var(--muted,#64748b)';
        try {
          const data = await rawInvoke('headless_list_dir', { path: dirPath || null });
          parentPath = data.parent || null;
          upBtn.disabled = !data.current;
          if (data.current) pathInput.value = data.current;
          list.innerHTML = '';
          const entries = Array.isArray(data.entries) ? data.entries : [];
          if (!entries.length) {
            const empty = document.createElement('div');
            empty.textContent = '该目录下暂无子文件夹（可直接点击「选择此目录」）';
            empty.style.cssText = 'padding:14px;font-size:13px;color:var(--muted,#64748b);text-align:center;';
            list.appendChild(empty);
          } else {
            for (const item of entries) {
              const row = document.createElement('button');
              row.type = 'button';
              row.textContent = '📁 ' + item.name;
              row.style.cssText = 'text-align:left;padding:7px 10px;border:none;border-radius:6px;background:transparent;color:inherit;cursor:pointer;font-size:13px;';
              row.onmouseenter = () => { row.style.background = 'rgba(79,70,229,.08)'; };
              row.onmouseleave = () => { row.style.background = 'transparent'; };
              row.onclick = () => load(item.path);
              list.appendChild(row);
            }
          }
          status.textContent = data.current
            ? '当前：' + data.current
            : '请选择一个已授权根目录（启动时可用 --browse-root 追加其他磁盘目录）';
        } catch (err) {
          status.textContent = String(err);
          status.style.color = '#dc2626';
        }
      }

      upBtn.onclick = () => load(parentPath);
      okBtn.onclick = async () => {
        const candidate = pathInput.value.trim();
        if (!candidate) {
          status.textContent = '请先选择或输入已授权目录路径';
          status.style.color = '#dc2626';
          return;
        }
        try {
          const valid = await rawInvoke('headless_validate_dir', { path: candidate });
          done(valid);
        } catch (err) {
          status.textContent = String(err);
          status.style.color = '#dc2626';
        }
      };

      load(null);
    });
  }

  async function openToolPathPrompt(kind) {
    const entered = window.prompt(`请输入服务器上 ${kind} 可执行文件的绝对路径（例如 /usr/bin/${kind === 'aria2' ? 'aria2c' : kind}）：`);
    if (!entered || !entered.trim()) return null;
    return rawInvoke('headless_authorize_tool', { kind, path: entered.trim() });
  }

  window.__TAURI__ = {
    __biodlHeadlessBridge: true,
    core: {
      async invoke(command, args) {
        if (command === 'choose_download_directory') {
          return openServerDirModal();
        }
        if (command === 'external_choose_tool') {
          return openToolPathPrompt((args && args.kind) || '');
        }
        return rawInvoke(command, args);
      },
    },
    event: {
      async listen(name, callback) {
        ensureEventSource();
        if (!listeners.has(name)) listeners.set(name, new Set());
        listeners.get(name).add(callback);
        let active = true;
        return () => {
          if (!active) return;
          active = false;
          const set = listeners.get(name);
          if (set) {
            set.delete(callback);
            if (set.size === 0) listeners.delete(name);
          }
          if (listeners.size === 0 && eventSource) {
            eventSource.close();
            eventSource = null;
          }
        };
      },
    },
  };
})();
