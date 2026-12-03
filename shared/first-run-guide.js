(() => {
  'use strict';
  const steps = [
    { title: '综合查询编号', text: '输入 BioProject / SRP / SRR / HRA / CRA / GSE / GPL / GSM 编号，点「查询编号」即可列出可下载文件。', image: 'project', alt: '综合查询页签中，高亮的编号输入框和右侧「查询编号」按钮。' },
    { title: '按来源加入队列', text: '勾选需要的 Run。在来源列点「校验整列」，再点该列的「加入队列」。', image: 'columns', alt: '勾选 Run 后，CNCB、SRA、EBI 三列底部各有自己的校验和入队按钮。' },
    { title: '直接输入 SRA 编号', text: '已有 Run 编号？切到「SRA」粘贴列表，多个编号用换行或空格隔开。', image: 'sra', alt: 'SRA 页签被选中，编号列表中填有示例 SRR390728。' }
  ];
  const storageKey = 'biodl.lite.guide.v1.seen';
  const dialog = document.getElementById('firstRunGuide');
  const trigger = document.getElementById('openFirstRunGuide');
  const next = document.getElementById('guideNext');
  const back = document.getElementById('guideBack');
  const skip = document.getElementById('guideSkip');
  let index = 0;
  let returnFocus = null;

  function render() {
    const step = steps[index];
    document.getElementById('guideStep').textContent = `${index + 1} / ${steps.length}`;
    document.getElementById('guideTitle').textContent = step.title;
    document.getElementById('guideInstruction').textContent = step.text;
    const image = document.getElementById('guideImage');
    image.src = `shared/guide/${step.image}.png`;
    image.alt = step.alt;
    back.hidden = index === 0;
    next.textContent = index === steps.length - 1 ? '完成' : '下一步';
  }

  function openGuide() {
    if (dialog.open) return;
    returnFocus = document.activeElement;
    index = 0;
    render();
    dialog.showModal();
    next.focus({ preventScroll: true });
  }
  function remember() {
    try { localStorage.setItem(storageKey, '1'); } catch (_) { /* Private window. */ }
  }
  function dismiss() {
    remember();
    dialog.close();
  }
  trigger.addEventListener('click', openGuide);
  skip.addEventListener('click', dismiss);
  dialog.addEventListener('cancel', remember);
  back.addEventListener('click', () => {
    if (index > 0) index--;
    render();
    if (back.hidden) next.focus();
  });
  next.addEventListener('click', () => {
    if (index === steps.length - 1) return dismiss();
    index++;
    render();
  });
  dialog.addEventListener('close', () => {
    try { localStorage.setItem(storageKey, '1'); } catch (_) { /* Private window. */ }
    const fallback = document.getElementById('bioProjectInput');
    const target = returnFocus?.isConnected && returnFocus !== document.body ? returnFocus : fallback;
    target?.focus({ preventScroll: true });
  });
  let seen = false;
  try { seen = localStorage.getItem(storageKey) === '1'; } catch (_) { /* Still offer the guide. */ }
  if (!seen) openGuide();
})();
