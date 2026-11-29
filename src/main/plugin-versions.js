'use strict';

// Display upstream releases only. Installation remains a separate user action.
const sources = {
  aria2: ['https://api.github.com/repos/aria2/aria2/releases/latest', 'tag_name', /^release-(\d+(?:\.\d+)+)$/],
  axel: ['https://api.github.com/repos/axel-download-accelerator/axel/releases/latest', 'tag_name', /^v?(\d+(?:\.\d+)+)$/],
  curl: ['https://api.github.com/repos/curl/curl/releases/latest', 'tag_name', /^curl-(\d+(?:_\d+)+)$/],
  ssh: ['https://registry.npmjs.org/ssh2/latest', 'version', /^(\d+(?:\.\d+)+)$/],
  native: ['https://biodown.ye.aimeals.cn/downloads/lite/tauri/stable/latest.json', 'version', /^(\d+(?:\.\d+)+)$/]
};
let cached, expires = 0, pending;
async function check([id, [url, field, pattern]]) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(6000), headers: { 'User-Agent': 'BioDownloader-Lite-Plugin-Check' } });
    if (!response.ok) return [id, null];
    const data = await response.json();
    const match = pattern.exec(String(data[field] || ''));
    return [id, match ? match[1].replace(/_/g, '.') : null];
  } catch { return [id, null]; }
}
async function getPluginVersions() {
  if (cached && Date.now() < expires) return cached;
  if (!pending) pending = Promise.all(Object.entries(sources).map(check)).then(entries => {
    cached = Object.fromEntries(entries);
    expires = Date.now() + (entries.some(([, version]) => !version) ? 30_000 : 3_600_000);
    return cached;
  }).finally(() => { pending = null; });
  return pending;
}
module.exports = { getPluginVersions };
