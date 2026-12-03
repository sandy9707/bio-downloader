(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.BioDownloadEnginePolicy = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const defaults = Object.freeze({ http: 'aria2', bio: 'inherit', ftp: 'aria2', sftp: 'aria2', ftps: 'curl' });
  const sourceIds = Object.freeze(['gsahuman', 'gsa', 'cncbmirror', 'ena', 'ncbi', 'aws', 'ddbj', 'geo', 'cngb', 'broad', 'zenodo', 'huggingface', 'unknown']);
  const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
  const plain = value => value && typeof value === 'object' && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
  function fail(message) { throw new Error('下载策略配置无效: ' + message); }
  function parse(value) { try { return new URL(value); } catch { return null; } }
  function classifySource(value) {
    const u = parse(value);
    if (!u || !['http:', 'https:', 'ftp:', 'sftp:', 'ftps:'].includes(u.protocol)) return 'unknown';
    const host = u.hostname, p = u.pathname;
    const within = domain => host === domain || host.endsWith('.' + domain);
    if (['download.cncb.ac.cn', 'download2.cncb.ac.cn', 'download.big.ac.cn'].includes(host)) {
      if (/^\/gsa-human\/HRA\d+\/HRR\d+\/[^/]+$/.test(p)) return 'gsahuman';
      if (/^\/gsa\d*\/CRA\d+\/CRR\d+\/[^/]+$/.test(p)) return 'gsa';
      return 'cncbmirror';
    }
    if (within('cncb.ac.cn') || within('big.ac.cn')) return 'cncbmirror';
    if (/^(?:sra-pub-run-odp|sra-pub-sars-cov2)\.s3(?:[.-][a-z0-9-]+)?\.amazonaws\.com$/.test(host) || (/^s3(?:[.-][a-z0-9-]+)?\.amazonaws\.com$/.test(host) && /^\/(?:sra-pub-run-odp|sra-pub-sars-cov2)\//.test(p))) return 'aws';
    if (within('ebi.ac.uk')) return 'ena';
    if (within('ncbi.nlm.nih.gov')) return p.startsWith('/geo/') ? 'geo' : 'ncbi';
    if (within('ddbj.nig.ac.jp')) return 'ddbj';
    if (within('cngb.org')) return 'cngb';
    if (within('singlecell.broadinstitute.org')) return 'broad';
    if (within('zenodo.org')) return 'zenodo';
    if (within('huggingface.co')) return 'huggingface';
    return 'unknown';
  }
  // Source labels are informational. Only this exact URL capability enables curl Range.
  function supportsCurlRange(value) {
    const u = parse(value);
    if (!u || typeof value !== 'string' || /[\\%\s]/.test(value) || /\/(?:\.|\.\.)(?:\/|$)/.test(value) || u.protocol !== 'https:' || u.username || u.password || u.port || u.search || u.hash) return false;
    if (!['download.cncb.ac.cn', 'download2.cncb.ac.cn'].includes(u.hostname)) return false;
    const src = classifySource(value);
    if (['gsa', 'gsahuman'].includes(src)) {
      return /^\/(?:gsa\d*\/CRA\d+\/CRR\d+|gsa-human\/HRA\d+\/HRR\d+)\/[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/.test(u.pathname);
    }
    if (src === 'cncbmirror') {
      return /^\/INSDC\d*\/(?:SRA|ENA|FASTQ|sra|ena|fastq)\/[A-Za-z0-9._/-]{1,254}[A-Za-z0-9._-]$/.test(u.pathname);
    }
    return false;
  }
  function normalizeCurlRangeSegments(value) {
    if (value === undefined || value === null || value === '' || value === 'auto') return 'auto';
    const n = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value.trim()) : value;
    if (!Number.isSafeInteger(n) || n < 1 || n > 24) fail('curl 分段并发必须为 auto 或 1–24 的整数');
    return n;
  }
  // Preserve the pre-schema3 protocol grouping, including its conservative bio guard.
  function protocolGroup(value) {
    const u = parse(value);
    if (!u || !['http:', 'https:', 'ftp:', 'sftp:', 'ftps:'].includes(u.protocol)) fail('不支持的 URL 协议');
    const protocol = u.protocol.slice(0, -1);
    if (['ftp', 'sftp', 'ftps'].includes(protocol)) return protocol;
    const bio = !u.username && !u.password && !u.port && !u.search &&
      ((u.hostname === 'ftp.sra.ebi.ac.uk' && /^\/vol1\/(fastq|srr|err|drr)\//.test(u.pathname)) ||
       ['ftp.ncbi.nlm.nih.gov', 'sra-download.ncbi.nlm.nih.gov', 'sra-pub-run-odp.s3.amazonaws.com', 'download.cncb.ac.cn', 'download2.cncb.ac.cn'].includes(u.hostname));
    return bio ? 'bio' : 'http';
  }
  function choices(group) { return ['ftp', 'sftp'].includes(group) ? ['aria2', 'curl'] : group === 'ftps' ? ['curl'] : group === 'bio' ? ['native', 'aria2', 'axel', 'inherit'] : ['native', 'aria2', 'axel']; }
  function validateMap(value, allowed, label) {
    if (value === undefined) return {};
    if (!plain(value)) fail(label + ' 必须是对象');
    for (const key of Object.keys(value)) if (!allowed.includes(key)) fail(label + ' 未知字段 ' + key);
    return value;
  }
  function migrateEngineSettings(settings = {}) {
    if (!plain(settings)) fail('settings 必须是对象');
    if (settings.downloadEngineSchema !== undefined && ![1, 2, 3].includes(settings.downloadEngineSchema)) fail('未知 schema');
    const old = validateMap(settings.nativeDownloadEngines, Object.keys(defaults), 'nativeDownloadEngines');
    const current = validateMap(settings.downloadEngines, Object.keys(defaults), 'downloadEngines');
    for (const map of [old, current]) for (const key of Object.keys(map)) if (!choices(key).includes(map[key])) fail(key + ' 不支持该引擎');
    // On disk the legacy map is the lossless value; downloadEngines is downgraded for old clients.
    const config = { ...defaults, ...current, ...old };
    const modes = validateMap(settings.downloadEngineModes, Object.keys(defaults), 'downloadEngineModes');
    const downloadEngineModes = {};
    for (const key of Object.keys(defaults)) {
      if (own(modes, key) && !['default', 'custom'].includes(modes[key])) fail('无效全局模式');
      downloadEngineModes[key] = modes[key] || (config[key] !== defaults[key] && config[key] !== 'inherit' ? 'custom' : 'default');
    }
    const input = validateMap(settings.sourceDownloadPolicies, sourceIds, 'sourceDownloadPolicies');
    const sourceDownloadPolicies = {};
    for (const id of sourceIds) {
      const p = own(input, id) ? input[id] : { mode: 'default' };
      validateMap(p, ['mode', 'engine', 'rangeTransport'], id);
      if (!plain(p) || !['default', 'custom', 'inherit'].includes(p.mode)) fail(id + ' 无效来源模式');
      if (p.mode !== 'custom') {
        if (own(p, 'engine') || own(p, 'rangeTransport')) fail(id + ' 非 custom 不应指定引擎');
        sourceDownloadPolicies[id] = { mode: p.mode }; continue;
      }
      if (!['native', 'aria2', 'axel'].includes(p.engine)) fail(id + ' 不支持该引擎');
      if (own(p, 'rangeTransport') && (p.engine !== 'native' || !['axios', 'curl-range'].includes(p.rangeTransport))) fail(id + ' 无效 Range transport');
      if (p.rangeTransport === 'curl-range' && !['gsa', 'gsahuman', 'cncbmirror'].includes(id)) fail(id + ' 不支持 curl Range');
      sourceDownloadPolicies[id] = { mode: 'custom', engine: p.engine, ...(own(p, 'rangeTransport') ? { rangeTransport: p.rangeTransport } : {}) };
    }
    const curlRangeSegments = normalizeCurlRangeSegments(settings.curlRangeSegments);
    // The compatibility projection belongs ONLY to the serialized form. Remove
    // it from normalized memory so a later get -> edit -> save cannot be shadowed
    // by a stale native map. storeEngineSettings writes it back losslessly.
    const { nativeDownloadEngines: compatibility, ...rest } = settings;
    return { ...rest, downloadEngineSchema: 3, downloadEngines: config, downloadEngineModes, sourceDownloadPolicies, curlRangeSegments };
  }
  function storeEngineSettings(settings = {}) {
    // Input is an in-memory settings object: its current protocol map wins over stale compatibility data.
    const migrated = migrateEngineSettings({ ...settings, nativeDownloadEngines: undefined });
    const engines = migrated.downloadEngines;
    return { ...migrated, nativeDownloadEngines: { ...engines }, downloadEngines: { ...engines, http: engines.http === 'native' ? 'aria2' : engines.http, bio: engines.bio === 'native' ? 'inherit' : engines.bio } };
  }
  function resolveDownloadPlan(file, settings = {}) {
    if (!file || typeof file.url !== 'string') fail('缺少 URL');
    const u = parse(file.url), group = protocolGroup(file.url), source = classifySource(file.url);
    const config = migrateEngineSettings(settings), policies = config.sourceDownloadPolicies, protocolOnly = ['ftp','sftp','ftps'].includes(group);
    const p = policies[source], globalGroup = group === 'bio' && config.downloadEngines.bio === 'inherit' ? 'http' : group;
    const oldEngine = config.downloadEngines[globalGroup];
    let engine = oldEngine, rangeTransport = null, selectedBy = 'protocol-default', explicit = false;
    if (file.engine !== undefined && file.engine !== null && file.engine !== '') {
      engine = file.engine; rangeTransport = file.rangeTransport; selectedBy = 'file'; explicit = true;
    } else if (file.rangeTransport !== undefined) fail('rangeTransport 必须与显式引擎同时指定');
    else if (!protocolOnly && p.mode === 'custom') { engine = p.engine; rangeTransport = p.rangeTransport; selectedBy = 'source-custom'; explicit = true; }
    else if (!protocolOnly && p.mode === 'inherit') { selectedBy = 'source-inherit'; explicit = true; }
    else if (config.downloadEngineModes[globalGroup] === 'custom' && oldEngine !== 'inherit') { selectedBy = 'protocol-custom'; explicit = true; }
    else if (!protocolOnly && supportsCurlRange(file.url)) { engine = 'native'; rangeTransport = 'curl-range'; selectedBy = 'source-default'; }
    if (!choices(group).filter(x => x !== 'inherit').includes(engine)) fail('该协议不支持所选下载器');
    if (rangeTransport != null && (!['axios', 'curl-range'].includes(rangeTransport) || engine !== 'native')) fail('无效 Range transport');
    if (rangeTransport === 'curl-range' && !supportsCurlRange(file.url)) fail('URL 不支持 curl Range');
    rangeTransport = engine === 'native' ? rangeTransport || 'axios' : null;
    const segmentMode = config.curlRangeSegments;
    const curlConnections = segmentMode === 'auto' ? 24 : segmentMode;
    return { engine, rangeTransport, source, protocol: u.protocol.slice(0,-1), group, selectedBy, reason: selectedBy, explicit,
      allowAutomaticRoute: !explicit && rangeTransport !== 'curl-range',
      connections: rangeTransport === 'curl-range' ? curlConnections : null,
      adaptiveSegments: rangeTransport === 'curl-range' ? segmentMode === 'auto' : false };
  }
  const labels = { gsahuman: 'GSA-Human', gsa: 'GSA', cncbmirror: 'CNCB 镜像', ena: 'EBI / ENA', ncbi: 'NCBI SRA', aws: 'AWS / SRA', ddbj: 'DDBJ', geo: 'NCBI / GEO', cngb: 'CNGB', broad: 'Broad', zenodo: 'Zenodo', huggingface: 'Hugging Face', unknown: '其他 HTTP 来源' };
  const sources = Object.freeze(sourceIds.map(id => Object.freeze({ id, label: labels[id], supportsCurl: ['gsa','gsahuman','cncbmirror'].includes(id), defaultSummary: ['gsa','gsahuman','cncbmirror'].includes(id) ? 'HTTPS 默认 BioDownloader（自研 curl 动态分段，最高 24 分段）；FTP 沿用协议设置' : '沿用现有协议下载引擎' })));
  const validateSourceDownloadPolicies = value => migrateEngineSettings({ sourceDownloadPolicies: value }).sourceDownloadPolicies;
  return { defaults, sourceIds, sources, classifySource, supportsCurlRange, normalizeCurlRangeSegments, protocolGroup, migrateEngineSettings, normalizeEngineSettings: migrateEngineSettings, validateSourceDownloadPolicies, storeEngineSettings, resolveDownloadPlan };
});
