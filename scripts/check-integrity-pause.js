'use strict';
const assert=require('node:assert/strict');const {getEventListeners}=require('node:events');const {waitIntegrityResume}=require('../src/main/integrity-pause');
(async()=>{
 const original=()=>{},entry={wake:original},controller=new AbortController();
 let wait=waitIntegrityResume(entry,controller.signal);assert.equal(getEventListeners(controller.signal,'abort').length,1);entry.wake();await wait;assert.equal(entry.wake,original);assert.equal(getEventListeners(controller.signal,'abort').length,0);
 const timeout=Object.assign(Error('deadline'),{code:'REPAIR_TIME_BUDGET_EXCEEDED'});wait=waitIntegrityResume(entry,controller.signal);const rejection=assert.rejects(wait,error=>error===timeout);controller.abort(timeout);await rejection;assert.equal(entry.wake,original);assert.equal(getEventListeners(controller.signal,'abort').length,0);
 await assert.rejects(waitIntegrityResume(entry,controller.signal),error=>error===timeout);
 const nextController=new AbortController();wait=waitIntegrityResume(entry,nextController.signal);const newer=()=>{};entry.wake=newer;const rejected=assert.rejects(wait);nextController.abort();await rejected;assert.equal(entry.wake,newer);
 console.log('INTEGRITY_PAUSE_ABORT_OK: original wake resume, timeout identity, listener cleanup, already-aborted and newer waiter preservation');
})().catch(error=>{console.error(error);process.exitCode=1;});
