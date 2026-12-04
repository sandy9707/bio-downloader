'use strict';

const INSDC_RUN_RE = /^[SED]RR\d+$/;
const BIOPROJECT_RE = /^PRJ(?:NA|EB|DB)\d+$/;
const STUDY_RE = /^[SED]RP\d+$/;

function ddbjResourceKind(accession) {
  const acc = String(accession || '').trim().toUpperCase();
  if (/^PRJ(?:NA|EB|DB)\d+$/.test(acc)) return 'bioproject';
  if (/^[SED]RP\d+$/.test(acc)) return 'sra-study';
  if (/^(?:SAMN|SAMEA|SAMD)\d+$/.test(acc)) return 'biosample';
  if (/^[SED]RX\d+$/.test(acc)) return 'sra-experiment';
  if (/^[SED]RS\d+$/.test(acc)) return 'sra-sample';
  if (INSDC_RUN_RE.test(acc)) return 'sra-run';
  return null;
}

function parseDdbjResource(expectedAcc, data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('DDBJ 返回无效 JSON');
  }
  const expected = String(expectedAcc || '').trim().toUpperCase();
  if (String(data.identifier || '').trim().toUpperCase() !== expected) {
    throw new Error('DDBJ 返回编号不匹配');
  }
  const xrefs = Array.isArray(data.dbXrefs) ? data.dbXrefs : [];
  const runs = [];
  const seenRuns = new Set();
  const projects = [];
  const seenProjects = new Set();
  const studies = [];
  const seenStudies = new Set();

  for (const item of xrefs) {
    const type = String(item?.type || '');
    const id = String(item?.identifier || '').trim().toUpperCase();
    if (!id) continue;
    if (type === 'sra-run' && INSDC_RUN_RE.test(id) && !seenRuns.has(id)) {
      seenRuns.add(id);
      runs.push(id);
    } else if (type === 'bioproject' && BIOPROJECT_RE.test(id) && !seenProjects.has(id)) {
      seenProjects.add(id);
      projects.push(id);
    } else if (type === 'sra-study' && STUDY_RE.test(id) && !seenStudies.has(id)) {
      seenStudies.add(id);
      studies.push(id);
    }
  }
  return { accession: expected, runs, projects, studies };
}

async function fetchDdbjResource(accession, get, signal) {
  const acc = String(accession || '').trim().toUpperCase();
  const kind = ddbjResourceKind(acc);
  if (!kind) throw new Error(`DDBJ 不支持该编号类型：${acc}`);
  signal?.throwIfAborted();
  const url = `https://ddbj.nig.ac.jp/resource/${kind}/${encodeURIComponent(acc)}.json`;
  const resp = await get(url, { signal, proxy: false, timeout: 12000, maxContentLength: 32 * 1024 * 1024 });
  if (resp?.status !== undefined && resp.status !== 200) {
    throw Object.assign(new Error(`DDBJ HTTP ${resp.status}`), { response: resp });
  }
  const payload = typeof resp?.data === 'string' ? JSON.parse(resp.data) : resp?.data;
  return parseDdbjResource(acc, payload);
}

async function ddbjRuns(accession, get, signal) {
  const parsed = await fetchDdbjResource(accession, get, signal);
  if (!parsed.runs.length) {
    throw Object.assign(new Error('DDBJ 返回空清单'), { metadataState: 'no_records' });
  }
  return {
    accession: parsed.accession,
    runs: parsed.runs,
    count: parsed.runs.length,
    projects: parsed.projects,
    complete: true,
    metadataSource: 'ddbj'
  };
}

async function ddbjParentProjects(accession, get, signal) {
  const parsed = await fetchDdbjResource(accession, get, signal);
  const parents = parsed.projects.length ? parsed.projects : parsed.studies;
  if (!parents.length) {
    throw Object.assign(new Error(`DDBJ 未找到 ${parsed.accession} 所属项目`), { metadataState: 'no_records' });
  }
  return parents.sort();
}

module.exports = { ddbjResourceKind, parseDdbjResource, fetchDdbjResource, ddbjRuns, ddbjParentProjects };
