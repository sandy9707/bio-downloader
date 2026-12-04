(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.BioDownloadSources = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const sources = [
    { id:'bioproject', label:'综合查询', project:true, example:'PRJNA727404', exampleText:'PRJNA727404（8 个 Run）', placeholder:'支持 PRJNA / PRJEB / PRJDB / SRP / SRR / ERR / GSE 编号或直链，多个用空格或换行分隔' },
    { id:'sra_raw', label:'SRA', example:'SRR390728', exampleText:'SRR390728', placeholder:'每行一个，例如 SRR390728 / CRR' },
    { id:'ebi_raw', label:'EBI', example:'ERR164407', exampleText:'ERR164407', placeholder:'每行一个，例如 ERR164407' },
    { id:'geo_suppl', label:'GEO', example:'GSE13575', exampleText:'GSE13575', placeholder:'每行一个，例如 GSE13575、GPL570 或 GSM461177' },
    { id:'links', label:'直链下载', example:'https://raw.githubusercontent.com/sandy9707/bio-downloader/main/README.md', exampleText:'项目 README.md', placeholder:'每行一个完整 HTTP(S) 下载链接' },
    { id:'other', label:'其他数据源', children:['zenodo','huggingface','ftp','sftp'] }
  ];
  const unifiedExampleRegions = Object.freeze([
    {
      title: '国际测序库 INSDC · 美 / 欧 / 日',
      groups: [
        {
          sub: '美国 NCBI（SRA）',
          items: [
            { id:'PRJNA727404', tag:'BioProject', level:0, desc:'NCBI 项目（8 个 Run）' },
            { id:'SRP318499', tag:'SRP', level:0, desc:'同级 Study 编号' },
            { id:'SRR14424777', tag:'SRR', level:1, tagClass:'tag-child', desc:'子编号（单文件 / 反查项目）' }
          ]
        },
        {
          sub: '欧洲 ENA（EBI）',
          items: [
            { id:'PRJEB1787', tag:'BioProject', level:0, desc:'ENA 项目编号' },
            { id:'ERP001736', tag:'ERP', level:0, desc:'同级 Study 编号' },
            { id:'ERR164407', tag:'ERR', level:1, tagClass:'tag-child', desc:'子编号（FASTQ / 反查项目）' }
          ]
        },
        {
          sub: '日本 DDBJ',
          items: [
            { id:'PRJDB4000', tag:'BioProject', level:0, desc:'DDBJ 项目编号' },
            { id:'DRP003079', tag:'DRP', level:0, desc:'同级 Study 编号' },
            { id:'DRR037768', tag:'DRR', level:1, tagClass:'tag-child', desc:'子编号（Run / 反查项目）' }
          ]
        }
      ]
    },
    {
      title: '中国数据库 CNCB · GSA-Human / GSA',
      groups: [
        {
          sub: '',
          items: [
            { id:'HRA006275', tag:'HRA', level:0, tagClass:'tag-cn', desc:'GSA-Human 人类测序项目（22 个 HRR）' },
            { id:'HRR1476867', tag:'HRR', level:1, tagClass:'tag-child', desc:'HRA 子编号（可反查 HRA006275）' },
            { id:'CRA002390', tag:'CRA', level:0, tagClass:'tag-cn', desc:'GSA 测序项目（12 个 CRR）' },
            { id:'CRR119890', tag:'CRR', level:1, tagClass:'tag-child', desc:'CRA 子编号（可反查 CRA002390）' }
          ]
        }
      ]
    },
    {
      title: '基因表达数据库 NCBI GEO',
      groups: [
        {
          sub: '',
          items: [
            { id:'GSE13575', tag:'GSE', level:0, tagClass:'tag-geo', desc:'GEO 系列（Matrix + 补充文件）' },
            { id:'GSM341578', tag:'GSM', level:1, tagClass:'tag-child', desc:'GSE 样本子编号（可反查 GSE13575）' },
            { id:'GPL570', tag:'GPL', level:0, tagClass:'tag-geo', desc:'同级平台注释（Annot + Table）' }
          ]
        }
      ]
    }
  ]);
  const unifiedExamples = Object.freeze([
    { id:'PRJNA727404', tag:'BioProject', desc:'NCBI 项目（8 个 Run）' },
    { id:'SRP318499', tag:'SRP', desc:'SRA Study 编号' },
    { id:'SRR14424777', tag:'SRR', desc:'NCBI 单个 Run' },
    { id:'ERR164407', tag:'ERR', desc:'ENA 欧洲库 Run' },
    { id:'DRR037768', tag:'DRR', desc:'DDBJ 日本库 Run' },
    { id:'HRA006275', tag:'HRA', desc:'CNCB GSA-Human 项目（含 HRR）' },
    { id:'HRR1476867', tag:'HRR', desc:'CNCB GSA-Human 子编号' },
    { id:'CRA002390', tag:'CRA', desc:'CNCB GSA 国内项目' },
    { id:'CRR119890', tag:'CRR', desc:'CNCB GSA 国内 Run' },
    { id:'GSE13575', tag:'GSE', desc:'GEO 系列（Matrix + 补充文件）' },
    { id:'GSM341578', tag:'GSM', desc:'GEO 样本（可反查所属 GSE）' },
    { id:'GPL570', tag:'GPL', desc:'GEO 平台（Annot + Table）' }
  ]);
  const sourceExampleMenus = Object.freeze({
    bioproject: unifiedExamples,
    sra_raw: Object.freeze([
      { id:'SRR390728', tag:'SRR', desc:'默认 · NCBI SRA Run' },
      { id:'ERR164407', tag:'ERR', desc:'ENA 欧洲库 Run' },
      { id:'DRR000001', tag:'DRR', desc:'DDBJ 日本库 Run' },
      { id:'CRR077958', tag:'CRR', desc:'CNCB GSA 国内 Run' }
    ]),
    ebi_raw: Object.freeze([
      { id:'ERR164407', tag:'ERR', desc:'默认 · ENA 单端 FASTQ' },
      { id:'SRR390728', tag:'SRR', desc:'NCBI 双端 FASTQ' },
      { id:'DRR000001', tag:'DRR', desc:'DDBJ 双端 FASTQ' },
      { id:'CRR077958', tag:'CRR', desc:'CNCB GSA FASTQ' }
    ]),
    geo_suppl: Object.freeze([
      { id:'GSE13575', tag:'GSE', desc:'默认 · Series Matrix + 补充文件' },
      { id:'GSM461177', tag:'GSM', desc:'Sample 样本补充 + 关联 SRA' },
      { id:'GPL570', tag:'GPL', desc:'Platform 注释 + Table 数据表' }
    ])
  });
  const cloudUnifiedExamples = Object.freeze([
    { id:'PRJNA727404', tag:'BioProject', desc:'NCBI 项目（8 个 Run）' },
    { id:'SRP318499', tag:'SRP', desc:'SRA Study 编号' },
    { id:'SRR390728', tag:'SRR', desc:'单个 SRA Run' },
    { id:'ERR164407', tag:'ERR', desc:'EBI FASTQ Run' },
    { id:'DRR000001', tag:'DRR', desc:'DDBJ FASTQ Run' },
    { id:'GSE13575', tag:'GSE', desc:'GEO 系列补充文件' }
  ]);
  const extras = [
    { id:'zenodo', label:'Zenodo', example:'10.5281/zenodo.22080384', exampleText:'10.5281/zenodo.22080384（约 12 KB）', placeholder:'每行一个 Record ID、DOI 或链接' },
    { id:'huggingface', label:'Hugging Face', example:'lhoestq/demo1', exampleText:'lhoestq/demo1（小型示例）', placeholder:'每行一个，例如 lhoestq/demo1' },
    { id:'ftp', label:'FTP 资源', example:'ftp://ftp.ncbi.nlm.nih.gov/geo/series/GSE13nnn/GSE13575/suppl/GSE13575_RAW.tar', exampleText:'NCBI FTP 补充数据示例', placeholder:'每行一个 FTP 下载链接，支持 ftp://[user:pass@]host[:port]/path' },
    { id:'sftp', label:'SFTP 传输', example:'sftp://demo:password@test.rebex.net/readme.txt', exampleText:'公网 SFTP 测试文件示例', placeholder:'每行一个 SFTP 下载链接，格式: sftp://[user:pass@]host[:port]/path' }
  ];
  const all = [...sources.filter(s => s.id !== 'other'), ...extras];
  const byId = Object.fromEntries(all.map(s => [s.id, s]));
  const accessionTypes = new Set(['bioproject','sra_raw','ena_raw','ebi_raw','geo_suppl']);
  const aliases = { ena_raw:'ebi_raw' };

  function canonicalType(type) {
    return aliases[type] || type;
  }

  function normalizeValue(type, raw) {
    let value = String(raw || '').trim();
    if (accessionTypes.has(type)) return value.toUpperCase().replace(/\s+/g, '');
    if (type === 'zenodo') {
      const match = value.match(/(?:zenodo\.|records\/)(\d{4,})/i);
      return match ? match[1] : value;
    }
    if (type === 'huggingface') {
      const match = value.match(/(?:huggingface\.co\/datasets\/)?([\w.-]+\/[\w.-]+)/i);
      return match ? match[1].replace(/\/$/, '') : value;
    }
    return value;
  }
  function normalizeList(type, raw) {
    const separator = accessionTypes.has(type) ? /[\s,，;；]+/ : /[\r\n]+/;
    return [...new Set(String(raw || '').split(separator).map(v => normalizeValue(type, v)).filter(Boolean))];
  }
  function applyRuns(textarea, runs) {
    const normalized = normalizeList('sra_raw', Array.isArray(runs) ? runs.join('\n') : runs);
    if (textarea) textarea.value = normalized.join('\n');
    return normalized;
  }
  function renderPrimaryButtons(onclickName, className) {
    return sources.map((s, i) => `<button class="${className}${i === 0 ? ' active' : ''}" data-type="${s.id}" data-download-type="${s.id}" onclick="${onclickName}('${s.id}',this)">${s.label}</button>`).join('');
  }
  // The resolver's input tab and discovery attempts describe the query. The
  // selected URL is the evidence for the provider of this particular file.
  const providerLabels = Object.freeze({ aws: 'AWS / SRA', cncb: 'CNCB / GSA', ena: 'EBI / ENA', cngb: 'CNGB', ncbi: 'NCBI', geo: 'NCBI / GEO', zenodo: 'Zenodo', huggingface: 'Hugging Face', broad: 'Broad', unknown: '未知' });
  function actualProvider(row) {
    let url;
    try { url = new URL(row?.url || row?.fileObj?.url); } catch { return 'unknown'; }
    if (!['https:', 'http:', 'ftp:', 'sftp:'].includes(url.protocol)) return 'unknown';
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    const within = domain => host === domain || host.endsWith('.' + domain);
    const bucket = /^(?:sra-pub-run-odp|sra-pub-sars-cov2)\.s3(?:[.-][a-z0-9-]+)?\.amazonaws\.com$/;
    if (bucket.test(host) || (/^s3(?:[.-][a-z0-9-]+)?\.amazonaws\.com$/.test(host) && /^\/(sra-pub-run-odp|sra-pub-sars-cov2)\//.test(url.pathname))) return 'aws';
    if (within('cncb.ac.cn') || within('big.ac.cn')) return 'cncb';
    if (within('cngb.org')) return 'cngb';
    if (within('ebi.ac.uk')) return 'ena';
    if (within('ncbi.nlm.nih.gov')) return url.pathname.startsWith('/geo/') ? 'geo' : 'ncbi';
    if (within('zenodo.org')) return 'zenodo';
    if (within('huggingface.co')) return 'huggingface';
    if (within('singlecell.broadinstitute.org')) return 'broad';
    return 'unknown';
  }
  return { sources, extras, all, byId, unifiedExamples, unifiedExampleRegions, sourceExampleMenus, cloudUnifiedExamples, accessionTypes, aliases, canonicalType, normalizeValue, normalizeList, applyRuns, renderPrimaryButtons, actualProvider, providerLabels };
});
