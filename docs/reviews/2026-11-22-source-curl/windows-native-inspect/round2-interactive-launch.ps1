$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'
$r='C:\Users\we\AppData\Local\Temp\biodl-native-20261123-0738-a41d8f'
if((Resolve-Path $r).Path -ne $r){throw 'QA path mismatch'}
if(Get-NetTCPConnection -LocalPort 42958 -State Listen -ErrorAction SilentlyContinue){throw 'QA port occupied'}
$current=[Security.Principal.WindowsIdentity]::GetCurrent().Name
$explorers=@(Get-CimInstance Win32_Process -Filter "Name='explorer.exe'" | Where-Object {$_.SessionId -eq 1})
if($explorers.Count -ne 1){throw 'Ambiguous Explorer session'}
$owner=Invoke-CimMethod -InputObject $explorers[0] -MethodName GetOwner
if("$($owner.Domain)\$($owner.User)" -ine $current -or $current -ine 'they\we'){throw 'Explorer is not current authorized WE user'}
Add-Type @'
using System; using System.Runtime.InteropServices;
public class QALaunch {
 [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)] public struct SI { public int cb; public string reserved,desktop,title; public int x,y,xs,ys,xc,yc,fill,flags; public short show,reserved2; public IntPtr reservedPtr,hIn,hOut,hErr; }
 [StructLayout(LayoutKind.Sequential)] public struct PI {public IntPtr process,thread; public uint pid,tid;}
 [DllImport("kernel32.dll",SetLastError=true)] static extern IntPtr OpenProcess(uint a,bool inherit,uint pid);
 [DllImport("advapi32.dll",SetLastError=true)] static extern bool OpenProcessToken(IntPtr p,uint access,out IntPtr t);
 [DllImport("advapi32.dll",SetLastError=true)] static extern bool DuplicateTokenEx(IntPtr t,uint access,IntPtr attr,int level,int type,out IntPtr duplicate);
 [DllImport("advapi32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool CreateProcessWithTokenW(IntPtr token,uint logon,string app,string cmd,uint flags,IntPtr env,string cwd,ref SI si,out PI pi);
 [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr h,uint ms);
 [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr h,out uint code);
 [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
 static void Check(bool ok){if(!ok)throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());}
 public static uint Start(uint explorer,string root){IntPtr p=IntPtr.Zero,t=IntPtr.Zero,d=IntPtr.Zero;PI pi=new PI();try{p=OpenProcess(0x1000,false,explorer);Check(p!=IntPtr.Zero);Check(OpenProcessToken(p,0x0002|0x0008,out t));Check(DuplicateTokenEx(t,0x02000000,IntPtr.Zero,2,1,out d));SI si=new SI();si.cb=Marshal.SizeOf(si);si.desktop="winsta0\\default";string exe="C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";Check(CreateProcessWithTokenW(d,0,exe,"\""+exe+"\" -NoProfile -ExecutionPolicy Bypass -File \""+root+"\\launch.ps1\"",0x01000000,IntPtr.Zero,root,ref si,out pi));WaitForSingleObject(pi.process,15000);uint code;GetExitCodeProcess(pi.process,out code);Console.WriteLine("launcherExit="+code);return pi.pid;}finally{if(pi.thread!=IntPtr.Zero)CloseHandle(pi.thread);if(pi.process!=IntPtr.Zero)CloseHandle(pi.process);if(d!=IntPtr.Zero)CloseHandle(d);if(t!=IntPtr.Zero)CloseHandle(t);if(p!=IntPtr.Zero)CloseHandle(p);}}
}
'@
$id=[QALaunch]::Start([uint32]$explorers[0].ProcessId,$r)
@{launcherPid=$id;explorerPid=$explorers[0].ProcessId;user=$current;root=$r} | ConvertTo-Json | Tee-Object -FilePath "$r\launch-record.json"
