import {httpUrl} from './state.mjs';
export const modes = {
  accession:['综合查询（支持 BioProject / SRP / SRR / HRA / CRA / GSE / GPL / GSM）','例如 PRJNA727404、SRP318499、HRA006275、GSE13575、GPL570 或 GSM461177','支持 BioProject、SRP/ERP/DRP、SAMN、SRX、SRR/ERR/DRR、HRA/CRA/CRR，以及 GEO 的 GSE（Matrix + 补充文件）、GPL（Annot + Platform Table）、GSM（补充文件 + 关联 SRA）；多个编号可用空格或换行分隔。'],
  raw:['请输入 SRA / 测序原始数据编号（多项用空格或换行分隔）','例如 SRR390728、ERR164407、DRR000001 或 CRR077958','查询 NCBI / AWS / CNCB 公开测序数据（支持 SRR / ERR / DRR / CRR / HRA）。'],
  ebi:['请输入 EBI / ENA FASTQ 编号（多项用空格或换行分隔）','例如 ERR164407、SRR390728、DRR000001 或 PRJNA727404','直接查询 EBI / ENA 或 CNCB 公开 .fastq.gz 测序文件，按两阶段表格核验并加入队列。'],
  geo:['请输入 GEO 编号（支持 GSE / GPL / GSM，多项用空格或换行分隔）','例如 GSE13575、GPL570 或 GSM461177','自动解析 GSE（Series Matrix + 补充文件）、GPL（Annot 注释 + Platform Table）、GSM（样本补充文件 + 关联 SRA）。'],
  links:['请输入直接下载链接（每行一条 HTTP/HTTPS 链接）','http://ftp.sra.ebi.ac.uk/...','每行一条无凭据 HTTP(S) 下载直链（EBI 链接自动适配官方 HTTP 通道），加入待下载队列。'],
  zenodo:['请输入 Zenodo 记录编号、DOI 或页面链接','例如 10.5281/zenodo.1000000 或 https://zenodo.org/records/123456','自动解析 Zenodo 公开记录下的附件并加入队列。'],
  huggingface:['请输入 Hugging Face 公开模型或数据集 ID','例如 datasets/lhoestq/demo1 或 sshleifer/tiny-gpt2','查询公开仓库文件列表，勾选所需文件后加入下载队列。'],
  remoteFile:['请输入 FTP / SFTP 文件链接（每行一条）','ftp://ftp.ncbi.nlm.nih.gov/geo/series/GSE13nnn/GSE13575/suppl/GSE13575_RAW.tar','FTP 使用匿名直连；SFTP 使用本机 SSH 密钥与已知主机指纹验证，仅走直连通道。'],
  ftp:['请输入 NCBI / EBI 公开 FTP 链接（自动核验官方 HTTPS 镜像）','ftp://ftp.sra.ebi.ac.uk/vol1/fastq/...','自动转换为同路径官方 HTTPS 地址核验大小，支持直连或加速下载。']
};
export function queryIds(input, mode){
  const ids=[...new Set(input.trim().split(/[\s,，;；]+/).filter(Boolean).map(text=>{
    if(mode==='huggingface') {
      const repo = text.replace(/^https:\/\/huggingface\.co\//i, '').replace(/\/$/, '');
      const parts = /^(?:(models|datasets)\/)?([A-Za-z0-9_-][\w.-]*(?:\/[A-Za-z0-9_-][\w.-]*)?)$/.exec(repo);
      if (!parts || repo.includes('..') || repo.length > 200) throw Error('请输入公开模型或数据集的仓库 ID 或主页链接');
      return `HF:${parts[1] || 'auto'}:${parts[2]}`;
    }
    if(mode==='zenodo'){
      const doi=/10\.5281\/zenodo\.(\d+)/i.exec(text);
      if(doi)return 'ZENODO'+doi[1];
      const n=/^(?:https?:\/\/zenodo\.org\/records?\/)?(\d+)\/?$/i.exec(text);
      if(n)return 'ZENODO'+n[1];
    }
    const id=text.toUpperCase();
    const allowed = mode==='raw'
      ? /^(?:[SED]RR|CRR|CRA|HRA)\d+$/
      : mode==='ebi'
        ? /^(?:[SED]RR|CRR|CRA|PRJ(?:NA|EB|DB)|[SED]RP)\d+$/
        : mode==='geo'
          ? /^(?:GSE|GPL|GSM)\d+$/
          : /^(?:PRJ(?:NA|EB|DB|CA)|CRA|CRR|[SED]R[PRXS]|SAM(?:N|D|EA)|HRA|GSE|GPL|GSM)\d+$/;
    if(mode==='zenodo'||!allowed.test(id))throw Error('当前来源无法识别该编号：'+text.slice(0,45));
    return id;
  }))];if(!ids.length||ids.length>100)throw Error('每批请输入 1 至 100 个编号');return ids;
}
export function selectable(d){const s=d.sources?.[d.sourceIndex];if(!s||(s.pending===false&&s.available===false))return false;return (d.access==='public' && !!httpUrl(s.url)) || s.systemProtocol===true;}
export function adopt(existing,items){const identity=d=>JSON.stringify([d.run,d.filename,d.run?null:d.sources[d.sourceIndex]?.url]);const keys=new Set(existing.map(identity));return items.filter(d=>{const key=identity(d);if(!d.selected||!selectable(d)||keys.has(key))return false;keys.add(key);return true;}).map(d=>({...d}));}
