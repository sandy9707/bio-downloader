'use strict';
// Loaded into the native worker by the test process. The worker still verifies
// ranges/ETags and writes real journal, part and destination files on disk.
if (!require('node:worker_threads').isMainThread) {
  const { Readable } = require('node:stream');
  const data = require('node:fs').readFileSync(process.env.DISPATCH_FIXTURE_FILE);
  require('axios').defaults.adapter = async config => {
    require('node:assert/strict').equal(config.url, 'https://source.invalid/sample');
    const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(config.headers.Range).map(Number);
    if (end > start) await new Promise(resolve => setTimeout(resolve, 700));
    return { status: 206, headers: { etag: '"fixture"', 'content-range': `bytes ${start}-${end}/${data.length}`,
      'content-length': String(end - start + 1) }, data: Readable.from([data.subarray(start, end + 1)]) };
  };
}
