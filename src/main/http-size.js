'use strict';
function sizeFromResponse(response) {
  if (!response || ![200, 206].includes(response.status)) return 0;
  const h = response.headers || {};
  if (/text\/html|application\/xml|text\/xml/i.test(h['content-type'] || '')) return 0;
  if (h['content-encoding'] && h['content-encoding'] !== 'identity') return 0;
  const positive = value => /^\d+$/.test(String(value)) && Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : 0;
  if (response.status === 206) {
    const range = /^bytes 0-1\/(\d+)$/.exec(h['content-range'] || '');
    return range ? positive(range[1]) : 0;
  }
  return positive(h['content-length']);
}
async function httpSize(client, url) {
  const options = { timeout: 10000, maxRedirects: 5, proxy: false, headers: { 'Accept-Encoding': 'identity' },
    beforeRedirect: target => { if (new URL(url).protocol === 'https:' && target.protocol !== 'https:') throw new Error('拒绝 HTTPS 大小探测降级'); } };
  try {
    const head = await client.head(url, options);
    const size = sizeFromResponse(head); if (size) return size;
    if ([429, 503].includes(head.status)) return 0;
  } catch (error) { if ([429,503].includes(error.response?.status)) return 0; }
  // Read headers only. Even if the server ignores Range, do not buffer a full
  // multi-gigabyte object while the user merely checks a link.
  let response;
  try {
    response = await client.get(url, { ...options, timeout: 12000, responseType: 'stream', headers: { ...options.headers, Range: 'bytes=0-1' } });
    return sizeFromResponse(response);
  } catch (error) { error.response?.data?.destroy?.(); return 0; }
  finally { response?.data?.destroy?.(); }
}
module.exports = { httpSize, sizeFromResponse };
