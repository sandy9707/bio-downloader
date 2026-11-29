/* Capability fixture only, not a shipped repair engine. Own every z_stream;
 * never access Node/Electron private zlib handles. */
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <zlib.h>
#define SIZE (1024 * 1024)
int main(void) {
 unsigned char *raw=malloc(SIZE), *compressed=malloc(SIZE*2), *first=malloc(SIZE), *second=malloc(SIZE);
 assert(raw&&compressed&&first&&second);
 unsigned int state=17;
 for(unsigned int i=0;i<SIZE;i++){state=state*1664525u+1013904223u;raw[i]=(unsigned char)(state>>24);}
 z_stream def={0};assert(deflateInit2(&def,1,Z_DEFLATED,31,8,Z_DEFAULT_STRATEGY)==Z_OK);
 def.next_in=raw;def.avail_in=SIZE;def.next_out=compressed;def.avail_out=SIZE*2;
 assert(deflate(&def,Z_FINISH)==Z_STREAM_END);unsigned long compressed_size=def.total_out;
 assert(deflateEnd(&def)==Z_OK);
 z_stream decoder={0},checkpoint={0},restored={0};assert(inflateInit2(&decoder,31)==Z_OK);
 decoder.next_in=compressed;decoder.avail_in=65536;decoder.next_out=first;decoder.avail_out=SIZE;
 assert(inflate(&decoder,Z_NO_FLUSH)==Z_OK);assert(decoder.avail_in==0);
 unsigned long input_offset=decoder.total_in, output_offset=decoder.total_out;
 assert(output_offset>0&&output_offset<SIZE);
 assert(inflateCopy(&checkpoint,&decoder)==Z_OK);
 /* Finish the original, then destroy it: checkpoint owns independent state. */
 decoder.next_in=compressed+input_offset;decoder.avail_in=(uInt)(compressed_size-input_offset);
 assert(inflate(&decoder,Z_FINISH)==Z_STREAM_END);assert(decoder.total_out==SIZE);
 assert(memcmp(first,raw,SIZE)==0);assert(inflateEnd(&decoder)==Z_OK);
 /* Pointers are caller-owned. Restore checkpoint with explicitly rebound I/O,
  * not a raw struct memcpy or compressed-offset-only restart. */
 assert(inflateCopy(&restored,&checkpoint)==Z_OK);assert(inflateEnd(&checkpoint)==Z_OK);
 memcpy(second,first,output_offset);
 restored.next_in=compressed+input_offset;restored.avail_in=(uInt)(compressed_size-input_offset);
 restored.next_out=second+output_offset;restored.avail_out=(uInt)(SIZE-output_offset);
 assert(inflate(&restored,Z_FINISH)==Z_STREAM_END);assert(restored.total_out==SIZE);
 assert(memcmp(second,raw,SIZE)==0);assert(inflateEnd(&restored)==Z_OK);
 printf("ZLIB_CHECKPOINT_CAPABILITY_OK: zlib %s, real independent inflateCopy; resumed at %lu compressed bytes / %lu decoded bytes with exact output\n",zlibVersion(),input_offset,output_offset);
 free(raw);free(compressed);free(first);free(second);return 0;
}
