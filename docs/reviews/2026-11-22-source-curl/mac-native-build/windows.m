#import <Cocoa/Cocoa.h>
int main(int argc,char**argv){@autoreleasepool{int pid=atoi(argv[1]);for(NSDictionary*w in CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionAll,kCGNullWindowID)))if([w[(id)kCGWindowOwnerPID]intValue]==pid) NSLog(@"%@",w);}}
