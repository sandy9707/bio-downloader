import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { mountSourceAuthorization } from '../source-authorization.mjs';
import { controlReason, COMMANDS } from '../state.mjs';
function fixture() {
 const node = () => ({ value:'', handlers:{}, addEventListener(k,f){this.handlers[k]=f;}, focus(){} });
 const panel=node(), form=node(), input=node(), cancel=node(), label=node(), calls=[], messages=[];
 let task={process_epoch:'a',key:{id:'one',generation:2},name:'file',state:'paused',needs_authorization:true}, finish, fail;
 const options={connected:true,ready:true,hasRequest:false};
 const bridge=(command,args)=>{calls.push([command,args]); return new Promise((resolve,reject)=>{finish=resolve;fail=reject;});};
 const controller=mountSourceAuthorization({panel,form,input,cancel,label,current:()=>task,allowed:t=>!controlReason(t,'authorize',options),invoke:bridge,sync:async()=>{task={...task,needs_authorization:false};},report:(...m)=>messages.push(m)});
 return {panel,form,input,cancel,label,calls,messages,controller,options,bridge,get task(){return task;},set task(t){task=t;},finish:()=>finish(),fail:()=>fail(Error('SECRET URL must not be shown')),submit:()=>form.handlers.submit({preventDefault(){}})};
}
test('explicit submit clears URL, native refreshed snapshot enables separate resume only',async()=>{
 const f=fixture(); assert.equal(controlReason(f.task,'authorize',f.options),'');
 f.controller.open(f.task); assert.equal(f.calls.length,0);
 f.input.value='https://example.invalid/data?fixture=original'; const pending=f.submit();
 assert.equal(f.input.value,''); assert.equal(f.calls.length,1);
 assert.deepEqual(f.calls[0],['reauthorize_transfer_source',{request:{key:{id:'one',generation:2},url:'https://example.invalid/data?fixture=original'}}]);
 assert.notEqual(controlReason(f.task,'resume',f.options),'');
 f.finish(); await pending;
 assert.equal(f.panel.hidden,true); assert.equal(controlReason(f.task,'resume',f.options),'');
 assert.equal(f.calls.length,1); // authorization never invokes resume
 f.bridge(COMMANDS.resume,{key:f.task.key}); assert.equal(f.calls[1][0],'resume_transfer');
 const app=await readFile(new URL('../app.js',import.meta.url),'utf8');
 assert.match(app,/if \(action === 'authorize'\) \{ sourceAuthorization.open\(task\); return; \}/);
 assert.match(app,/await invoke\(COMMANDS\[action\], args\)/);
 const lib=await readFile(new URL('../../src-tauri/src/lib.rs',import.meta.url),'utf8');
 assert.match(lib,/tauri_adapter::reauthorize_transfer_source/);
 const validation=await readFile(new URL('../../src-tauri/src/native_ui_validation.rs',import.meta.url),'utf8');
 assert.doesNotMatch(validation,/reauthorize_transfer_source/);
});
test('cancel, task switch, stale generation, and fixed-safe rejection clear sensitive input',async()=>{
 const f=fixture(); f.controller.open(f.task); f.input.value='old'; f.cancel.handlers.click(); assert.equal(f.input.value,''); assert.equal(f.calls.length,0);
 f.controller.open(f.task); f.input.value='old'; f.controller.open({...f.task,key:{id:'two',generation:2}}); assert.equal(f.input.value,'');
 f.controller.open(f.task); f.input.value='https://example.invalid/old'; const pending=f.submit();
 f.task={...f.task,key:{id:'one',generation:3}}; f.controller.reconcile(); f.finish(); await pending;
 assert.equal(f.panel.hidden,true); assert.equal(f.messages.length,0); assert.equal(f.task.needs_authorization,true);
 f.controller.open(f.task); f.input.value='https://example.invalid/new'; const rejected=f.submit(); f.fail(); await rejected;
 assert.equal(f.input.value,''); assert.doesNotMatch(JSON.stringify(f.messages),/SECRET|https/);
});
