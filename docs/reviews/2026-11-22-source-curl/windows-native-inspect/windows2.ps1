$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue'
Add-Type @'
using System;using System.Text;using System.Runtime.InteropServices;
public class WinQA {
 public delegate bool Callback(IntPtr w,IntPtr p);
 [DllImport("user32.dll")]static extern bool EnumWindows(Callback c,IntPtr p);
 [DllImport("user32.dll")]static extern uint GetWindowThreadProcessId(IntPtr w,out uint p);
 [DllImport("user32.dll")]static extern bool IsWindowVisible(IntPtr w);
 [DllImport("user32.dll",CharSet=CharSet.Unicode)]static extern int GetWindowText(IntPtr w,StringBuilder b,int n);
 public static void List(uint pid){EnumWindows((w,p)=>{uint id;GetWindowThreadProcessId(w,out id);if(id==pid){var b=new StringBuilder(512);GetWindowText(w,b,512);Console.WriteLine("HWND="+w+" PID="+id+" visible="+IsWindowVisible(w)+" title="+b);}return true;},IntPtr.Zero);}
}
'@
[WinQA]::List(29092)
exit 0
