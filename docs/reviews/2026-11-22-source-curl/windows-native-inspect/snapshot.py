from pathlib import Path
import json,hashlib,zipfile,subprocess
root=Path(__file__).resolve().parents[4]
out=root/'docs/reviews/2026-11-22-source-curl'
items=['main.js','renderer.js','index.html','speedtest.html','preload.js','package.json','shared','src','packages/cli','img','logo.png','icons','desktop-tauri/scripts','desktop-tauri/sidecar','desktop-tauri/windows','desktop-tauri/updater','desktop-tauri/src-tauri/src','desktop-tauri/src-tauri/icons','desktop-tauri/src-tauri/capabilities','desktop-tauri/src-tauri/Cargo.toml','desktop-tauri/src-tauri/Cargo.lock','desktop-tauri/src-tauri/build.rs','desktop-tauri/src-tauri/tauri.conf.json']
manifest=[]
with zipfile.ZipFile(out/'windows-native-source.zip','x',zipfile.ZIP_DEFLATED) as z:
 for item in items:
  p=root/item
  for f in sorted(p.rglob('*')) if p.is_dir() else [p]:
   rel=f.relative_to(root)
   if not f.is_file() or '__pycache__' in rel.parts or rel.parts[:2]==('src','bin'):continue
   data=f.read_bytes();z.writestr(rel.as_posix(),data);manifest.append({'path':rel.as_posix(),'size':len(data),'sha256':hashlib.sha256(data).hexdigest()})
(out/'windows-native-manifest.json').write_text(json.dumps(manifest,indent=2)+'\n')
r=subprocess.run(['git','status','--short'],cwd=root,capture_output=True,text=True,check=True)
(out/'windows-native-dirty-status.txt').write_text(r.stdout)
print(root,len(manifest))
