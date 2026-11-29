'use strict';

function verifySet(run, files, source) {
  if (!files?.length || files.some(f => f.source !== source || f.format !== 'fastq' || !/\.(fastq|fq)\.gz$/i.test(f.name))) {
    throw new Error(`${run} 未提供经核验的 FASTQ 文件`);
  }
  const mates = files.map(f => /[_-]r?([12])\.(?:fastq|fq)\.gz$/i.exec(f.name)?.[1]);
  const layout = files[0].libraryLayout;
  if (layout === 'SINGLE' && files.length !== 1) throw new Error(`${run} 单端数据与 FASTQ 清单不符`);
  if ((layout === 'PAIRED' || (layout !== 'SINGLE' && mates.some(Boolean))) && !(mates.includes('1') && mates.includes('2'))) throw new Error(`${run} 双端 FASTQ 清单缺少配对端`);
  if (new Set(files.map(f => f.name)).size !== files.length) throw new Error(`${run} FASTQ 清单有同名文件`);
  return files;
}

async function chooseFastq(ids, mode, sources) {
  if (!['ena','fastq-auto','cncb-fastq'].includes(mode)) throw new Error('未知 FASTQ 来源');
  const results = [];
  for (const value of ids) {
    const run = value.toUpperCase();
    if (!/^(SRR|ERR|DRR|CRR)\d+$/.test(run)) throw new Error(`无效 Run 编号：${value}`);
    let reason;
    if (mode !== 'ena') {
      try {
        const files = verifySet(run, await sources.cncb(run), 'cncb');
        results.push(...files);
        continue;
      } catch (error) {
        reason = error.message;
        if (mode === 'cncb-fastq') throw new Error(`${run} 在 CNCB 未取得完整 FASTQ：${reason}。可改选 EBI / ENA。`);
      }
    }
    try {
      const files = verifySet(run, await sources.ena(run), 'ena');
      results.push(...files.map(f => reason ? {...f, warning:`CNCB：${reason}。已自动回退 EBI / ENA FASTQ。`} : f));
    } catch (error) {
      throw new Error(`${run} ${reason ? `CNCB：${reason}。` : ''}EBI / ENA 未取得完整 FASTQ：${error.message}`);
    }
  }
  return results;
}
async function probeFastq(file, http) {
  const zlib = require('node:zlib');
  if (!Number.isSafeInteger(file.size) || file.size < 18) throw new Error('官方 FASTQ 字节数无效');
  const end = Math.min(file.size, 65536) - 1;
  const response = await http.get(file.url, {proxy:false, timeout:10000, maxRedirects:0, decompress:false,
    responseType:'arraybuffer', maxContentLength:65536, headers:{Range:`bytes=0-${end}`, 'Accept-Encoding':'identity'}});
  const range = response.headers?.['content-range'];
  if (response.status !== 206 || range !== `bytes 0-${end}/${file.size}` || response.data.length !== end+1) throw new Error('FASTQ 文件实际大小或分段响应与官方清单不符');
  const prefix = zlib.gunzipSync(Buffer.from(response.data), {finishFlush:zlib.constants.Z_SYNC_FLUSH, maxOutputLength:4*1024*1024}).toString('ascii');
  const [header, sequence, plus, quality] = prefix.split(/\r?\n/);
  if (!header?.startsWith('@') || !sequence || !plus?.startsWith('+') || quality?.length !== sequence.length) throw new Error('未从文件头核实完整 FASTQ 记录');
}
module.exports = {chooseFastq, probeFastq};
