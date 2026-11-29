// File probes use a bounded Range. Image samples are verified on the same download host.
window.LiteSpeedSources = [
  { id: 'cngb', url: 'https://ftp.cngb.org/', imageOnly: true,
    image: { url: 'https://ftp.cngb.org/pub/course/micos/2026_HK/2026%E4%B8%AD%E5%AD%B8%E7%B5%84.png', width: 1587, height: 2245, bytes: 1244382 } },
  { id: 'sra', url: 'https://ftp.ncbi.nlm.nih.gov/sra/reports/Metadata/SRA_Run_Members.tab' },
  { id: 'ebi', url: 'https://ftp.sra.ebi.ac.uk/vol1/fastq/SRR144/077/SRR14424777/SRR14424777.fastq.gz' },
  { id: 'gsa', url: 'https://download.cncb.ac.cn/', imageOnly: true,
    image: { url: 'https://download.cncb.ac.cn/celltaxonomy/Database_Code/src/main/resources/static/img/B1415360227.jpeg', width: 2550, height: 1434, bytes: 1539294 } }
];
