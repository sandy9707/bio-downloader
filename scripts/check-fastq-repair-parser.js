'use strict';
const assert = require('node:assert/strict');
const { FastqParser } = require('../src/main/fastq-repair-parser');
function parse(text, options) { const p = new FastqParser(options); const data = Buffer.from(text); for (let i=0;i<data.length;i+=3) p.push(data.subarray(i,i+3)); return p.end(); }
assert.equal(parse('@r\r\nACGTRYSWKMBDHVN\r\n+\r\n!!!!!!!!!!!!!!!\r\n').records,1);
assert.equal(parse('@r\nACGT\n+\n@+!!').records,1);
assert.equal(parse('@r\nAC\n+\n!!\n@s\nTG\n+\n##\n').records,2);
for(const text of ['@r\nAC\n+\n!\n','r\nAC\n+\n!!\n','@r\nAC\n-\n!!\n','@r\nAC\n+\n','@r\n\n+\n\n'])assert.throws(()=>parse(text),{code:'FASTQ_STRUCTURE_INVALID'});
assert.throws(()=>parse('@r\nACZ\n+\n!!!\n'),{code:'FASTQ_PROFILE_UNSUPPORTED'});
assert.throws(()=>parse('@longheader\nAC\n+\n!!\n',{maxLineBytes:4}),{code:'FASTQ_RESOURCE_LIMIT'});
console.log('FASTQ_REPAIR_PARSER_OK: chunk boundaries, CRLF/IUPAC/quality @+, optional final LF, malformed vs unsupported vs limits');
