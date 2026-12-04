// Step-by-step usage guide dialog for BioDownloader Pro (mirrors Lite's top-right guide).

const STEPS = [
  {
    title: '综合查询编号与示例快填',
    text: '在「综合查询」输入 BioProject / SRP / SRR / HRA / CRA / GSE / GPL / GSM 编号，或单击右上角「填入示例」（悬停可选其他编号），再点「查询文件」。',
    image: 'project',
    alt: '下载中心综合查询页签，包含示例快填按钮、查询文件按钮与默认格式选项。'
  },
  {
    title: '按来源校验并加入队列',
    text: '在多来源文件对照表中勾选需要的 Run，点列上方「校验全部」核对大小与连通性，再点该列底部「加入清单」或右下角「将已选加入清单」。',
    image: 'columns',
    alt: '多来源文件对照表，包含 AWS / SRA 与 EBI / ENA 列的校验全部和加入清单按钮。'
  },
  {
    title: 'SRA / EBI 快捷查询与多节点加速',
    text: '已有 Run 编号可直接切到「SRA」或「EBI FASTQ」批量输入；左下角「加速器」登录有流量后会自动开启并优选高速节点池。',
    image: 'sra',
    alt: 'SRA 快捷查询页面与左下角已开启并优选多节点的加速器状态栏。'
  },
  {
    title: '一键「优化连接」：使用场景与作用范围',
    text: '【使用场景】登录且有有效流量时会自动后台测速优选；遇下载变慢、晚高峰波动、切换网络或可用节点偏少时，点左下角「优化连接」即可重测并优先锁定 ≥5 个低延迟优选节点（≤550ms，不足自动补次选/保底节点）。【作用范围】仅作用于 BioDownloader Pro 自身的编号查询、文件核验与下载加速通道；不接管系统代理或其他应用、不消耗流量额度、不中断正在进行的下载任务（新连接自动采用新节点池）。',
    image: 'sra',
    alt: '左下角「优化连接」按钮及优选/次选/保底节点池状态栏。'
  },
  {
    title: '内置云下载工作台（转存百度网盘）',
    text: '超大数据集无需本机挂机，可切到左侧「云下载」，在「综合查询」输入编号并核验后直接由云端拉取并自动转存百度网盘。',
    image: 'cloud',
    alt: '内置云下载工作台，包含统一综合查询输入框、示例悬浮选择与核验下载按钮。'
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
