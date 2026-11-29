'use strict';
// Metadata only. The caller independently chooses the final file source/format.
// Never interpret an incomplete page or a failed request as an empty project.
function createNcbiRunResolver(get, { pageSize = 200, summarySize = 50 } = {}) {
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 500 || !Number.isSafeInteger(summarySize) || summarySize < 1 || summarySize > 50) throw new Error('无效 NCBI 分页参数');
  const base = 'https://eutils.ncbi.nlm.nih.gov/entrez/eutils/';
  // Public E-utilities requests share one serial lane (no API key); do not
  // parallelize pages or automatically retry rate limits under a new identity.
  let lane = Promise.resolve(), nextAt = 0;
  function pacedGet(url, options) {
    const job = lane.then(async () => {
      options.signal?.throwIfAborted();
      const delay = nextAt - Date.now();
      if (delay > 0) await require('node:timers/promises').setTimeout(delay, undefined, { signal:options.signal });
      options.signal?.throwIfAborted();
      nextAt = Date.now() + 350;
      return get(url, options);
    });
    lane = job.catch(() => {});
    return job;
  }
  async function json(endpoint, params, signal) {
    const response = await pacedGet(base + endpoint + '?' + new URLSearchParams(params), { signal, timeout: 30000, proxy: false });
    const data = response?.data;
    if (!data || typeof data !== 'object' || Array.isArray(data) || data.error || data.ERROR) {
      throw new Error('NCBI 返回查询错误或非 JSON 元数据');
    }
    return data;
  }
  return async function resolve(accession, signal) {
    const acc = String(accession || '').trim().toUpperCase();
    const project = /^PRJ(?:NA|EB|DB)\d+$/.test(acc);
    if (!project && !/^(?:SAMN|SAMEA|SAMD)\d+$/.test(acc)) throw new Error('无效 BioSample / BioProject 编号');
    const term = `${acc}[${project ? 'BioProject' : 'BioSample'}]`;
    let count = null;
    const ids = [], seen = new Set();
    do {
      const data = await json('esearch.fcgi', { db: 'sra', term, retmode: 'json', retmax: String(pageSize), retstart: String(ids.length) }, signal);
      const page = data.esearchresult;
      if (!page || page.errorlist || !/^\d+$/.test(String(page.count)) || !Array.isArray(page.idlist)) throw new Error('NCBI 搜索响应不完整');
      const currentCount = Number(page.count);
      if (!Number.isSafeInteger(currentCount)) throw new Error('NCBI 记录总数无效');
      if (count === null) count = currentCount;
      if (currentCount !== count) throw new Error('NCBI 记录总数在分页中变化，请重新查询');
      if (page.retstart !== undefined && Number(page.retstart) !== ids.length) throw new Error('NCBI 分页偏移不一致');
      if (page.idlist.length !== Math.min(pageSize, count - ids.length)) throw new Error('NCBI 搜索页被截断，未取得完整记录集合');
      for (const raw of page.idlist) {
        const id = String(raw);
        if (!/^\d+$/.test(id) || seen.has(id)) throw new Error('NCBI 搜索页包含重复或无效记录，不能视为完整集合');
        seen.add(id); ids.push(id);
      }
    } while (ids.length < count);
    if (!count) return { accession: acc, runs: [], count: 0, recordCount: 0, complete: true, metadataSource: 'ncbi' };
    const runs = new Set();
    for (let offset = 0; offset < ids.length; offset += summarySize) {
      const batch = ids.slice(offset, offset + summarySize);
      const data = await json('esummary.fcgi', { db: 'sra', id: batch.join(','), retmode: 'json' }, signal);
      const result = data.result;
      if (!result || !Array.isArray(result.uids) || result.uids.length !== batch.length || new Set(result.uids.map(String)).size !== batch.length || batch.some(id => !result.uids.map(String).includes(id))) {
        throw new Error('NCBI 摘要缺少记录，Run 集合不完整');
      }
      for (const id of batch) {
        const record = result[id];
        if (!record || record.error || typeof record.runs !== 'string') throw new Error('NCBI 摘要记录无效');
        // ESummary returns an XML fragment. Consume the whole fragment so a
        // single valid Run cannot hide another truncated or malformed record.
        const xml = record.runs.trim().replace(/^<Runs>\s*([\s\S]*)\s*<\/Runs>$/, '$1').trim();
        if (!xml) throw new Error('NCBI 摘要未包含可确认的 Run，不能返回部分清单');
        const tag = /<Run\s+([^<>]*?)\s*(?:\/>|>\s*<\/Run>)\s*/gy;
        while (tag.lastIndex < xml.length) {
          const row = tag.exec(xml);
          if (!row) throw new Error('NCBI Run 摘要截断或含未知记录');
          const attributes = [...row[1].matchAll(/(?:^|\s)acc\s*=\s*(["'])([^"']*)\1/g)];
          const run = attributes[0]?.[2];
          if (attributes.length !== 1 || !/^[SED]RR\d+$/.test(run) || runs.has(run)) throw new Error('NCBI 摘要含无效或重复 Run');
          runs.add(run);
        }
      }
    }
    return { accession: acc, runs: [...runs], count: runs.size, recordCount: count, complete: true, metadataSource: 'ncbi' };
  };
}
module.exports = { createNcbiRunResolver };
