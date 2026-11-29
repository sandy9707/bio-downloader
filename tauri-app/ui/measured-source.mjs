import { httpUrl } from './state.mjs';

const domesticHosts = new Set(['download.cncb.ac.cn','download2.cncb.ac.cn','download.big.ac.cn']);

// Only compare URLs supplied by the manifest for this exact file.
export async function chooseMeasuredSource(row, strategy, generation, invoke, current) {
  const sources = row.sources.map(source => ({...source}));
  const eligible = [];
  for (const [index, source] of sources.entries()) {
    const url = httpUrl(source.url);
    if (!current() || row.access !== 'public') break;
    if (!url || url.hash) continue;
    const identity = `${row.id}:${index}:${generation}`;
    const request = { queryGeneration:generation, sourceIdentity:identity, url:source.url,
      access:row.access, expectedSize:row.size ?? null };
    const start = performance.now();
    const receipt = await invoke('probe_source',{request});
    if (receipt?.sourceIdentity !== identity || receipt.queryGeneration !== generation) throw Error('来源核验回执不匹配');
    if (receipt.stopQuery) return {stopped:true};
    const elapsed = performance.now()-start;
    source.available = receipt.available === true && receipt.pending === false && !receipt.error && receipt.access === 'public' &&
      Number.isSafeInteger(receipt.observedSize) && receipt.observedSize > 0 && (row.size == null || receipt.observedSize === row.size);
    source.pending = false;
    source.headerVerified = source.available;
    if (source.available) {
      source.observedSize = receipt.observedSize;
      eligible.push({ index, elapsed, domestic:domesticHosts.has(url.hostname) });
    }
  }
  eligible.sort((a,b) => (strategy === 'domestic' ? Number(b.domestic)-Number(a.domestic) : 0) || a.elapsed-b.elapsed);
  return { sources, index:eligible[0]?.index ?? -1, stopped:false };
}
