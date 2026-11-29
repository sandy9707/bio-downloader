import subprocess,base64,pathlib,hashlib,json
ROOT=pathlib.Path('/Volumes/lev/Documents/app/闲鱼业务/BioDownloader-Lite-Rebuild')
OUT=ROOT/'docs/reviews/2026-11-22-source-curl'
REMOTE=r'C:\Users\we\AppData\Local\Temp\biodl-curl-20261122-2037-8f5c2a'
SSH=['ssh','-oBatchMode=yes','-oStrictHostKeyChecking=yes','-oConnectTimeout=8','WE@192.168.50.140']
def ps(script,label):
    script="$ProgressPreference='SilentlyContinue'; $ErrorActionPreference='Stop'; "+script
    r=subprocess.run(SSH+['powershell -NoProfile -NonInteractive -EncodedCommand '+base64.b64encode(script.encode('utf-16le')).decode()],capture_output=True)
    (OUT/f'windows140-2037-{label}.stdout.txt').write_bytes(r.stdout)
    (OUT/f'windows140-2037-{label}.stderr.txt').write_bytes(r.stderr)
    print(r.stdout.decode('utf-8','replace')); print('SSH_EXIT',r.returncode)
    if r.returncode: print(r.stderr.decode('utf-8','replace'))
    return r.returncode
FILES=['src/main/native-transfer/'+x for x in ['index.js','journal.js','curl-range.js','cncb-recovery.js','proxy-agent.js']]+['src/main/native-download.js','src/main/native-transfer-worker.js','src/main/download-diagnostics.js','tests/curl-range-loopback.test.cjs']
if __name__=='__main__':
    assert ps(f"if(Test-Path '{REMOTE}'){{throw 'unique root already exists'}}; New-Item -ItemType Directory -Path '{REMOTE}\\src\\main\\native-transfer','{REMOTE}\\tests','{REMOTE}\\tmp' | Select-Object FullName",'create')==0
    manifest=[]
    for name in FILES:
        data=(ROOT/name).read_bytes(); dest=REMOTE+'\\'+name.replace('/','\\')
        r=subprocess.run(['scp','-oBatchMode=yes','-oStrictHostKeyChecking=yes','-oConnectTimeout=8',str(ROOT/name),'WE@192.168.50.140:'+dest.replace('\\','/')])
        assert r.returncode==0
        assert (ROOT/name).read_bytes()==data, 'source changed during copy'
        assert ps(f"$h=(Get-FileHash -Algorithm SHA256 '{dest}').Hash; Write-Output $h; if($h -ne '{hashlib.sha256(data).hexdigest()}'){{throw 'copy hash mismatch'}}",'copy-'+pathlib.Path(name).name)==0
        manifest.append({'file':name,'size':len(data),'sha256':hashlib.sha256(data).hexdigest(),'remote':dest})
    (OUT/'windows140-2037-manifest.json').write_text(json.dumps(manifest,indent=2)+'\n')
    code=ps(f"$env:NODE_PATH='C:\\Users\\we\\BioLiteQA-Tauri\\runtime020\\app\\node_modules'; $env:TEMP='{REMOTE}\\tmp'; $env:TMP=$env:TEMP; Set-Location '{REMOTE}'; & 'C:\\Users\\we\\nodejs\\node.exe' -e \"for(const p of ['axios','proper-lockfile']) console.log(p,require.resolve(p),require(p+'/package.json').version)\"; & 'C:\\Users\\we\\nodejs\\node.exe' --version; & $env:SystemRoot\\System32\\curl.exe -q --version; & 'C:\\Users\\we\\nodejs\\node.exe' --test --test-timeout=60000 '{REMOTE}\\tests\\curl-range-loopback.test.cjs'; $code=$LASTEXITCODE; Write-Output ('TEST_EXIT='+$code); exit $code",'tests')
    raise SystemExit(code)
