from pathlib import Path
import shutil,hashlib,json,subprocess
T=Path(__file__).resolve().parent
R=Path('/Volumes/lev/Documents/app/闲鱼业务/BioDownloader-Lite-Rebuild')
S=T/'source'
for name in ['main.js','renderer.js','preload.js','index.html','speedtest.html','shared','img','logo.png','src','packages','package.json','desktop-tauri','tests','scripts']:
 p=R/name;d=S/name
 if p.is_dir():shutil.copytree(p,d,dirs_exist_ok=True,ignore=shutil.ignore_patterns('target','node_modules','resources','ui','__pycache__','.DS_Store'))
 else:shutil.copy2(p,d)
subprocess.run(['python3',str(S/'desktop-tauri/scripts/stage.py'),'--runtime',str(R/'desktop-tauri/src-tauri/resources/runtime'),'--modules',str(R/'desktop-tauri/src-tauri/resources/app/node_modules'),'--platform','darwin','--engines',str(R/'desktop-tauri/src-tauri/resources/app/src/bin/darwin')],check=True)
manifest={}
for p in S.rglob('*'):
 if p.is_file() and not any(x in p.relative_to(S).parts for x in ['node_modules','resources','ui','__pycache__']):
  manifest[str(p.relative_to(S))]=hashlib.sha256(p.read_bytes()).hexdigest()
(T/'source-sha256-final.json').write_text(json.dumps(manifest,indent=2))
(T/'git-status-final.txt').write_bytes(subprocess.check_output(['git','status','--short'],cwd=R))
print('FINAL_STAGE',len(manifest))
