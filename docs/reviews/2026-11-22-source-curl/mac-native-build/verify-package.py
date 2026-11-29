from pathlib import Path
import json,hashlib,shutil,subprocess,os
T=Path(__file__).resolve().parent
S=T/'source'
A=T/'test.app/Contents/Resources/resources/app'
R=A.parent/'runtime'
assert A.is_dir()
hashfile=lambda p:hashlib.sha256(p.read_bytes()).hexdigest()
manifest={str(p.relative_to(A)):hashfile(p) for p in A.rglob('*') if p.is_file() and 'node_modules' not in p.parts}
(T/'package-sha256.json').write_text(json.dumps(manifest,indent=2))
matched=[]
for section in ['main.js','shared','src/main','src/download']:
 p=S/section
 for f in ([p] if p.is_file() else p.rglob('*')):
  if f.is_file():
   rel=f.relative_to(S);assert hashfile(f)==hashfile(A/rel),str(rel);matched.append(str(rel))
assert hashfile(S/'renderer.js')==hashfile(S/'desktop-tauri/ui/renderer.js')
(T/'package-source-match.json').write_text(json.dumps({'matched':matched,'rendererStagedSHA256':hashfile(S/'desktop-tauri/ui/renderer.js'),'nativeExecutableSHA256':hashfile(T/'test.app/Contents/MacOS/biodownloader-lite'),'runtimeSHA256':hashfile(R)},indent=2))
Q=T/'package-tests';Q.mkdir(exist_ok=True)
files=['tests/source-engine-policy.test.cjs','tests/curl-range-loopback.test.cjs','scripts/check-native-app.js','scripts/check-source-curl-loopback.js']
for rel in files:
 text=(S/rel).read_text()
 # Only adapt test location: all product modules and worker resolution come from the candidate app.
 text=text.replace("require('../src/", "require('"+str(A/'src')+'/')
 text=text.replace("require('../shared/", "require('"+str(A/'shared')+'/')
 text=text.replace("require('../main')", "require("+json.dumps(str(A/'main.js'))+")")
 text=text.replace("path.join(__dirname,'../shared/download-engine-policy.js')", json.dumps(str(A/'shared/download-engine-policy.js')))
 (Q/Path(rel).name).write_text(text)
env=dict(os.environ,TMPDIR=str(T/'tmp'),BIODL_LITE_DATA_DIR=str(T/'test-profile'),NODE_PATH=str(A/'node_modules'))
commands=[['--test',str(Q/'source-engine-policy.test.cjs'),str(Q/'curl-range-loopback.test.cjs')],[str(Q/'check-source-curl-loopback.js')]]
for i,args in enumerate(commands):
 result=subprocess.run([str(R),*args],env=env,cwd=Q,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,text=True)
 (T/f'package-tests-{i}.log').write_text(result.stdout);print(result.stdout);assert result.returncode==0,result.returncode
print('PACKAGE_VERIFIED',len(matched))
