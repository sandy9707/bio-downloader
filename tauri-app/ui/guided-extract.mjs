const groups = [
  ['测序文件', /\.(?:fastq|fq|fasta|fa|fna|sra|bam|cram|sam|vcf|bcf)(?:\.gz)?$/i],
  ['压缩包', /\.(?:zip|gz|bgz|bz2|xz|tar|tgz|7z)$/i],
  ['表格和注释', /\.(?:tsv|csv|xlsx?|json|txt|gff3?|gtf|bed|mtx|h5|h5ad|rds)$/i],
  ['文档', /\.(?:pdf|docx?)$/i]
];
// Public file services with stable, ordinary download URLs. Never adopt arbitrary
// hosts discovered in HTML into the transfer engine's independent network path.
const fileHosts = new Set(['ftp.ncbi.nlm.nih.gov','www.ncbi.nlm.nih.gov','ftp.sra.ebi.ac.uk','ftp.ebi.ac.uk','ngdc.cncb.ac.cn','download.cncb.ac.cn','download.big.ac.cn','zenodo.org','www.ebi.ac.uk','sra-pub-run-odp.s3.amazonaws.com']);
export function fileItem(raw, base) {
  try {
    const u = new URL(raw, base || undefined);
    if (!['http:', 'https:'].includes(u.protocol) || !fileHosts.has(u.hostname) || u.port || u.username || u.password) return null;
    if ([...u.searchParams].some(([k,v]) => k !== 'download' || !['1','true'].includes(v))) return null;
    u.hash = '';
    const name = decodeURIComponent(u.pathname.split('/').pop());
    if (!name || /[\u0000-\u001f\u007f/\\]/.test(name)) return null;
    const group = groups.find(([,test]) => test.test(name));
    return group && {url:u.href, name, kind:group[0]};
  } catch { return null; }
}
export function extractFiles(text, base, doc = document) {
  if (text.length > 1024 * 1024) throw new Error('请将粘贴内容缩短到 1 MiB 以内');
  let links;
  if (/<[a-z!]/i.test(text)) {
    // Template contents stay inert. Do not attach nodes or use resolved hrefs
    // from the paste, which could incorporate an untrusted <base> element.
    const template = doc.createElement('template');
    template.innerHTML = text;
    links = Array.from(template.content.querySelectorAll('a[href],area[href]'), a => a.getAttribute('href'));
  } else links = text.trim().split(/\s+/);
  const found = new Map();
  for (const raw of links) {
    const item = fileItem(raw,base);
    if (item) found.set(item.url,item);
    if (found.size > 1000) throw new Error('结果超过 1000 项，请分批粘贴');
  }
  return [...found.values()];
}
export function mountGuidedExtraction({readPage, enqueue}) {
  const el = key => document.getElementById(`guided-${key}`);
  const selected = new Set();
  let items = [], generation = 0;
  const visible = () => items.filter(i => !el('kind').value || el('kind').value === i.kind);
  function updateCount() {
    el('add').disabled = !selected.size;
    el('add').textContent = `加入待下载队列（${selected.size}）`;
  }
  function render() {
    el('rows').replaceChildren();
    for (const i of visible()) {
      const label = document.createElement('label');
      const check = document.createElement('input');
      check.type = 'checkbox'; check.checked = selected.has(i.url);
      check.addEventListener('change', () => { if (check.checked) selected.add(i.url); else selected.delete(i.url); updateCount(); });
      label.append(check,`${i.name} · ${new URL(i.url).hostname}`);
      el('rows').append(label, document.createElement('br'));
    }
    updateCount();
  }
  function reset() {
    generation++; items = []; selected.clear(); el('results').hidden = true;
    el('status').textContent = ''; el('read').disabled = false;
  }
  for (const key of ['url','text']) el(key).addEventListener('input',reset);
  el('text').addEventListener('paste', event => {
    const html = event.clipboardData?.getData('text/html');
    const links = event.clipboardData?.getData('text/uri-list');
    if (!html && !links) return;
    event.preventDefault();
    const field = el('text');
    field.setRangeText(html || links, field.selectionStart, field.selectionEnd, 'end');
    reset();
  });
  el('kind').addEventListener('change',render);
  el('select').addEventListener('click', () => { for (const i of visible()) selected.add(i.url); render(); });
  el('read').addEventListener('click',async () => {
    reset(); const ticket = generation;
    el('read').disabled = true;
    const base = el('url').value.trim();
    try {
      let text = el('text').value.trim();
      if (!text && !base) throw new Error('请填写网页地址或粘贴内容');
      if (!text) { el('status').textContent = '正在读取公开网页…'; text = await readPage(base); }
      if (ticket !== generation) return;
      items = extractFiles(text,base);
      const kinds = [...new Set(items.map(i => i.kind))];
      el('kind').replaceChildren(new Option('全部类型',''), ...kinds.map(k => new Option(k,k)));
      el('results').hidden = !items.length;
      el('status').textContent = items.length ? `找到 ${items.length} 个公开文件，请选择。` : '未找到支持的文件。可粘贴 NCBI、EBI、GSA 或 Zenodo 的公开直链。';
      render();
    } catch (e) { if (ticket === generation) el('status').textContent = String(e.message || e); }
    finally { if (ticket === generation) el('read').disabled = false; }
  });
  el('add').addEventListener('click', () => {
    if (!selected.size) return;
    try { const count = enqueue([...selected]); selected.clear(); render(); el('status').textContent = `已加入 ${count} 项，重复文件自动跳过。`; }
    catch (e) { el('status').textContent = String(e.message || e); }
  });
}
