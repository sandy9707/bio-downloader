'use strict';
const assert=require('node:assert/strict'),path=require('node:path'),{constants}=require('node:fs'),{spawnSync}=require('node:child_process');
if(!['darwin','linux'].includes(process.platform)||!constants.O_NONBLOCK||!constants.O_NOFOLLOW){console.error('TAIL_POSIX_SUITE_UNSUPPORTED: requires native POSIX nofollow/nonblocking and mkfifo; not a Windows pass');process.exitCode=1;}
else{
 for(const script of ['check-fastq-tail-open.js','check-fastq-final-safe-open.js','check-integrity-safe-close.js','check-fastq-tail-diagnosis.js','check-fastq-tail-candidate.js','check-fastq-tail-candidate-state.js','check-fastq-tail-state-fifo.js','check-fastq-tail-experiment.js']){
  const result=spawnSync(process.execPath,[path.join(__dirname,script)],{encoding:'utf8',timeout:30000,maxBuffer:1024*1024});if(result.stdout)process.stdout.write(result.stdout);if(result.stderr)process.stderr.write(result.stderr);assert.ifError(result.error);assert.equal(result.status,0,script+' failed');
 }
 console.log('TAIL_POSIX_SUITE_OK: eight bounded isolated checks, no external downloads, no publication; current host only');
}
