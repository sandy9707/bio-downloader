'use strict';
const ORIGIN = 'https://ngdc.cncb.ac.cn';
const challenge = text => /SecurityCheck|Verifying your browser|captcha/i.test(text);
function officialFile(link, run) {
  try {
    const u = new URL(link);
    return u.protocol === 'https:' && u.hostname === 'download2.cncb.ac.cn' &&
      !u.port && !u.username && !u.password && !u.search && !u.hash &&
      new RegExp(`^/INSDC\\d*/SRA/[^/]+/[^/]+/${run}//?${run}(?:\\.sra)?$`).test(u.pathname);
  } catch (_) { return false; }
}
function createCncbPage(get, { now = Date.now, store } = {}) {
  // Metadata requests are serialized; no parallel connection fan-out at CNCB.
  let lane = Promise.resolve(), cooldownUntil = 0, limitedStatus, retryAfter, storeError;
  const limitedError = () => Object.assign(new Error('CNCB 请求冷却中，请稍后重试'), { response: { status: limitedStatus, headers: { 'retry-after': retryAfter } } });
  function page(url, headers = {}, requestOptions = {}) {
    const request = lane.then(async () => {
      requestOptions.signal?.throwIfAborted();
      if (storeError) throw storeError;
      if (store) {
        try { cooldownUntil = Math.max(cooldownUntil, store.read('discovery')); }
        catch (error) { storeError = error; throw error; }
      }
      if (now() < cooldownUntil) {
        limitedStatus ||= 429;
        throw limitedError();
      }
      try {
      const head = requestOptions.method === 'HEAD';
      const response = await get(url, { headers, signal: requestOptions.signal, proxy: false,
        timeout: head ? Math.min(2500, requestOptions.timeout || 2500) : 20000,
        maxRedirects: 0, maxContentLength: 4 * 1024 * 1024, responseType: requestOptions.binary ? 'arraybuffer' : 'text',
        ...(head ? { decompress: false } : {}),
        ...(requestOptions.method ? { method: requestOptions.method, data: requestOptions.data } : {}) });
      if (response.status !== undefined && response.status !== 200) throw Object.assign(new Error('CNCB HTTP ' + response.status), { response });
      if (response.headers?.['cf-mitigated'] === 'challenge') {
        throw Object.assign(new Error('CNCB metadata verification_required'), { response });
      }
      if (head) return { status: response.status, headers: response.headers };
      if (requestOptions.binary) { const data = Buffer.from(response.data); if (challenge(data.toString('utf8', 0, 4096))) throw new Error('CNCB metadata verification_required'); return data; }
       if (typeof response.data !== 'string') throw Object.assign(new Error('CNCB 返回非 HTML 响应'), { response });
      return response.data;
      } catch (error) {
        if ([429, 503].includes(error.response?.status)) {
          limitedStatus = error.response.status; retryAfter = error.response.headers?.['retry-after'];
          cooldownUntil = require('./retry-after').retryAfterDeadline(retryAfter, now());
          if (store) {
            try { cooldownUntil = Math.max(cooldownUntil, store.extend('discovery', cooldownUntil)); }
            catch (failure) { storeError = failure; throw failure; }
          }
        }
        throw error;
      }
    });
    lane = request.catch(() => {}); return request;
  }
  return page;
}
function officialNativeFile(link, run) {
  try { const u=new URL(link); return u.protocol==='https:' && u.hostname==='download.cncb.ac.cn' && !u.port && !u.username && !u.password && !u.search && !u.hash && new RegExp(`^/gsa\\d*/CRA\\d+/${run}/${run}[^/]*\\.(?:fastq|fq)\\.gz$`).test(u.pathname); } catch (_) { return false; }
}
function cncbLinks(html, base, load) {
  const $=load(html), urls=[];
  $('a[href]').each((_i,n)=>{try{urls.push(new URL($(n).attr('href'), $('base[href]').attr('href') ? new URL($('base[href]').attr('href'),base) : `${ORIGIN}/gsa/`).href);}catch(_){}});
  return [...new Set(urls)];
}
function createCncbNative(page, load) {
  async function metadata(cra, projectHtml) {
    const url = `${ORIGIN}/gsa/browse/${cra}`;
    const html = projectHtml ?? await page(url, { Referer: `${ORIGIN}/gsa/browse/`, Accept: 'text/html' });
    if(challenge(html))throw new Error('CNCB verification_required');
    const $=load(html), form=$('form[name="download"]');
    if(form.find('[name="dlAcession"]').attr('value')!==cra || form.find('[name="type"]').attr('value')!=='3' || !/\/gsa\/file\/exportExcelFile/.test(html))throw new Error('CNCB official metadata export not confirmed');
    const endpoint = `${ORIGIN}/gsa/file/exportExcelFile`;
    const params = new URLSearchParams({ type: '3', dlAcession: cra }).toString();
    let exportUrl = `${endpoint}?${params}`, method = 'GET', data;
    try {
      data = await page(exportUrl, { Referer: url }, { binary: true });
    } catch (error) {
      if (error.response?.status !== 405) throw error;
      exportUrl = endpoint;
      method = 'POST';
      data = await page(endpoint, { Referer: url, 'Content-Type': 'application/x-www-form-urlencoded' }, { method, data: params, binary: true });
    }
    return { rows: require('./cncb-xlsx').parseCncbWorkbook(data, load, cra), html,
      evidence: [{ url, state: 'read' }, { url: exportUrl, state: 'read', method, accession: cra }] };
  }
  async function resolve(accession) {
    if(/^CRR\d+$/.test(accession)) { const result=await discover(accession); if(result.state!=='official_file_link')throw new Error('CNCB Run metadata not confirmed: '+result.state); return {accession,runs:[accession],count:1,complete:true,metadataSource:'cncb',evidence:result.evidence}; }
    let cras=[];
    if(/^CRA\d+$/.test(accession))cras=[accession];
    else {
      const url=`${ORIGIN}/bioproject/browse/${accession}`, html=await page(url);
      if(challenge(html))throw new Error('CNCB verification_required');
      // Only the official project page may establish the CRA association.
      cras=cncbLinks(html,url,load).filter(u=>new URL(u).origin===ORIGIN).map(u=>/^\/gsa\/browse\/(CRA\d+)$/.exec(new URL(u).pathname)?.[1]).filter(Boolean);
      cras=[...new Set(cras)];
      const declared=/\bGSA\s*\(\s*(\d+)\s*\)/.exec(load(html).text());
      if(!declared || Number(declared[1])!==cras.length || !cras.length || cras.length>8)throw new Error('CNCB project CRA collection not confirmed (count/pagination)');
    }
    const evidence=[],runs=[];
    for(const cra of cras){const m=await metadata(cra);if(/^PRJCA/.test(accession)&&m.rows.some(r=>r.project!==accession))throw new Error('CNCB project metadata mismatch');runs.push(...m.rows.map(r=>r.run));evidence.push(...m.evidence);}
    if(new Set(runs).size!==runs.length)throw new Error('CNCB duplicate Run across metadata');
    return {accession,runs,count:runs.length,complete:true,metadataSource:'cncb',evidence};
  }
  async function discover(run) {
    const search=`${ORIGIN}/gsa/search?searchTerm=${run}`,html=await page(search);
    if(challenge(html))return {state:'verification_required',evidence:[{url:search,state:'read'}]};
    const links = cncbLinks(html, search, load);
    const runPath = new RegExp(`^/gsa/browse/CRA\\d+/${run}$`);
    const exactRunLink = link => link.startsWith(ORIGIN + '/') && runPath.test(link.slice(ORIGIN.length));
    let details = links.filter(exactRunLink), referer = search, projectHtml;
    // An exact Run search may display its experiment and only its first ten Runs.
    // Follow the single published CRA link, then require the actual Run link there.
    if (!details.length && load(html)('#search[data-db="GSA"]').attr('data-tip') === run) {
      const projects = links.filter(link => link.startsWith(ORIGIN + '/') && /^\/gsa\/browse\/CRA\d+$/.test(link.slice(ORIGIN.length)));
      if (projects.length === 1) {
        referer = projects[0];
        projectHtml = await page(referer, { Referer: search, Accept: 'text/html' });
        if (challenge(projectHtml)) return { state: 'verification_required' };
        details = cncbLinks(projectHtml, referer, load).filter(link => link === `${referer}/${run}`);
      }
    }
    if (details.length !== 1) return { state: details.length ? 'ambiguous_details' : 'no_exact_run_link' };
    const detail = details[0], body = await page(detail, { Referer: referer, Accept: 'text/html' });
    if (challenge(body)) return { state: 'verification_required' };
    const cra = /\/browse\/(CRA\d+)\//.exec(detail)[1], m = await metadata(cra, projectHtml), row = m.rows.find(r => r.run === run);
    if(!row || row.format.toLowerCase()!=='fastq')return {state:'no_official_file_link',evidence:m.evidence};
    const urls=cncbLinks(body,detail,load).filter(u=>officialNativeFile(u,run));
    const files=row.files.map(f=>({...f,url:urls.find(u=>new URL(u).pathname===new URL(f.metadataUrl).pathname),source:'cncb',manifestProvenance:'cncb-official-manifest'}));
    // An R1/R2-labelled archive is not a complete paired set with one mate missing.
    if (files.some(f=>/_r[12]\.(?:fastq|fq)\.gz$/i.test(f.name)) && ![1,2].every(mate=>files.some(f=>new RegExp(`_r${mate}\\.(?:fastq|fq)\\.gz$`,'i').test(f.name)))) return {state:'incomplete_files',evidence:m.evidence};
    if(!files.length || files.some(f=>!f.url) || urls.length!==files.length || new Set(files.map(f=>f.name)).size!==files.length || (/\bPAIRED\b/.test(load(body).text())&&files.length!==2))return {state:'incomplete_files',evidence:m.evidence};
    return {state:'official_file_link',files,evidence:[{url:search,state:'read'},{url:detail,state:'read'},...m.evidence]};
  }
  return {resolve,discover,metadata};
}
function createCncbSource(get, loadHtml, { now = Date.now, store, page = createCncbPage(get, { now, store }) } = {}) {
  function links(html, base) {
    const $ = loadHtml(html), result = [];
    $('a[href]').each((_index, node) => {
      try { result.push(new URL($(node).attr('href'), base).href); } catch (_) {}
    });
    return [...new Set(result)];
  }
  return async function discover(run, { fastqOnly = false } = {}) {
    if (!/^(SRR|ERR|DRR|CRR)\d+$/.test(run)) throw new Error('无效 Run 编号');
    if (/^CRR/.test(run)) { try { return await createCncbNative(page, loadHtml).discover(run); } catch(error) { return {state: /verification_required/.test(error.message) ? 'verification_required' : 'query_unavailable',error:error.message}; } }
    const search = `${ORIGIN}/gsa/search?searchTerm=${run}`;
    const evidence = [];
    try {
      const html = await page(search); evidence.push({ url: search, state: 'read' });
      if (challenge(html)) return { state: 'verification_required', evidence };
      const details = links(html, search).filter(link => {
        const u = new URL(link);
        return u.origin === ORIGIN && !u.search && !u.hash && new RegExp(`^/gsa/browse/insdc/[^/]+/${run}$`).test(u.pathname);
      });
      if (details.length !== 1) return { state: details.length ? 'ambiguous_details' : 'no_exact_run_link', evidence };
      const detail = details[0];
      const body = await page(detail, { Referer: search }); evidence.push({ url: detail, state: 'read' });
      if (challenge(body)) return { state: 'verification_required', evidence };
      if (fastqOnly) {
        const urls = links(body, detail).filter(link => {
          const u = new URL(link);
          return u.protocol === 'https:' && ['download.cncb.ac.cn','download2.cncb.ac.cn'].includes(u.host) &&
            !u.username && !u.password && !u.search && !u.hash && u.pathname.split('/').includes(run) &&
            new RegExp(`^${run}(?:_[12])?\\.fastq\\.gz$`, 'i').test(u.pathname.split('/').pop());
        });
        return {state:urls.length ? 'official_file_link' : 'no_fastq_link', urls, evidence};
      }
      const files = links(body, detail).filter(link => officialFile(link, run));
      if (files.length !== 1) return { state: files.length ? 'ambiguous_files' : 'no_official_file_link', evidence };
      return { state: 'official_file_link', url: files[0], evidence };
    } catch (error) {
      const status = error.response?.status;
      return { state: error.code === 'CNCB_COOLDOWN_STORE' ? 'local_cooldown_unavailable' : [429, 503].includes(status) ? 'rate_limited' : 'query_unavailable',
        status, retryAfter: error.response?.headers?.['retry-after'], error: error.message, evidence };
    }
  };
}
module.exports = { createCncbPage, createCncbSource, createCncbNative, officialFile, officialNativeFile };
