'use strict';
const projectPattern = /^PRJ(?:NA|EB|DB|CA)\d+$/;
const fields = [
  [/^[SED]RR\d+$/, 'run_accession'], [/^[SED]RP\d+$/, 'secondary_study_accession'],
  [/^[SED]RX\d+$/, 'experiment_accession'], [/^[SED]RS\d+$/, 'secondary_sample_accession'],
  [/^(?:SAMN|SAMEA|SAMD)\d+$/, 'sample_accession']
];
// Exact INSDC accession fields, not free text. Count guards against partial mappings.
async function exactRows(accession, field, get, signal) {
  signal?.throwIfAborted();
  const params = { result: 'read_run', query: `${field}="${accession}"`, format: 'json' };
  const request = async (endpoint, extra) => (await get('https://www.ebi.ac.uk/ena/portal/api/' + endpoint + '?' + new URLSearchParams({...params, ...extra}), { signal, timeout:30000, proxy:false, maxContentLength:32*1024*1024 })).data;
  const [rows, counted] = await Promise.all([request('search', {fields:[...new Set([field,'study_accession','run_accession'])].join(','),limit:'0'}), request('count', {})]);
  if (!Array.isArray(rows) || !/^\d+$/.test(String(counted?.count)) || rows.length !== Number(counted.count) || new Set(rows.map(r => r?.run_accession)).size !== rows.length || rows.some(r => !String(r?.[field] || '').split(';').includes(accession) || !projectPattern.test(r?.study_accession) || !/^[SED]RR\d+$/.test(r?.run_accession))) throw new Error('ENA 未返回完整、匹配的项目映射，请重新查询');
  if (!rows.length) throw new Error(`${accession} 未查到关联公开测序项目`);
  return rows;
}
const parentProjects = rows => [...new Set(rows.map(row => row.study_accession))].sort();
async function mapProjects(input, get, signal) {
  const accession = String(input || '').trim().toUpperCase();
  if (projectPattern.test(accession) || /^(?:CRA|CRR)\d+$/.test(accession)) return [accession];
  const field = fields.find(([pattern]) => pattern.test(accession))?.[1];
  if (!field) throw new Error('请输入有效的项目编号（如 HRA006275、SRP318499、PRJNA727404）、BioSample 或 SRA 编号');
  return parentProjects(await exactRows(accession, field, get, signal));
}
async function studyRuns(input, get, signal) {
  const accession = String(input || '').trim().toUpperCase();
  if (!/^[SED]RP\d+$/.test(accession)) throw new Error('无效 Study 编号');
  const rows = await exactRows(accession, 'secondary_study_accession', get, signal);
  const runs = rows.map(row => row.run_accession).sort();
  return { accession, kind:'study', projects:parentProjects(rows), runs, count:runs.length, complete:true, metadataSource:'ena' };
}
module.exports = { mapProjects, studyRuns };
