/* Shared presentation only: no authentication, payment, download or consent state writes. */
(() => {
  'use strict';
  document.documentElement.dataset.product = 'lite';
  const header = document.querySelector('[data-site-header]');
  const page = document.body.dataset.sitePage;
  const links = [['home', '/', '首页'], ['download', '/downloads/lite/download.html', '下载与教程'], ['updates', '/downloads/lite/updates.html', '更新日志'], ['cases', '/downloads/lite/cases/', '下载案例'], ['user', '/downloads/lite/user.html', '用户中心']];
  if (header) {
    header.innerHTML = `<a class="bd-skip" href="#site-main">跳到主要内容</a>
      <header class="bd-header"><div class="bd-header__inner">
        <a class="bd-brand" href="/" aria-label="BioDownloader Lite 首页"><img src="/downloads/lite/brand/mark-32.webp" srcset="/downloads/lite/brand/mark-64.webp 2x, /downloads/lite/brand/mark-96.webp 3x" alt="" width="30" height="30"><span>BioDownloader</span><span class="bd-brand-badge">LITE</span></a>
        <button class="bd-menu-toggle" type="button" aria-controls="bd-site-nav" aria-expanded="false">菜单</button>
        <nav class="bd-nav" id="bd-site-nav" aria-label="官网导航">${links.map(([key, href, label]) => `<a href="${href}"${page === key ? ' aria-current="page"' : ''}>${label}</a>`).join('')}</nav>
      </div></header>`;
    const toggle = header.querySelector('button');
    const nav = header.querySelector('nav');
    function close() { nav.classList.remove('is-open'); toggle.setAttribute('aria-expanded', 'false'); }
    toggle.addEventListener('click', () => {
      const open = nav.classList.toggle('is-open');
      toggle.setAttribute('aria-expanded', String(open));
    });
    header.addEventListener('keydown', event => {
      if (event.key === 'Escape' && nav.classList.contains('is-open')) { close(); toggle.focus(); }
    });
    document.addEventListener('click', event => { if (!header.contains(event.target)) close(); });
    nav.addEventListener('click', event => { if (event.target.closest('a')) close(); });
    matchMedia('(min-width: 701px)').addEventListener('change', close);
  }
  const footer = document.querySelector('[data-site-footer]');
  if (footer) footer.innerHTML = `<footer class="bd-footer"><div class="bd-footer__inner"><p>© 2026 BioDownloader Lite · 生信数据下载工具</p><nav aria-label="页脚导航"><a href="/downloads/lite/download.html">下载与教程</a><a href="/downloads/lite/updates.html">更新日志</a><a href="/downloads/lite/user.html">用户中心</a><a href="/downloads/lite/user.html?tab=cloud">云下载工作台</a></nav></div></footer>`;

  document.querySelectorAll('.bd-download pre').forEach((pre, index) => {
    const actions = document.createElement('div');
    actions.className = 'bd-code-actions';
    const feedback = document.createElement('span');
    feedback.className = 'bd-code-feedback'; feedback.setAttribute('role', 'status');
    const copy = document.createElement('button'); copy.type = 'button'; copy.className = 'bd-code-copy';
    copy.textContent = '复制命令'; copy.setAttribute('aria-label', `复制第 ${index + 1} 段命令`);
    copy.addEventListener('click', async () => {
      try {
        // Read on click: the Linux version command may have been updated by its original API request.
        const text = pre.textContent;
        if (navigator.clipboard && window.isSecureContext) await navigator.clipboard.writeText(text);
        else {
          const field = document.createElement('textarea'); field.value = text; field.readOnly = true;
          field.style.position = 'fixed'; field.style.opacity = '0'; document.body.appendChild(field); field.select();
          const copied = document.execCommand('copy'); field.remove(); copy.focus();
          if (!copied) throw new Error('Clipboard unavailable');
        }
        feedback.textContent = '已复制';
      } catch (_) { feedback.textContent = '复制失败，请选中命令后手动复制'; }
      clearTimeout(copy.feedbackTimer);
      copy.feedbackTimer = setTimeout(() => { feedback.textContent = ''; }, 3000);
    });
    actions.append(feedback, copy); pre.after(actions);
  });

  // Mark the account subsection without changing switchView or its business behavior.
  const pageTitle = document.getElementById('pageTitle');
  if (pageTitle) {
    document.querySelectorAll('.sidebar-menu i, .card-icon i').forEach(icon => icon.setAttribute('aria-hidden', 'true'));
    const accountLinks = [...document.querySelectorAll('.sidebar-menu a[onclick]')];
    const sectionNames = {home:'首页', cloud:'云下载', shop:'商店', account:'我的账号', wallet:'我的钱包', invite:'邀请注册', settings:'设置'};
    const markSection = () => accountLinks.forEach(link => {
      const match = link.getAttribute('onclick').match(/switchView\('([^']+)'\)/);
      const active = Boolean(match && sectionNames[match[1]] === pageTitle.textContent);
      link.classList.toggle('active', active);
      if (active) link.setAttribute('aria-current', 'page'); else link.removeAttribute('aria-current');
    });
    new MutationObserver(markSection).observe(pageTitle, {childList:true, subtree:true, characterData:true});
    markSection();
  }
  // A link to a Linux/Windows subsection must reveal its existing tutorial tab first.
  function revealGuideAnchor() {
    if (page !== 'download' || !location.hash) return;
    let id; try { id = decodeURIComponent(location.hash.slice(1)); } catch (_) { return; }
    const target = document.getElementById(id);
    const panel = target && target.closest('.tab-pane');
    if (!panel || !window.jQuery) return;
    const trigger = [...document.querySelectorAll('#tutorialTabs a')].find(a => a.getAttribute('href') === '#' + panel.id);
    if (!trigger) return;
    const reveal = () => target.scrollIntoView({block:'start', behavior:'instant'});
    if (panel.classList.contains('active')) reveal();
    else { window.jQuery(trigger).one('shown.bs.tab', reveal).tab('show'); }
  }
  window.addEventListener('hashchange', revealGuideAnchor);
  revealGuideAnchor();
})();
