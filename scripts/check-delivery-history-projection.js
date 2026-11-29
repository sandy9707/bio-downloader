'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {createTransferLiveView}=require('../src/main/transfer-live-view');
const {createTransfersStore}=require('../src/main/transfers-store');
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'biodl-delivery-history-'));
try{
 const filename=path.join(temp,'transfers.json'),store=createTransfersStore(filename),view=createTransferLiveView();
 const task={originalIndex:801,name:'delivered.bin',url:'https://example.invalid/file',targetDir:'/final'};
 view.register(task);
 const delivery={status:'published-cleanup-failed',publishedPath:'/final/delivered.bin',contentVerified:true,automaticRedownload:false};
 view.update({index:801,status:'failed',savePath:delivery.publishedPath,speed:'文件已校验并交付；清理待处理，勿重复下载',verification:{status:'verified'},delivery});
 store.save(view.merge(store.read()));
 const disk=createTransfersStore(filename).read(),fresh=createTransferLiveView().merge(disk);
 assert.equal(fresh.failed.length,1);assert.deepEqual(fresh.failed[0].delivery,delivery);assert.equal(fresh.failed[0].verification.status,'verified');assert.equal(fresh.failed[0].savePath,delivery.publishedPath);
 const stale={active:[{...task,status:'downloading'}],completed:[],failed:[]};
 const merged=view.merge(stale);assert.equal(merged.active.length,0);assert.equal(merged.failed[0].delivery.automaticRedownload,false);
 console.log('DELIVERY_HISTORY_PROJECTION_OK: server-owned projection persists cleanup warning and verified content through store reopen/fresh projection; stale active cannot erase (not HTTP browser test)');
}finally{const absolute=fs.realpathSync(temp);assert.equal(path.dirname(absolute),fs.realpathSync(os.tmpdir()));assert(path.basename(absolute).startsWith('biodl-delivery-history-'));fs.rmSync(absolute,{recursive:true,force:true});}
