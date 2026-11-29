'use strict';
// Exercise original export functions in an offline VM with actual file streams.
const assert = require('assert/strict'), fs = require('fs'), path = require('path'), os = require('os'), vm = require('vm');
const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
const start = source.indexOf('const sleep = (ms)'), end = source.indexOf("ipcMain.handle('parse-curl'", start);
assert(start >= 0 && end > start);
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'biodl-export-'));
async function run(mode) {
  const dir = path.join(temp, mode); fs.mkdirSync(dir);
  const events = [], requests = [];
  const context = { fs, path, console, URL, setTimeout: callback => { callback(); },
    sanitizePathSegment: name => name.replace(/[^a-zA-Z0-9_.-]/g, '_'),
    axios: { get: async (url, options) => {
      assert.equal(options.proxy, false); const u = new URL(url); requests.push(u);
      if (u.searchParams.get('retstart') === '999999999') return { status: 400, data: 'History includes 2 records' };
      if (mode === '429' || mode === '404') return { status: Number(mode), data: 'error invalid no items' };
      return { status: 200, data: mode === 'mismatch' ? 'LOCUS first\n//\n' : 'LOCUS first\n//\nLOCUS second\n//\n' };
    } }
  };
  vm.createContext(context); vm.runInContext(source.slice(start, end), context);
  const parsed = { url: 'https://www.ncbi.nlm.nih.gov/sviewer/viewer.fcgi?db=nuccore&query_key=1', cookie: ['WebEnv', 'offline-fixture'].join('='), headers: [] };
  const filename = path.join(dir, 'ncbi_nuccore_qk1.gb');
  if (mode === 'existing') fs.writeFileSync(filename, 'original');
  const promise = context.downloadNcbiPaginated(parsed, dir, event => events.push(event));
  if (mode === 'ok') { const result = await promise; assert(result.success); assert.equal(fs.readFileSync(filename, 'utf8'), 'LOCUS first\n//\nLOCUS second\n//\n'); }
  else {
    await assert.rejects(promise, mode === 'existing' ? /EEXIST/ : mode === 'mismatch' ? /官方总数/ : /HTTP/);
    assert(!events.some(event => event.status === 'completed'));
    if (mode === 'existing') assert.equal(fs.readFileSync(filename, 'utf8'), 'original');
    if (mode === '429' || mode === '404') { assert.equal(requests.length, 2); assert(!fs.existsSync(filename)); }
    if (mode === 'mismatch') assert(fs.existsSync(filename), 'mismatched export evidence retained');
  }
}
(async () => { for (const mode of ['ok', 'existing', '429', '404', 'mismatch']) await run(mode); console.log('NCBI export checks passed: complete bytes, exclusive output, 429/404 not EOF, mismatch not completed (offline).'); })()
.catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {
  const absolute = fs.realpathSync(temp), root = fs.realpathSync(os.tmpdir());
  assert(path.dirname(absolute) === root && path.basename(absolute).startsWith('biodl-export-'));
  fs.rmSync(absolute, { recursive: true, force: true });
});
