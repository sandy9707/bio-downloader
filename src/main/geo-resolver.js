'use strict';

function geoStub(prefix, acc) {
  const match = acc.match(/(\d+)$/);
  if (!match) return null;
  const numPart = match[1];
  const stubNum = numPart.length <= 3 ? 'nnn' : numPart.slice(0, -3) + 'nnn';
  return prefix + stubNum;
}

async function listNcbiGeoDir(axios, cheerioLoad, dirUrl, { signal, timeout = 15000 } = {}) {
  try {
    const res = await axios.get(dirUrl, {
      timeout,
      signal,
      proxy: false,
      validateStatus: s => s >= 200 && s < 500
    });
    if (res.status !== 200 || typeof res.data !== 'string') return [];
    const $ = cheerioLoad(res.data);
    const results = [];
    const seen = new Set();
    $('a[href]').each((_i, node) => {
      const href = $(node).attr('href');
      if (!href || href.startsWith('/') || href.startsWith('?') || href.endsWith('/')) return;
      if (href.toLowerCase() === 'filelist.txt') return;
      if (href.includes('://') || /^(?:https?|ftp|mailto):/i.test(href)) return;
      if (seen.has(href)) return;
      seen.add(href);
      results.push({ name: href, url: new URL(href, dirUrl).href });
    });
    return results;
  } catch (err) {
    if (signal?.aborted) throw err;
    return [];
  }
}

async function fetchGeoQuickText(axios, acc, { signal, timeout = 15000 } = {}) {
  try {
    const url = `https://www.ncbi.nlm.nih.gov/geo/query/acc.cgi?acc=${encodeURIComponent(acc)}&targ=self&form=text&view=quick`;
    const res = await axios.get(url, {
      timeout,
      signal,
      proxy: false,
      responseType: 'text',
      validateStatus: s => s >= 200 && s < 500
    });
    return res.status === 200 && typeof res.data === 'string' ? res.data : '';
  } catch (err) {
    if (signal?.aborted) throw err;
    return '';
  }
}

async function resolveGeoAccession(rawAcc, { axios, cheerioLoad, headRequestSize, mapRunsFromAccessions, signal } = {}) {
  const acc = String(rawAcc || '').trim().toUpperCase();
  const match = /^(GSE|GPL|GSM)(\d+)$/.exec(acc);
  if (!match) throw new Error(`无效的 GEO 编号：${acc}`);
  const kind = match[1];
  const stub = geoStub(kind, acc);
  const files = [];
  let linkedRuns = [];
  let title = '';

  const probeFiles = async (entries, category) => {
    if (!entries.length) return [];
    return Promise.all(entries.map(async entry => {
      const size = typeof headRequestSize === 'function' ? await headRequestSize(entry.url) : 0;
      return {
        name: entry.name,
        url: entry.url,
        size: Number(size) || 0,
        folder: acc,
        source: 'geo',
        category,
        format: /\.(?:fq|fastq)\.gz$/i.test(entry.name) ? 'fastq' : /\.sra$/i.test(entry.name) ? 'sra' : 'file',
        networkMode: 'direct'
      };
    }));
  };

  if (kind === 'GSE') {
    const matrixUrl = `https://ftp.ncbi.nlm.nih.gov/geo/series/${stub}/${acc}/matrix/`;
    const supplUrl = `https://ftp.ncbi.nlm.nih.gov/geo/series/${stub}/${acc}/suppl/`;
    const [matrixEntries, supplEntries] = await Promise.all([
      listNcbiGeoDir(axios, cheerioLoad, matrixUrl, { signal }),
      listNcbiGeoDir(axios, cheerioLoad, supplUrl, { signal })
    ]);
    const [matrixFiles, supplFiles] = await Promise.all([
      probeFiles(matrixEntries, 'Series Matrix'),
      probeFiles(supplEntries, '补充文件')
    ]);
    files.push(...matrixFiles, ...supplFiles);
  } else if (kind === 'GPL') {
    const annotUrl = `https://ftp.ncbi.nlm.nih.gov/geo/platforms/${stub}/${acc}/annot/`;
    const supplUrl = `https://ftp.ncbi.nlm.nih.gov/geo/platforms/${stub}/${acc}/suppl/`;
    const tableUrl = `https://www.ncbi.nlm.nih.gov/geo/query/acc.cgi?acc=${acc}&targ=self&form=text&view=data`;
    const [annotEntries, supplEntries, quickText] = await Promise.all([
      listNcbiGeoDir(axios, cheerioLoad, annotUrl, { signal }),
      listNcbiGeoDir(axios, cheerioLoad, supplUrl, { signal }),
      fetchGeoQuickText(axios, acc, { signal })
    ]);
    const titleMatch = /^!Platform_title\s*=\s*(.+)$/m.exec(quickText);
    if (titleMatch) title = titleMatch[1].trim();
    const [annotFiles, supplFiles] = await Promise.all([
      probeFiles(annotEntries, 'Annot 注释'),
      probeFiles(supplEntries, '补充文件')
    ]);
    files.push(...annotFiles);
    if (quickText.includes(`^PLATFORM = ${acc}`) || annotFiles.length > 0 || supplFiles.length > 0) {
      const tableSize = typeof headRequestSize === 'function' ? await headRequestSize(tableUrl) : 0;
      files.push({
        name: `${acc}_table.txt`,
        url: tableUrl,
        size: Number(tableSize) || 0,
        folder: acc,
        source: 'geo',
        category: 'Platform Table',
        format: 'file',
        networkMode: 'direct'
      });
    }
    files.push(...supplFiles);
  } else if (kind === 'GSM') {
    const supplUrl = `https://ftp.ncbi.nlm.nih.gov/geo/samples/${stub}/${acc}/suppl/`;
    const [supplEntries, quickText] = await Promise.all([
      listNcbiGeoDir(axios, cheerioLoad, supplUrl, { signal }),
      fetchGeoQuickText(axios, acc, { signal })
    ]);
    const titleMatch = /^!Sample_title\s*=\s*(.+)$/m.exec(quickText);
    if (titleMatch) title = titleMatch[1].trim();
    const supplFiles = await probeFiles(supplEntries, '样本补充文件');
    files.push(...supplFiles);
    // Extract linked SRX / SRR / SAMN accessions from GEO quick metadata.
    const relationMatches = [...quickText.matchAll(/\b((?:SRX|ERX|DRX|SRR|ERR|DRR|SAMN|SAMEA|SAMD)\d+)\b/g)].map(m => m[1]);
    const uniqueRel = [...new Set(relationMatches)];
    const directRuns = uniqueRel.filter(id => /^[SED]RR\d+$/.test(id));
    if (directRuns.length) {
      linkedRuns = directRuns;
    } else if (uniqueRel.length && typeof mapRunsFromAccessions === 'function') {
      const preferred = uniqueRel.find(id => /^[SED]RX\d+$/.test(id)) || uniqueRel[0];
      try {
        const mapped = await mapRunsFromAccessions(preferred, signal);
        if (Array.isArray(mapped) && mapped.length) linkedRuns = mapped;
      } catch (err) {
        if (signal?.aborted) throw err;
      }
    }
  }

  if (!files.length && !linkedRuns.length) {
    throw new Error(`[${acc}] 未发现可下载的 GEO 文件或关联测序 Run`);
  }
  return {
    kind: 'geo',
    geoKind: kind,
    accession: acc,
    title,
    files,
    linkedRuns,
    officialUrl: `https://www.ncbi.nlm.nih.gov/geo/query/acc.cgi?acc=${acc}`
  };
}

module.exports = { resolveGeoAccession, geoStub, listNcbiGeoDir };
