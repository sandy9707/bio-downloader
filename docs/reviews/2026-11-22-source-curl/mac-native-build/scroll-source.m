#import <Cocoa/Cocoa.h>
#import <ApplicationServices/ApplicationServices.h>
id at(AXUIElementRef e,CFStringRef k){CFTypeRef v=0;AXUIElementCopyAttributeValue(e,k,&v);return CFBridgingRelease(v);}
BOOL walk(AXUIElementRef e){NSString*r=at(e,kAXRoleAttribute),*t=at(e,kAXTitleAttribute);if([r isEqual:@"AXPopUpButton"]&&[t isEqual:@"GSA"]){AXError x=AXUIElementPerformAction(e,CFSTR("AXScrollToVisible"));printf("scroll=%d\n",x);return x==0;}for(id c in at(e,kAXChildrenAttribute))if(walk((__bridge AXUIElementRef)c))return YES;return NO;}
int main(int argc,char**argv){@autoreleasepool{return walk(AXUIElementCreateApplication(atoi(argv[1])))?0:1;}}
