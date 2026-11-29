from pathlib import Path
import shutil,subprocess,json,hashlib,plistlib
T=Path(__file__).resolve().parent
B=Path('/Volumes/lev/Documents/app/闲鱼业务/BioDownloader-Lite-Rebuild/desktop-tauri/src-tauri/target/release/bundle/macos/test.app')
assert (T/'build-final-exit-code.txt').read_text().strip()=='0'
assert B.resolve()==Path('/Volumes/lev/Documents/app/闲鱼业务/BioDownloader-Lite-Rebuild/desktop-tauri/src-tauri/target/release/bundle/macos/test.app')
assert not (T/'test.app').exists()
shutil.move(str(B),str(T/'test.app'))
P=T/'test.app'; info=plistlib.loads((P/'Contents/Info.plist').read_bytes())
assert info['CFBundleIdentifier']=='com.biodl.downloader.lite.qa.sourcecurl20261122'
result=subprocess.run(['codesign','--verify','--deep','--strict',str(P)],capture_output=True,text=True)
(T/'signature-check.json').write_text(json.dumps({'exit':result.returncode,'stdout':result.stdout,'stderr':result.stderr},indent=2))
# The no-sign candidate is strictly local; apply an ad-hoc signature only when needed for launch.
if result.returncode:
 subprocess.run(['codesign','--force','--deep','--sign','-',str(P)],check=True)
 subprocess.run(['codesign','--verify','--deep','--strict',str(P)],check=True)
(T/'bundle-info.json').write_text(json.dumps(info,indent=2))
subprocess.run(['python3',str(T/'verify-package.py')],check=True)
print('CANDIDATE',P)
