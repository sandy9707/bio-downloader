(function (root) {
  const samples = Object.freeze({
    cncb: Object.freeze({ label: 'CNCB', file: 'CRR2061509 · FASTQ.gz', url: 'https://download.cncb.ac.cn/gsa5/CRA029136/CRR2061509/CRR2061509_r1.fastq.gz' }),
    sra: Object.freeze({ label: 'SRA', file: 'SRR390728 · SRA', url: 'https://sra-pub-run-odp.s3.amazonaws.com/sra/SRR390728/SRR390728' }),
    ebi: Object.freeze({ label: 'EBI', file: 'SRR14424777 · FASTQ.gz', url: 'https://ftp.sra.ebi.ac.uk/vol1/fastq/SRR144/077/SRR14424777/SRR14424777.fastq.gz' })
  });
  const sources = Object.freeze({
    network: 'https://cdn.npmmirror.com/binaries/node/v20.11.0/node-v20.11.0-darwin-arm64.tar.gz',
    downloader: samples.sra.url, samples,
    durationMs: 10000, connections: 4, sampleBytes: 16 * 1024 * 1024
  });
  if (typeof module === 'object' && module.exports) module.exports = sources;
  else root.SpeedtestSources = sources;
})(typeof globalThis === 'object' ? globalThis : this);
