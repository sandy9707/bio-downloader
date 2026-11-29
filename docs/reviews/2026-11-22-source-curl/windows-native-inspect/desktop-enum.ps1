$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue'
Add-Type @'
using System;using System.Text;using System.Runtime.InteropServices;
public class WinQA {
 public delegate bool Callback(IntPtr w,IntPtr p);
 [DllImport("user32.dll")]static extern bool EnumWindows(Callback c,IntPtr p);
 [DllImport("user32.dll")]static extern uint GetWindowThreadProcessId(IntPtr w,out uint p);
 [DllImport("user32.dll")]static extern bool IsWindowVisible(IntPtr w);
 [DllImport("user32.dll",CharSet=CharSet.Unicode)]static extern int GetWindowText(IntPtr w,StringBuilder b,int n);
 public static void List(uint pid){EnumWindows((w,p)=>{uint id;GetWindowThreadProcessId(w,out id);if(id==pid){var b=new StringBuilder(512);GetWindowText(w,b,512);System.IO.File.AppendAllText(@"C:\Users\we\AppData\Local\Temp\biodl-native-20261123-0738-a41d8f\window-actual.txt","HWND="+w+" PID="+id+" visible="+IsWindowVisible(w)+" title="+b+"\n");}return true;},IntPtr.Zero);}
}
'@
[WinQA]::List(29092) > 'C:\Users\we\AppData\Local\Temp\biodl-native-20261123-0738-a41d8f\window-enum.txt'
exit 0
