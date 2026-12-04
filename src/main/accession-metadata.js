'use strict';
const { performance } = require('node:perf_hooks');
const { cncbProjectRuns } = require('./cncb-project-runs');
const { createCncbNative, createCncbPage } = require('./cncb-source');
const { ddbjRuns } = require('./ddbj-metadata');
const insdcRun = /^[SED]RR\d+$/;
const failure = (state, message) => Object.assign(new Error(message), { metadataState:state });

async function enaRuns(accession, field, get, signal) {
  const params = { result:'read_run', query:`${field}="${accession}"`, format:'json' };
  async function request(endpoint, extra, limit) {
    const url = 'https://www.ebi.ac.uk/ena/portal/api/' + endpoint + '?' + new URLSearchParams({...params,...extra});
    const response = await get(url, { signal, proxy:false, timeout:15000, maxContentLength:limit });
    if (response.status !== undefined && response.status !== 200) throw Object.assign(new Error(`ENA HTTP ${response.status}`),{response});
    return response.data;
  }
  const [rows, counted] = await Promise.all([
    request('search', {fields:`run_accession,${field}`,limit:'0'}, 16 * 1024 * 1024), request('count', {}, 4096)
  ]);
  if (typeof counted?.count !== 'string' || !/^\d+$/.test(counted.count) || !Number.isSafeInteger(Number(counted.count))) throw failure('invalid','ENA 独立计数无效');
  if (!Array.isArray(rows) || rows.some(row => {
    if (typeof row?.run_accession !== 'string' || !insdcRun.test(row.run_accession) || typeof row[field] !== 'string') return true;
    return field === 'study_accession' ? row[field] !== accession : !row[field].split(';').includes(accession);
  })) throw failure('invalid', 'ENA Run 或归属编号无效');
  const runs = rows.map(r => r.run_accession), expectedCount = Number(counted.count);
  if (runs.length !== expectedCount) throw failure('incomplete',`ENA 清单与独立计数不符（${runs.length}/${expectedCount}），可能截断或查询期间更新`);
  return { accession, runs, count:runs.length, complete:true, metadataSource:'ena', expectedCount };
}
function enaFieldFor(accession) {
  if (/^PRJ(?:NA|EB|DB)\d+$/.test(accession)) return 'study_accession';
  if (/^[SED]RP\d+$/.test(accession)) return 'secondary_study_accession';
  if (/^[SED]RX\d+$/.test(accession)) return 'experiment_accession';
  if (/^[SED]RS\d+$/.test(accession)) return 'secondary_sample_accession';
  return 'sample_accession';
}
function stateOf(error) {
  if (error.metadataState) return error.metadataState;
  if (['ETIMEDOUT','ECONNABORTED'].includes(error.code) || /ETIMEDOUT|timed?\s*out|timeout/i.test(error.message)) return 'timeout';
  if ([429, 503].includes(error.response?.status ?? error.status)) return 'rate_limited';
  if (/verification_required/i.test(error.message)) return 'verification_required';
  if (/无效|不匹配|重复|非 JSON|invalid|mismatch|duplicate/i.test(error.message)) return 'invalid';
  if (/分页|pagination/i.test(error.message)) return 'pagination';
  if (/截断|maxContentLength|truncated/i.test(error.message)) return 'truncated';
  if (/缺少|完整|部分|变化/i.test(error.message)) return 'incomplete';
  return 'query_unavailable';
}
const labels = {timeout:'超时',rate_limited:'限流',verification_required:'需要验证',incomplete:'清单不完整',truncated:'响应截断',pagination:'分页未核实',partial_unconfirmed:'搜索页未确认完整清单',no_runs_confirmed:'未发现 Run 链接',invalid:'响应无效',no_records:'空清单',query_unavailable:'查询失败'};

function createAccessionResolver(get, load, ncbi, { page = createCncbPage(get), timeoutMs = 45000 } = {}) {
  return async function resolve(value, parentSignal) {
    const accession = String(value || '').trim().toUpperCase();
    const native = /^(?:CRA|CRR|PRJCA)\d+$/.test(accession);
    const project = /^PRJ(?:NA|EB|DB|CA)\d+$/.test(accession);
    const sample = /^(?:SAMN|SAMEA|SAMD)\d+$/.test(accession);
    const insdcOther = /^[SED]R[PXS]\d+$/.test(accession);
    if (!native && !project && !sample && !insdcOther) throw new Error('无效 BioProject / BioSample / SRA 编号');
    parentSignal?.throwIfAborted();
    const controller = new AbortController(), {signal} = controller;
    const providers = [];
    if (native) {
      providers.push(['cncb', () => createCncbNative((url, headers, options) => page(url, headers, {...options,signal}), load).resolve(accession)]);
    } else {
      // Race ALL capable official INSDC metadata databases simultaneously (first valid wins):
      // DDBJ JSON + NCBI E-utilities + EBI ENA (+ CNCB INSDC BioProject mirror).
      providers.push(
        ['ddbj', () => ddbjRuns(accession, get, signal)],
        ['ncbi', () => ncbi(accession, signal)],
        ['ena', () => enaRuns(accession, enaFieldFor(accession), get, signal)]
      );
      if (project) {
        providers.push(['cncb', () => cncbProjectRuns(accession, page, load, signal)]);
      } else if (sample) {
        providers.push(['cncb', async () => {
          const url = `https://ngdc.cncb.ac.cn/gsa/search?searchTerm=${accession}`;
          const html = await page(url, {}, {signal});
          if (/SecurityCheck|Verifying your browser|captcha/i.test(html)) throw failure('verification_required','CNCB 需要浏览器验证');
          const hints = new Set(), $ = load(html);
          $('a[href]').each((_, node) => {
            try {
              const link = new URL($(node).attr('href'), url);
              const match = /^\/gsa\/browse\/insdc\/[^/]+\/([SED]RR\d+)$/.exec(link.pathname);
              if (link.origin === 'https://ngdc.cncb.ac.cn' && match) hints.add(match[1]);
            } catch { /* ignore malformed */ }
          });
          throw Object.assign(failure(hints.size ? 'partial_unconfirmed' : 'no_runs_confirmed', 'CNCB BioSample 搜索页未确认完整 Run 集合'), {hints:[...hints]});
        }]);
      }
    }
    const evidence = providers.map(([provider]) => ({provider,state:'pending'}));
    const start = performance.now(), elapsed = () => Math.round(performance.now()-start);
    const cancel = () => controller.abort(parentSignal.reason);
    parentSignal?.addEventListener('abort',cancel,{once:true});
    const timer = setTimeout(() => controller.abort(failure('timeout','编号查询超时')),timeoutMs);
    const stop = new Promise((_,reject) => signal.addEventListener('abort', () => reject(signal.reason), {once:true}));
    try {
      const jobs = providers.map(async ([provider, lookup], i) => {
        try {
          const result = await lookup(); signal.throwIfAborted();
          const {runs} = result, allowed = native && provider === 'cncb' ? /^CRR\d+$/ : insdcRun;
          if (result.complete !== true || !Array.isArray(runs) || result.count !== runs.length) throw failure('incomplete',`${provider} 未确认完整清单`);
          if ((result.accession && result.accession !== accession) || runs.some(r=>typeof r !== 'string' || !allowed.test(r)) || new Set(runs).size !== runs.length) throw failure('invalid',`${provider} 编号无效、重复或归属不符`);
          if (!runs.length) throw failure('no_records',`${provider} 返回空清单`);
          evidence[i] = {provider,state:'complete',elapsedMs:elapsed(), ...(result.expectedCount !== undefined ? {expectedCount:result.expectedCount} : {})};
          return result;
        } catch (error) {
          if (!signal.aborted) evidence[i] = {
            provider, state:stateOf(error), elapsedMs:elapsed(), error:error.message,
            status:error.response?.status ?? error.status, retryAfter:error.response?.headers?.['retry-after'],
            ...(error.hints ? {hints:error.hints} : {})
          };
          throw error;
        }
      });
      const winner = await Promise.race([Promise.any(jobs),stop]);
      parentSignal?.throwIfAborted();
      return {...winner, accession, elapsedMs:elapsed(), evidence:evidence.map(e=>e.state==='pending'?{...e,state:'cancelled_after_winner'}:e)};
    } catch (error) {
      parentSignal?.throwIfAborted();
      const outcomes = evidence.map(e => e.state === 'pending' ? {...e,state:'timeout',elapsedMs:elapsed()} : e);
      const summary = outcomes.map(e=>`${e.provider.toUpperCase()} ${labels[e.state]}`).join('、');
      const message = outcomes.every(e=>['no_records','no_runs_confirmed'].includes(e.state)) ? `${accession} 本次未查询到关联 Run` : `${accession} 的完整 Run 清单暂未确认（${summary}）`;
      throw Object.assign(new Error(message),{evidence:outcomes});
    } finally {
      clearTimeout(timer);parentSignal?.removeEventListener('abort',cancel);controller.abort();
    }
  };
}
module.exports = { createAccessionResolver };
