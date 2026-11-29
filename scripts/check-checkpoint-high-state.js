'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os'),zlib=require('node:zlib'),{spawnSync}=require('node:child_process');
(async()=>{const root=await fs.mkdtemp(path.join(os.tmpdir(),'biodl-high-state-'));try{
 const base=3221225489,raw=Buffer.alloc(30000,65),gzip=zlib.gzipSync(raw,{level:0}),split=15000;
 const filename=path.join(root,'高偏移 gzip.bin'),source=path.join(root,'state.c'),binary=path.join(root,'state');
 const fd=await fs.open(filename,'wx');try{await fd.write(gzip,0,gzip.length,base);}finally{await fd.close();}
 const stat=await fs.stat(filename);assert(stat.blocks*512<1024*1024);
 await fs.writeFile(source,`#define main original_worker_main
#include ${JSON.stringify(path.resolve(__dirname,'../src/main/fastq-checkpoint-helper.c'))}
#undef main
#include <assert.h>
int main(int argc,char **argv){
 assert(argc==2);Worker w;memset(&w,0,sizeof(w));w.fd=open(argv[1],O_RDONLY);assert(w.fd>=0);w.size=UINT64_C(${base+gzip.length});
 assert(lseek(w.fd,(off_t)UINT64_C(${base}),SEEK_SET)==(off_t)UINT64_C(${base}));
 assert(read(w.fd,w.input,${split})==${split});assert(inflateInit2(&w.active,31)==Z_OK);w.active_live=1;
 unsigned char decoded[40000];w.active.next_in=w.input;w.active.avail_in=${split};w.active.next_out=decoded;w.active.avail_out=sizeof(decoded);
 assert(inflate(&w.active,Z_NO_FLUSH)==Z_OK);assert(w.active.avail_in==0);size_t prefix=w.active.total_out;assert(prefix>0&&prefix<${raw.length});
 w.offset=UINT64_C(${base+split});assert(save(&w)==1);
 /* Consume real suffix to mutate the active decoder beyond the saved state. */
 assert(refill(&w)==1);uInt suffix=w.active.avail_in;w.active.next_out=decoded+prefix;w.active.avail_out=sizeof(decoded)-(uInt)prefix;
 assert(inflate(&w.active,Z_FINISH)==Z_STREAM_END);assert(w.active.total_out==${raw.length});w.offset+=suffix;w.input_bytes=${gzip.length};
 assert(candidate(&w,STRUCTURE)==0);assert(w.offset==UINT64_C(${base+split}));assert(w.rewound_bytes==suffix);assert(w.active.total_out==prefix);
 assert(refill(&w)==1);assert(w.active.avail_in==suffix);w.active.next_out=decoded+prefix;w.active.avail_out=sizeof(decoded)-(uInt)prefix;
 assert(inflate(&w.active,Z_FINISH)==Z_STREAM_END);assert(w.active.total_out==${raw.length});for(size_t i=0;i<${raw.length};i++)assert(decoded[i]=='A');
 clear_ring(&w);assert(inflateEnd(&w.active)==Z_OK);assert(close(w.fd)==0);puts("HIGH_OFFSET_REAL_STATE_OK");return 0;
}
`);
 const built=spawnSync('cc',['-std=c11','-O2','-Wall','-Wextra','-Werror',source,'-lz','-o',binary],{encoding:'utf8',timeout:60000});assert.ifError(built.error);assert.equal(built.status,0,built.stderr);
 const run=spawnSync(binary,[filename],{input:'resume\n',encoding:'utf8',timeout:10000});assert.ifError(run.error);assert.equal(run.status,0,run.stderr);assert.match(run.stdout,/HIGH_OFFSET_REAL_STATE_OK/);const event=JSON.parse(run.stdout.split('\n')[0]);assert.equal(event.start,base+split);assert.equal(event.end,base+gzip.length);
 console.log('CHECKPOINT_HIGH_STATE_OK: real mid-gzip inflateCopy restored after decoder advanced to EOF, original candidate seek/refill beyond3GiB, complete decoded bytes checked; sparse placement not a3GiB prefix scan');
 }finally{const resolved=await fs.realpath(root);assert.equal(path.dirname(resolved),await fs.realpath(os.tmpdir()));assert(path.basename(resolved).startsWith('biodl-high-state-'));await fs.rm(resolved,{recursive:true,force:true});}})().catch(error=>{console.error(error);process.exitCode=1;});
