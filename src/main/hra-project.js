'use strict';
const { load } = require('cheerio');
const { workbookRows } = require('./cncb-xlsx');
const { createCncbPage } = require('./cncb-source');

const SITE = 'https://ngdc.cncb.ac.cn/gsa-human/';
const ARCHIVE = 'https://download.cncb.ac.cn/gsa-human/';
const PAGE_SIZE = 500; // Single-page fetch for most HRAs (~350ms vs 10+ serial 20-row pages).
const MAX_ROWS = 20000;
const RUN = /^HRR\d{6,12}$/;
const MD5 = /^[a-f\d]{32}$/i;
const defaultPage = createCncbPage((url, config) => require('axios')({
  url, ...config, timeout:url.startsWith(ARCHIVE) ? 7000 : config.timeout
}));
const challenge = body => /SecurityCheck|Verifying your browser|captcha|verification_required/i.test(body);
// Inspect only denial envelopes, never arbitrary scientific rows or filenames.
function refusalCode(body, status, headers = {}) {
  if ([429,503].includes(Number(status))) return 'HRA_RATE_LIMITED';
  if ([401,403].includes(Number(status))) return 'HRA_DENIED';
  if (headers['cf-mitigated'] === 'challenge') return 'HRA_VERIFICATION_REQUIRED';
  if (Buffer.isBuffer(body)) body = body.toString('utf8');
  if (typeof body === 'string') {
    try { body = JSON.parse(body); }
    catch { return challenge(body) ? 'HRA_VERIFICATION_REQUIRED' : null; }
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  for (const envelope of [body, body.error, body.data]) {
    if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) continue;
    const code = refusalCode(null, envelope.status ?? envelope.statusCode ?? envelope.code);
    if (code) return code;
    const message = [envelope.message,envelope.msg,envelope.error,envelope.code].filter(x=>typeof x === 'string').join(' ');
    if (challenge(message)) return 'HRA_VERIFICATION_REQUIRED';
    if (/too many requests|rate.?limit/i.test(message)) return 'HRA_RATE_LIMITED';
    if (/access.?denied|forbidden|unauthori[sz]ed|permission.?denied|拒绝访问|无权访问/i.test(message)) return 'HRA_DENIED';
  }
  return null;
}
const clean = text => String(text ?? '').trim().replace(/\s+/g, ' ');
function failure(code, message) { return Object.assign(new Error(message), { code }); }
function checkFileName(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= 255 && name === name.trim() &&
    name !== '.' && name !== '..' && !/[\\/\x00-\x1f\x7f]/.test(name) && !/%(?:2f|5c|00)/i.test(name);
}
function document(html, isIndex = false) {
  // The download server appends its display script after the closed index HTML.
  const ending = isIndex ? /<\/pre>[\s\S]*?<\/html>/i : /<\/html>\s*$/i;
  if (typeof html !== 'string' || !ending.test(html)) throw failure('HRA_INCOMPLETE', 'GSA-Human 页面不完整');
  return load(html);
}

// Exact project access takes precedence over links elsewhere on a page (navigation,
// examples, abstracts and linked projects may mention other access policies).
function projectRecord(html, accession, projectUrl) {
  const $ = document(html);
  if ($('input#idacc').length !== 1 || $('input#idacc').val() !== accession) throw failure('HRA_ACCESS_UNKNOWN', '官网未确认该项目编号或访问状态');
  const label = $('b').filter((_, el) => /^(?:访问方式|Data Accessibility|Access(?: mode| type)?)[:：]?$/i.test(clean($(el).text())));
  const value = label.closest('.col-md-2').next();
  if (label.length !== 1 || value.length !== 1) throw failure('HRA_ACCESS_UNKNOWN', '官网未明确标记访问方式');
  const text = clean(value.clone().find('a').remove().end().text());
  if (/^(?:controlled access|controlled|受控访问)$/i.test(text)) {
    const applicationUrl = value.find('a[href]').toArray().map(a => {
      try { return new URL($(a).attr('href'), SITE).href; } catch { return null; }
    }).find(url => url === SITE + 'request/' + accession);
    return {access:'controlled', status:clean(value.text()), applicationUrl:applicationUrl || projectUrl};
  }
  if (!/^(?:open access|open|开放访问|公开访问)$/i.test(text)) throw failure('HRA_ACCESS_UNKNOWN', '项目访问方式未确认');
  const download = $('.panel,.panel-info').filter((_, el) => /^(?:数据下载|Data(?:set)? Download|Download Data)$/i.test(clean($(el).children('.panel-heading').text())));
  const published = download.find('a[href]').toArray().some(a => [ARCHIVE + accession, `ftp://download.big.ac.cn/gsa-human/${accession}`].includes(($(a).attr('href') || '').replace(/\/$/, '')));
  if (!published) throw failure('HRA_UNAVAILABLE', '项目标记为开放，但官网未开放数据下载入口');
  return {access:'open', status:'Open access', workbookUrl:publishedWorkbook($, accession)};
}

// The site's export action carries a server-issued path and access parameters. Read
// the actual control; never manufacture these inputs from an accession or Run ID.
function publishedWorkbook($, accession) {
  const anchor = $('#csvHumanFile_open');
  const path = /^downHumanExcel\('([^']+)'\);?$/.exec((anchor.attr('onclick') || '').trim())?.[1];
  if (!path || !path.endsWith(`/human/${accession}/${accession}.xlsx`) || /\.\.|[\\\x00-\x1f]/.test(path) || clean(anchor.text()) !== `${accession}.xlsx`) return null;
  const script = $('script').toArray().map(s => $(s).text()).find(s => s.includes('/gsa-human/file/exportExcelFile?fileName='));
  const study = /\bvar\s+study_id\s*=\s*'(\d+)'/.exec(script || '')?.[1];
  const flag = /\bvar\s+requestFlag\s*=\s*'(\d+)'/.exec(script || '')?.[1];
  if (!study || flag !== '0') return null;
  return `${SITE}file/exportExcelFile?` + new URLSearchParams({fileName:path, study_id:study, requestFlag:flag});
}

// This is the Browse page's filtered workbook for its “Available” tab, not a
// directory probe. An empty result (e.g. registration pending) cannot grant access.
function catalogueRecord(bytes, accession, projectUrl) {
  const rows = workbookRows(bytes, load).find(sheet => sheet[0]?.includes('Study') && sheet[0].includes('Access'));
  const column = name => rows?.[0]?.indexOf(name);
  if (rows?.length !== 2 || rows[1][column('Study')] !== accession) throw failure('HRA_ACCESS_UNKNOWN', '官方可获取项目表未返回唯一匹配编号，访问状态未知');
  const access = clean(rows[1][column('Access')]);
  if (/^Control(?:led)?$/i.test(access)) return {access:'controlled', status:'受控访问，请在官方项目页查看申请状态', applicationUrl:projectUrl};
  if (access !== 'Open') throw failure('HRA_ACCESS_UNKNOWN', '官方可获取项目表未确认访问方式');
  return {access:'open', status:'Open access'};
}

function fileUrl(raw, accession, run, name) {
  if (typeof raw !== 'string' || !/^(?:https|ftp):\/\//.test(raw) || /[\\?#\x00-\x1f]|\/(?:\.|%2e){1,2}(?:\/|$)|%2f|%5c/i.test(raw)) return null;
  try {
    const u = new URL(raw);
    if (u.username || u.password || u.port || !['download.cncb.ac.cn','download.big.ac.cn'].includes(u.hostname)) return null;
    const pathname = decodeURIComponent(u.pathname);
    if (/[\x00-\x1f\x7f]/.test(pathname)) return null;
    return pathname === `/gsa-human/${accession}/${run}/${name}` ? u.href : null;
  } catch { return null; }
}
function addUrl(file, raw, accession) {
  const url = fileUrl(raw, accession, file.run, file.name);
  if (url) file[url.startsWith('ftp:') ? 'ftpUrl' : 'httpsUrl'] ||= url;
}
function readRun(html, accession, run, files) {
  const $ = document(html), crumb = $('ol.breadcrumb');
  const project = crumb.find('a[href]').filter((_, el) => {
    try { return clean($(el).text()) === accession && new URL($(el).attr('href'), SITE).href === SITE + 'browse/' + accession; } catch { return false; }
  });
  const identityCells = $('th').filter((_, el) => /^(?:编号|Accession|数据集编号|Study accession)$/i.test(clean($(el).text())));
  const conflict = identityCells.toArray().some(el => {
    const expected = /^(?:编号|Accession)$/i.test(clean($(el).text())) ? run : accession;
    return clean($(el).next('td').text()) !== expected;
  });
  if (conflict || project.length !== 1 || clean(crumb.children('.active').text()) !== run) throw failure('HRA_IDENTITY', 'Run 页归属与项目或 Run 不符');
  const header = $('th').filter((_, el) => /^(?:文件名(?:称)?|(?:Archived )?File ?name)$/i.test(clean($(el).text())));
  if (header.length !== 1) throw failure('HRA_INCOMPLETE', '缺少唯一文件下载表');
  const cells = header.parent().children('th'), nameIndex = cells.index(header);
  const linkIndex = cells.toArray().findIndex(el => /^(?:下载|Download(?:s)?)$/i.test(clean($(el).text())));
  if (linkIndex < 0) throw failure('HRA_UNAVAILABLE', '该 Run 的官方文件表未开放下载');
  const seen = new Set();
  const table = header.closest('table');
  for (const tr of table.find('tr').toArray()) {
    if ($(tr).closest('table')[0] !== table[0]) continue;
    const row = $(tr).children('td');
    if (!row.length) continue;
    const name = row.eq(nameIndex).text().trim(), file = files.get(name);
    if (!file) throw failure('HRA_INCOMPLETE', 'Run 文件表与项目文件清单不一致');
    seen.add(name);
    for (const link of row.eq(linkIndex).find('a[href]').toArray()) addUrl(file, $(link).attr('href'), accession);
  }
  return seen.size === files.size;
}

// Exact association is checked separately for every column, including repeated
// “DownLoad Read file1” headings in this format. HRA006275's R2 column points at R1.
function applyWorkbook(bytes, accession, byRun) {
  const rows = workbookRows(bytes, load).find(sheet => sheet[0]?.includes('Run data file type') && sheet[0].includes('Read filename 1'));
  if (!rows) throw failure('HRA_INCOMPLETE', '工作簿缺少 Run 文件表');
  const h = rows[0];
  for (const r of rows.slice(1)) {
    const files = byRun.get(r[h.indexOf('Accession')]);
    if (!files) continue;
    for (let col = 0; col < h.length; col++) {
      if (!/^(Read|Index) filename \d+$/.test(h[col]) || !/^DownLoad (?:Read|Index) file\d+$/i.test(h[col+2])) continue;
      const file = files.get(r[col]);
      if (!file) continue;
      const raw = r[col+2];
      const exact = fileUrl(raw, accession, file.run, file.name);
      if (exact) addUrl(file, exact, accession);
      // Some exports repeat a sibling's URL, while the adjacent *named*
      // filename/MD5 cells are correct. Require independent Run-page evidence
      // for this file and an exact URL within this same Run before using the MD5.
      const namedDigest = exact || ((file.httpsUrl || file.ftpUrl) &&
        [...files.keys()].some(sibling => fileUrl(raw, accession, file.run, sibling)));
      if (namedDigest && MD5.test(r[col+1] || '')) {
        const digest=r[col+1].toLowerCase();
        if(file.md5Conflict || (file.md5 && file.md5!==digest)){delete file.md5;file.md5Conflict=true;}
        else file.md5=digest;
      }
    }
  }
}

function indexLinks(html, path) {
  const $ = document(html, true);
  if ($('h1').length !== 1 || clean($('h1').text()) !== 'Index of ' + path) throw failure('HRA_IDENTITY','下载目录与项目或 Run 不符');
  return $('pre a[href]').toArray().map(a => ({href:$(a).attr('href'), after:a.nextSibling?.type === 'text' ? a.nextSibling.data.split('\n')[0] : ''}));
}
function readManifest(text, accession, byRun) {
  // The official download service publishes absolute archive-relative paths in
  // md5sum.txt. Resolve each path on THAT service only, never on its FTP mirror.
  const prefix = `/${accession}/`, entries = new Map();
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim()) continue;
    const m = /^([\da-f]{32})\s+\*?(\/[^/]+\/[^/]+\/.+)$/i.exec(line);
    if (!m || !m[2].startsWith(prefix)) throw failure('HRA_INCOMPLETE', '官方 MD5 清单的路径或格式不匹配');
    const [,,run,name,...rest] = m[2].split('/');
    const file = !rest.length && byRun.get(run)?.get(name);
    if (!file) continue;
    const md5 = m[1].toLowerCase();
    const url = new URL(m[2].slice(1).split('/').map(encodeURIComponent).join('/'), ARCHIVE).href;
    const conflict = (entries.has(file) && entries.get(file).md5 !== md5) || (file.md5 && file.md5 !== md5);
    entries.set(file, {url, md5:conflict ? null : md5});
  }
  let conflicts = 0;
  for (const [file,entry] of entries) {
    addUrl(file, entry.url, accession);
    if (entry.md5) file.md5 = entry.md5;
    else { delete file.md5; conflicts++; }
  }
  return conflicts;
}

// Metadata enumeration never probes a file; availability is a separate user action.
async function queryHraProject(input, {page = defaultPage, signal, workbook, resolveFiles = false} = {}) {
  const accession = typeof input === 'string' ? input.trim().toUpperCase() : '';
  if (!/^HRA\d{6}$/.test(accession)) throw failure('HRA_INVALID_ACCESSION','请输入 HRA 加六位数字的项目编号');
  signal?.throwIfAborted();
  const projectUrl = SITE + 'browse/' + accession, warnings = new Set();
  const byRun = new Map();
  let complete = true, terminal;
  function stop(code) {
    byRun.clear();
    terminal ||= Object.assign(failure(code, (code === 'HRA_VERIFICATION_REQUIRED' ? '官网要求浏览器验证' : code === 'HRA_RATE_LIMITED' ? '官网限制查询或暂时不可用' : '官网拒绝访问') + '，本次自动查询已停止；请打开官方项目页核对，稍后重试'), {
      providerBlocked:true, access:'unknown', accession, files:[], runs:[], projectUrl, officialUrl:projectUrl, retryable:true
    });
    throw terminal;
  }
  function rethrowTerminal(error) {
    signal?.throwIfAborted();
    if (terminal || error.providerBlocked) throw terminal || error;
  }
  function warn(message) { warnings.add(message); }
  async function read(url, headers = {}, options = {}) {
    signal?.throwIfAborted();
    if (terminal) throw terminal;
    try {
      const body = await page(url, headers, {...options, signal});
      signal?.throwIfAborted();
      const refusal = refusalCode(body);
      if (refusal) stop(refusal);
      return body;
    } catch (error) {
      rethrowTerminal(error);
      const status = error?.response?.status;
      const refusal = refusalCode(error?.response?.data, status, error?.response?.headers) ||
        (['HRA_VERIFICATION_REQUIRED','HRA_DENIED','HRA_RATE_LIMITED'].includes(error.code) ? error.code : null) ||
        (/verification_required/.test(error?.message || '') ? 'HRA_VERIFICATION_REQUIRED' : null);
      if (refusal) stop(refusal);
      if (error?.code?.startsWith('HRA_')) throw error;
      if (status >= 300 && status < 400) throw failure('HRA_UNAVAILABLE','官方资源发生跳转，当前访问状态无法核实');
      if ([404,410].includes(status)) throw failure('HRA_NOT_FOUND','官网未找到该资源');
      throw failure('HRA_NETWORK','读取官方元数据失败，请检查网络后重试');
    }
  }
  // Fetch project access page AND page 1 (500 rows) concurrently to cut latency ~2-5x!
  const fetchAccess = async () => {
    try {
      return projectRecord(await read(projectUrl, {Referer:SITE+'browse/', Accept:'text/html'}), accession, projectUrl);
    } catch (error) {
      rethrowTerminal(error);
      if (error.code !== 'HRA_NETWORK') throw error;
      const bytes = await read(SITE+'file/downLoadFilterFiles', {'Content-Type':'application/x-www-form-urlencoded'}, {
        method:'POST',data:new URLSearchParams({accession,pageNo:'1'}).toString(),binary:true
      });
      try { return catalogueRecord(bytes, accession, projectUrl); }
      catch (cause) { if (cause.code?.startsWith('HRA_')) throw cause; throw failure('HRA_ACCESS_UNKNOWN','官方可获取项目表无法读取，访问状态未知'); }
    }
  };
  const fetchPage = async (pageNo) => {
    const params = new URLSearchParams({accession,pageNo:String(pageNo),pageSize:String(PAGE_SIZE)});
    const raw = await read(SITE+'ajaxb/runinstudy?'+params, {Referer:projectUrl});
    return typeof raw === 'string' ? JSON.parse(raw) : raw;
  };
  const [accessOutcome, page1Outcome] = await Promise.allSettled([fetchAccess(), fetchPage(1)]);
  if (accessOutcome.status === 'rejected') throw accessOutcome.reason;
  const record = accessOutcome.value;
  const result = {accession, access:record.access, status:record.status, projectUrl, files:[], partial:false, warnings:[]};
  if (record.access === 'controlled') return {...result, applicationUrl:record.applicationUrl};

  let total = null, count = 0, studyId = null;
  const consumePage = (p, pageNo) => {
    const effSize = Number.isSafeInteger(p?.pageSize) && p.pageSize > 0 ? p.pageSize : PAGE_SIZE;
    if (p?.accession !== accession || p.pageNo !== pageNo || !Number.isSafeInteger(p.totalCount) || p.totalCount < 0 || (total !== null && total !== p.totalCount) || !Array.isArray(p.runViews)) throw failure('HRA_INCOMPLETE','官网分页编号、项目或总数不匹配');
    total = p.totalCount;
    for (const r of p.runViews) {
      if (!RUN.test(r?.runAcc) || !checkFileName(r.runFileName) || (r.studyAcc != null && r.studyAcc !== accession) || (studyId !== null && r.studyId != null && r.studyId !== studyId)) throw failure('HRA_INCOMPLETE','项目分页含不匹配的 Run、项目或文件名');
      studyId ??= r.studyId ?? null;
      if (!byRun.has(r.runAcc)) byRun.set(r.runAcc, new Map());
      const files = byRun.get(r.runAcc);
      if (files.has(r.runFileName)) { complete = false; warn('分页存在重复文件行，已去重且无法确认完整性'); }
      else files.set(r.runFileName,{run:r.runAcc,name:r.runFileName,httpsUrl:null,ftpUrl:null});
    }
    count += p.runViews.length;
    return effSize;
  };
  try {
    if (page1Outcome.status === 'rejected') throw page1Outcome.reason;
    const effSize = consumePage(page1Outcome.value, 1);
    if (total > MAX_ROWS) throw failure('HRA_INCOMPLETE',`项目清单超过单次查询的 ${MAX_ROWS} 行上限`);
    if (count < total && effSize > 0) {
      const totalPages = Math.min(50, Math.ceil(total / effSize));
      const pageNums = [];
      for (let pn = 2; pn <= totalPages; pn++) pageNums.push(pn);
      let cursor = 0;
      const fetched = new Map();
      await Promise.all(Array.from({ length: Math.min(4, pageNums.length) }, async () => {
        while (cursor < pageNums.length) {
          const pn = pageNums[cursor++];
          fetched.set(pn, await fetchPage(pn));
        }
      }));
      for (const pn of pageNums) consumePage(fetched.get(pn), pn);
    }
  } catch (error) { rethrowTerminal(error); complete = false; warn(error.code?.startsWith('HRA_') ? error.message : '官网分页格式无法识别'); }
  if (!byRun.size) { complete = false; warn('官网未提供可核实的 Run 文件行'); }

  if (!resolveFiles) return {...result,
    files:[...byRun.values()].flatMap(m=>[...m.values()]).map(file=>({...file,
      fileKey:`${file.run}/${file.name}`,candidateState:'unresolved',needsSourceResolution:true,
      candidateSources:{https:null,ftp:null}})),
    metadataReference:{workbookUrl:record.workbookUrl || null},
    metadataComplete:complete, expectedFileCount:total, partial:!complete,
    warnings:[...warnings]};

  const metadataFiles = [...byRun.values()].flatMap(m=>[...m.values()]);
  let workbookBytes;
  if (metadataFiles.length && (workbook || record.workbookUrl)) {
    try { workbookBytes = workbook || await read(record.workbookUrl,{Referer:projectUrl},{binary:true}); applyWorkbook(workbookBytes,accession,byRun); }
    catch (error) { rethrowTerminal(error); warn('官方项目文件工作簿无法核实'); }
  }
  // The Run page is the primary, row-scoped publication of both protocols. A
  // challenge stops ALL routes for the entire query, revoking earlier candidates.
  for (const [run,files] of byRun) {
    if ([...files.values()].every(file => file.httpsUrl && file.ftpUrl)) continue;
    try {
      const html = await read(SITE+'browse/runDetail/'+run, {Referer:projectUrl, Accept:'text/html'});
      if (!readRun(html,accession,run,files)) { complete = false; warn('Run 文件表与项目文件行数不符'); }
    } catch (error) {
      rethrowTerminal(error); warn(`Run 下载页：${error.message}`);
      if (['HRA_IDENTITY','HRA_UNAVAILABLE'].includes(error.code)) { byRun.delete(run); complete = false; }
      if (error.code === 'HRA_INCOMPLETE') complete = false;
      if (error.code === 'HRA_NETWORK') break;
    }
  }
  // Re-associate named MD5 cells after Run evidence repairs a sibling URL in
  // legacy workbooks. Reuse bytes, never fetch the workbook twice.
  if (workbookBytes) { try { applyWorkbook(workbookBytes,accession,byRun); } catch { /* already warned above */ } }
  const expected = [...byRun.values()].flatMap(m=>[...m.values()]);
  // Use the archive's own manifest and exact byte counts even when every Run
  // page already supplied both links. Ordinary failure preserves those links;
  // explicit provider refusal revokes them and propagates the terminal error.
  if (expected.length) {
    const archiveUrl = ARCHIVE + accession + '/';
    try {
      let links = [];
      try {
        const listing = await read(archiveUrl, {Referer:projectUrl, Accept:'text/html'});
        links = indexLinks(listing, new URL(archiveUrl).pathname);
      } catch (error) {
        if (error.code !== 'HRA_NETWORK') throw error;
        warn('公开项目目录网络故障，改从已公布的 HTTPS 文件地址读取其父目录');
      }
      if (links.some(a => a.href === 'md5sum.txt')) {
        try {
          const manifest = await read(archiveUrl+'md5sum.txt', {Referer:archiveUrl, Accept:'text/plain'});
          const conflicts = readManifest(manifest, accession, byRun);
          if (conflicts) warn(`${conflicts} 个文件的官方 MD5 冲突，已省略`);
        } catch (error) { rethrowTerminal(error); warn(`项目 MD5 清单：${error.message}`); }
      }
      const dirs = new Set(links.map(a => a.href));
      for (const [run,files] of byRun) {
        // Sizes are optional metadata: do not visit every Run directory solely for bytes.
        if ([...files.values()].every(file => file.httpsUrl)) continue;
        const publishedFile = [...files.values()].find(file => file.httpsUrl)?.httpsUrl;
        const dir = dirs.has(run+'/') ? archiveUrl+run+'/' : publishedFile && new URL('.', publishedFile).href;
        if (!dir) continue;
        try {
          const listing = await read(dir, {Referer:archiveUrl, Accept:'text/html'});
          for (const {href,after} of indexLinks(listing, new URL(dir).pathname)) {
            if (href.includes('/') || !checkFileName(href)) continue;
            const name = decodeURIComponent(href), file = files.get(name);
            if (!file) continue;
            addUrl(file,new URL(href,dir).href,accession);
            const size = /^\s*\d{1,2}-[A-Za-z]{3}-\d{4}\s+\d{2}:\d{2}\s+(\d+)\s*$/.exec(after)?.[1];
            if (size && Number.isSafeInteger(Number(size))) file.size = Number(size);
          }
        } catch (error) { rethrowTerminal(error); warn(`Run 目录：${error.message}`); if (error.code === 'HRA_NETWORK') break; }
      }
    } catch (error) { rethrowTerminal(error); warn(`公开项目目录：${error.message}`); }
  }
  result.files = expected.map(file => ({...file, fileKey:`${file.run}/${file.name}`,
    candidateSources:{https:file.httpsUrl,ftp:file.ftpUrl}}));
  const missingSizes = result.files.filter(file => file.size === undefined).length;
  const missingDigests = result.files.filter(file => !file.md5).length;
  if (missingSizes || missingDigests) warn(`官方校验元数据缺失：精确大小 ${missingSizes} 个，MD5 ${missingDigests} 个`);
  const absent = expected.filter(f=>!f.httpsUrl && !f.ftpUrl).length, noHttps = expected.filter(f=>!f.httpsUrl).length, noFtp = expected.filter(f=>!f.ftpUrl).length;
  if (absent) warn(`${absent} 个文件没有可核实的下载地址`);
  if (noHttps || noFtp) warn(`缺少逐文件官方协议证据：HTTPS ${noHttps} 个，FTP ${noFtp} 个`);
  result.partial = !complete || Boolean(noHttps || noFtp);
  result.warnings = [...warnings];
  result.expectedFileCount = total;
  return result;
}
// Resolve a host-registered Run only when a source is explicitly checked. No
// directory guessing or protocol rewrite: both URLs must occur in the official row.
async function resolveHraRun({accession,run,files,signal}, {page=defaultPage}={}) {
  signal?.throwIfAborted();
  const url=SITE+'browse/runDetail/'+run;
  let html;
  try { html=await page(url,{Referer:SITE+'browse/'+accession,Accept:'text/html'},{signal}); }
  catch(error) {
    const code=refusalCode(error.response?.data,error.response?.status,error.response?.headers) || (/verification_required/.test(error.message||'')?'HRA_VERIFICATION_REQUIRED':null);
    if(code)throw Object.assign(failure(code,'官方来源拒绝或要求验证'),{providerBlocked:true});
    throw error;
  }
  signal?.throwIfAborted();
  const code=refusalCode(html);
  if(code)throw Object.assign(failure(code,'官方来源拒绝或要求验证'),{providerBlocked:true});
  const byName=new Map(files.map(file=>[file.name,{...file}]));
  if(!readRun(html,accession,run,byName))throw failure('HRA_INCOMPLETE','Run 文件表与已登记候选不完整匹配');
  return [...byName.values()];
}
async function readHraEnrichment({accession,metadataReference,signal}, {page=defaultPage}={}) {
  async function read(url,binary=false){
    signal?.throwIfAborted();
    try {
      const body=await page(url,{Referer:SITE+'browse/'+accession},{signal,binary});
      signal?.throwIfAborted();const code=refusalCode(body);
      if(code)throw Object.assign(failure(code,'官方校验元数据拒绝访问'),{providerBlocked:true});
      return body;
    } catch(error){
      signal?.throwIfAborted();
      const code=refusalCode(error.response?.data,error.response?.status,error.response?.headers) || (error.providerBlocked?error.code:null) || (/verification_required/.test(error.message||'')?'HRA_VERIFICATION_REQUIRED':null);
      if(code)throw Object.assign(failure(code,'官方校验元数据拒绝访问'),{providerBlocked:true});
      throw error;
    }
  }
  const workbookUrl=metadataReference?.workbookUrl;
  if(workbookUrl){
    const u=new URL(workbookUrl);
    if(u.origin!=='https://ngdc.cncb.ac.cn' || u.pathname!=='/gsa-human/file/exportExcelFile' || u.username || u.password || u.hash || !u.searchParams.get('fileName')?.endsWith(`/human/${accession}/${accession}.xlsx`) || u.searchParams.get('requestFlag')!=='0')throw failure('HRA_IDENTITY','官方工作簿引用不匹配');
    return {kind:'workbook',bytes:await read(workbookUrl,true)};
  }
  const root=ARCHIVE+accession+'/';
  const links=indexLinks(await read(root),new URL(root).pathname);
  if(!links.some(a=>a.href==='md5sum.txt'))throw failure('HRA_INCOMPLETE','官网未公布 MD5 清单');
  return {kind:'manifest',text:await read(root+'md5sum.txt')};
}
function applyHraEnrichment(metadata,accession,files){
  const byRun=new Map(), before=new Map();
  for(const file of files){if(!byRun.has(file.run))byRun.set(file.run,new Map());byRun.get(file.run).set(file.name,{...file});before.set(`${file.run}/${file.name}`,file.md5);}
  if(metadata.kind==='workbook')applyWorkbook(metadata.bytes,accession,byRun);
  else if(metadata.kind==='manifest')readManifest(metadata.text,accession,byRun);
  const result=[...byRun.values()].flatMap(m=>[...m.values()]);
  for(const file of result){const prior=before.get(`${file.run}/${file.name}`);if(file.md5Conflict || (prior && file.md5 && prior!==file.md5)){delete file.md5;file.md5Conflict=true;}}
  return result;
}
module.exports = { queryHraProject, resolveHraRun, readHraEnrichment, applyHraEnrichment, refusalCode, fileUrl };
