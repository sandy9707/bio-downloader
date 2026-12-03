import { directDrafts } from './state.mjs';

const mirrors = new Set(['ftp.ncbi.nlm.nih.gov', 'ftp.sra.ebi.ac.uk', 'ftp.ebi.ac.uk']);

function mirrorUrl(line, index) {
  const fail = reason => { throw new Error(`第 ${index + 1} 行：${reason}`); };
  if (/^sftp:/i.test(line)) fail('SFTP 需要 SSH 文件传输，请用已授权的 SFTP 客户端。');
  let url;
  try { url = new URL(line); } catch { fail('请输入完整的公开 FTP 文件地址。'); }
  if (url.protocol !== 'ftp:' || !/^ftp:\/\//i.test(line) || url.username || url.password || url.port || !mirrors.has(url.hostname)) {
    fail('仅支持无凭据、标准端口的 NCBI 或 EBI 公开 FTP。');
  }
  if (/[?#\\\s]/.test(line) || url.pathname.endsWith('/') || /;type=/i.test(url.pathname)) fail('请输入文件路径，不含目录、参数或 FTP 传输选项。');
  const scheme = url.hostname.toLowerCase() === 'ftp.sra.ebi.ac.uk' ? 'http' : 'https';
  return `${scheme}://${url.hostname}${url.pathname}`;
}

export async function officialFtpDrafts(text, generation, probe, current) {
  const lines = text.trim().split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (!lines.length || lines.length > 100) throw new Error('每次可核验 1–100 条 FTP 文件链接，每行一条。');
  const urls = [...new Set(lines.map(mirrorUrl))];
  const drafts = directDrafts(urls.join('\n'), `ftp${generation}`);
  for (const file of drafts) {
    if (!current()) return [];
    const source = file.sources[0];
    const request = {queryGeneration:generation, sourceIdentity:file.id, url:source.url, access:'public', expectedSize:null};
    const result = await probe(request);
    if (!current()) return [];
    if (result?.queryGeneration !== generation || result?.sourceIdentity !== file.id || result.pending !== false || result.available !== true || result.access !== 'public' || result.stopQuery !== false || result.error) {
      throw new Error(`${file.filename} 的官方 HTTPS 镜像未通过核验${result?.httpStatus ? `（HTTP ${result.httpStatus}）` : ''}。本批未加入队列。`);
    }
    file.accession = '公开 FTP';
    file.size = Number.isSafeInteger(result.observedSize) ? result.observedSize : null;
    source.sourceName = 'FTP 同源 HTTPS';
    source.headerVerified = true;
  }
  return drafts;
}
