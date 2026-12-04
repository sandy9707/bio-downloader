'use strict';
// INSDC projects on the official CNCB BioProject page declare their experiment
// total. Each experiment has a static Run table. The generic GSA search page
// mixes record types and is never evidence of a complete Run collection.
const origin = 'https://ngdc.cncb.ac.cn';
function failure(state, message) { return Object.assign(new Error(message), { metadataState: state }); }
function document(html, load) {
  if (/SecurityCheck|Verifying your browser|captcha/i.test(html)) throw failure('verification_required', 'CNCB 需要浏览器验证');
  if (typeof html !== 'string' || !/<\/html>\s*$/i.test(html)) throw failure('truncated', 'CNCB 页面截断');
  const $ = load(html);
  if ($('a[rel~=next], .pagination, .pager, [data-pagination=true], [data-side-pagination=server]').length) throw failure('pagination', 'CNCB 元数据含分页，不能采用当前页');
  return $;
}
function labelledCell($, labels) {
  const label = $('th').filter((_, th) => labels.test($(th).text().trim()));
  if (label.length !== 1) return '';
  const cell = label.next('td'), value = cell.text().trim();
  const link = cell.children('a[href]');
  if (link.length && /^PRJ/.test(value) && new URL(link.attr('href'), origin + '/gsa/').href !== `${origin}/bioproject/browse/insdc/${value}`) return '';
  return value;
}
function accessionLink($, cell, directory, pattern) {
  const anchor = cell.children('a[href]');
  if (anchor.length !== 1) throw failure('incomplete', 'CNCB 记录缺少唯一编号链接');
  const url = new URL(anchor.attr('href'), origin + directory);
  const match = pattern.exec(url.pathname);
  if (url.origin !== origin || url.search || url.hash || !match || match[1] !== anchor.text().trim()) throw failure('invalid', 'CNCB 编号或链接与记录不符');
  return { accession: match[1], url: origin + url.pathname };
}
async function cncbProjectRuns(accession, page, load, signal) {
  const url = `${origin}/bioproject/browse/insdc/${accession}`;
  const $ = document(await page(url, {}, {signal}), load);
  if (labelledCell($, /^(?:项目编号|BioProject(?: accession)?|Project accession)$/i) !== accession) throw failure('invalid', 'CNCB 项目编号不匹配');
  const table = $('#gwh');
  const header = table.find('td').filter((_, cell) => /^(?:Experiment|实验)\s*\(/i.test($(cell).text().trim()));
  const count = header.length === 1 && /^(?:Experiment|实验)\s*\(\s*(\d+)\s*\)/i.exec(header.text().trim());
  const rows = table.find('tr[id^="exp_open_"]');
  if (!count || rows.length !== Number(count[1])) throw failure('incomplete', 'CNCB 项目实验总数与列表不符，可能截断或分页');
  const experiments = rows.toArray().map(row => accessionLink($, $(row).children('td').first(), '/bioproject/', /^\/gsa\/browse\/insdc\/[SED]RA\d+\/([SED]RX\d+)$/));
  if (new Set(experiments.map(e => e.accession)).size !== experiments.length) throw failure('invalid', 'CNCB 项目含重复实验');
  if (experiments.length > 16) throw failure('incomplete', 'CNCB 项目实验数较多，跳过逐页展开以由直连索引源返回');
  const runs = new Set();
  const limit = Math.min(6, experiments.length);
  let nextIdx = 0;
  await Promise.all(Array.from({ length: limit }, async () => {
    while (nextIdx < experiments.length) {
      const experiment = experiments[nextIdx++];
      signal.throwIfAborted();
      const detail = document(await page(experiment.url, {Referer:url}, {signal}), load);
      if (labelledCell(detail, /^(?:项目编号|BioProject(?: accession)?|Project accession)$/i) !== accession ||
          labelledCell(detail, /^(?:实验编号|Experiment(?: accession)?)$/i) !== experiment.accession) throw failure('invalid', 'CNCB 实验归属与项目不匹配');
      const runHeader = detail('th').filter((_, th) => /^(?:Run编号|Run(?: accession)?)$/i.test(detail(th).text().trim()));
      const runTable = runHeader.closest('table');
      const runRows = runTable.children('tbody').children('tr').filter((_, tr) => tr !== runHeader.parent()[0]);
      if (runHeader.length !== 1 || !runRows.length) throw failure('incomplete', 'CNCB 实验未提供完整 Run 表');
      for (const tr of runRows.toArray()) {
        const item = accessionLink(detail, detail(tr).children('td').first(), '/gsa/', /^\/gsa\/browse\/insdc\/[SED]RA\d+\/([SED]RR\d+)$/);
        if (item.url.slice(0,item.url.lastIndexOf('/')) !== experiment.url.slice(0,experiment.url.lastIndexOf('/')) || runs.has(item.accession)) throw failure('invalid', 'CNCB Run 提交编号不匹配或重复');
        runs.add(item.accession);
      }
    }
  }));
  return { accession, runs:[...runs], count:runs.size, recordCount:experiments.length, complete:true, metadataSource:'cncb' };
}
module.exports = { cncbProjectRuns };
