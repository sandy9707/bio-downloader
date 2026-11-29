import { safeComponent } from './state.mjs';

export function systemFileDrafts(input, generation) {
  const lines = [...new Set(input.trim().split(/\r?\n/).map(s => s.trim()).filter(Boolean))];
  if (!lines.length || lines.length > 100) throw Error('请输入 1 至 100 个文件地址，每行一个');
  return lines.map((line, i) => {
    let url, path;
    try { url = new URL(line); path = decodeURIComponent(url.pathname); } catch { throw Error(`第 ${i + 1} 行地址无效`); }
    const protocol = url.protocol.slice(0,-1);
    const name = path.split('/').pop();
    if (!['ftp','sftp'].includes(protocol) || !url.hostname || url.password || (protocol === 'ftp' && url.username) || !/^[\w.-]*$/.test(url.username) || /[?#\\]/.test(line) || /[\x00-\x1f"*?\[\]{};]/.test(path) || !safeComponent(name)) throw Error(`第 ${i + 1} 行请输入单个文件的绝对地址。FTP 使用匿名访问，SFTP 使用系统密钥。`);
    const source = {protocol,url:url.href,sourceName:protocol==='sftp'?'OpenSSH 密钥直连':'匿名 FTP 直连',systemProtocol:true,pending:false,available:true};
    return {id:`protocol${generation}:${i}`,access:'userProvided',accession:protocol.toUpperCase(),run:'',filename:name,name,size:null,md5:null,sources:[source],sourceIndex:0,selected:true};
  });
}
