// Step-by-step usage guide dialog for BioDownloader Pro (mirrors Lite's top-right guide).

const STEPS = [
  {
    title: '综合查询编号',
    text: '输入 BioProject / SRP / SRR / HRA / CRA / GSE / GPL / GSM 编号，点「查询文件」即可列出全部可下载文件。',
    image: 'project',
    alt: '综合查询页签中，高亮的编号输入框和右侧查询按钮。'
  },
  {
    title: '按来源校验并加入队列',
    text: '勾选需要的 Run，点列上方「校验全部」核对大小与连通性，再点该列底部「加入清单」。',
    image: 'columns',
    alt: '勾选 Run 后，各来源列均有独立的校验与加入清单按钮。'
  },
  {
    title: 'SRA 与 EBI FASTQ 快捷查询',
    text: '已有 Run 编号？切到「SRA」直接查 .sra 原始归档，或切到「EBI FASTQ」批量查 .fastq.gz，多个编号用换行或空格隔开。',
    image: 'sra',
    alt: 'SRA 页签中输入 Run 编号列表并查询。'
  },
  {
    title: '多节点高速加速与云下载',
    text: '左侧开启「加速器」后，后台自动优选高速节点池并多节点并发分段提速；超大数据集可切到左侧「云下载」由云端代下并自动转存百度网盘。',
    image: 'project',
    alt: '在 BioDownloader Pro 中使用加速下载与云下载工作台。'
  }
];

export function mountFirstRunGuide() {
  const dialog = document.getElementById('firstRunGuide');
  const trigger = document.getElementById('open-first-run-guide');
  const next = document.getElementById('guideNext');
  const back = document.getElementById('guideBack');
  const skip = document.getElementById('guideSkip');
  if (!dialog || !trigger || !next || !back || !skip) return;

  let index = 0;
  let returnFocus = null;

  function render() {
    const step = STEPS[index];
    const stepEl = document.getElementById('guideStep');
    const titleEl = document.getElementById('guideTitle');
    const textEl = document.getElementById('guideInstruction');
    const imgEl = document.getElementById('guideImage');
    if (stepEl) stepEl.textContent = `${index + 1} / ${STEPS.length}`;
    if (titleEl) titleEl.textContent = step.title;
    if (textEl) textEl.textContent = step.text;
    if (imgEl) {
      imgEl.src = `shared/guide/${step.image}.png`;
      imgEl.alt = step.alt;
    }
    back.hidden = index === 0;
    next.textContent = index === STEPS.length - 1 ? '完成' : '下一步';
  }

  function openGuide() {
    if (dialog.open || typeof dialog.showModal !== 'function') return;
    returnFocus = document.activeElement;
    index = 0;
    render();
    dialog.showModal();
    next.focus({ preventScroll: true });
  }

  function dismiss() {
    if (dialog.open) dialog.close();
  }

  trigger.addEventListener('click', openGuide);
  skip.addEventListener('click', dismiss);
  back.addEventListener('click', () => {
    if (index > 0) index--;
    render();
    if (back.hidden) next.focus();
  });
  next.addEventListener('click', () => {
    if (index === STEPS.length - 1) return dismiss();
    index++;
    render();
  });
  dialog.addEventListener('close', () => {
    const target = returnFocus?.isConnected && returnFocus !== document.body ? returnFocus : trigger;
    target?.focus?.({ preventScroll: true });
  });
}
