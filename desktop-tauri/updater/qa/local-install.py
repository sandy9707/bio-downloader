#!/usr/bin/env python3
"""Run official Tauri updater on an isolated macOS app and loopback feed."""
import argparse
import base64
import functools
import http.server
import json
import os
import platform
import plistlib
import shutil
import subprocess
import sys
import tarfile
import tempfile
import threading
from pathlib import Path

UPDATER = Path(__file__).resolve().parents[1]

def run():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('runner', type=Path)
    parser.add_argument('--app', type=Path, help='Accepted .app for 0.2.0, or a local fixture if omitted')
    args = parser.parse_args()
    if sys.platform != 'darwin': raise RuntimeError('macOS installation test requires Darwin')
    asset_version = '0.2.0'
    with tempfile.TemporaryDirectory(prefix='lite-update-install-') as work:
        work = Path(work); feed = work/'feed'; feed.mkdir(); keys = work/'secret'; keys.mkdir(mode=0o700)
        key = keys/'qa.key'; cli = ['npx','--yes','@tauri-apps/cli@2.12.6','signer']
        prior_umask = os.umask(0o077)
        try:
            subprocess.run(cli+['generate','--ci','-p','','-w',str(key)],check=True,stdout=subprocess.DEVNULL)
        finally: os.umask(prior_umask)
        old = work/'installed'/'QA.app'; binary = old/'Contents/MacOS/QA'
        binary.parent.mkdir(parents=True); shutil.copyfile('/usr/bin/true',binary); binary.chmod(0o755)
        info = old/'Contents/Info.plist';info.write_bytes(plistlib.dumps({'CFBundleExecutable':'QA','CFBundleShortVersionString':'0.1.99'}))
        if args.app: new = args.app.resolve(strict=True)
        else:
            new = work/'new'/'QA.app';shutil.copytree(old,new)
            (new/'Contents/Info.plist').write_bytes(plistlib.dumps({'CFBundleExecutable':'QA','CFBundleShortVersionString':asset_version}))
        new_info = plistlib.loads((new/'Contents/Info.plist').read_bytes())
        assert new_info['CFBundleShortVersionString'] == asset_version
        package = feed/'Lite.app.tar.gz'
        with tarfile.open(package,'w:gz',dereference=False) as stream: stream.add(new,arcname=new.name)
        subprocess.run(cli+['sign','-f',str(key),'-p','','--app-version',asset_version,str(package)],check=True,stdout=subprocess.DEVNULL)
        target = 'darwin-aarch64' if platform.machine()=='arm64' else 'darwin-x86_64'
        Handler = functools.partial(http.server.SimpleHTTPRequestHandler,directory=str(feed))
        with http.server.ThreadingHTTPServer(('127.0.0.1',0),Handler) as server:
            threading.Thread(target=server.serve_forever,daemon=True).start(); origin=f'http://127.0.0.1:{server.server_port}'
            manifest = feed/'latest.json'; pub = Path(str(key)+'.pub'); release = [sys.executable,str(UPDATER/'release.py')]
            subprocess.run(release+['manifest',asset_version,'--base-url','https://fixture.invalid','--output',str(manifest),'--pubkey',str(pub),target+'='+str(package)],check=True)
            spec = json.loads(manifest.read_text()); spec['platforms'][target]['url']=origin+'/'+package.name
            def apply(current, expect):
                manifest.write_text(json.dumps(spec)); result=subprocess.run([str(args.runner.resolve()),origin+'/latest.json',str(pub),str(binary),current],capture_output=True,text=True)
                if (result.returncode==0)!=expect: raise RuntimeError(result.stdout+result.stderr)
                return result.stdout
            # Alter one byte after signing. Even valid gzip must fail the signature check.
            with package.open('r+b') as f: first=f.read(1);f.seek(0);f.write(bytes([first[0]^1]))
            apply('0.1.99',False); assert plistlib.loads(info.read_bytes())['CFBundleShortVersionString']=='0.1.99'
            with package.open('r+b') as f:f.write(first)
            spec['version']='0.2.1'; apply('0.1.99',False); assert plistlib.loads(info.read_bytes())['CFBundleShortVersionString']=='0.1.99'
            spec['version']=asset_version; print(apply('0.1.99',True).strip()); assert plistlib.loads(info.read_bytes())==new_info
            assert 'Already current' in apply('0.2.0',True); server.shutdown()
        print('PASS official updater: damaged artifact rejected, mismatched version rejected, installed 0.1.99 → 0.2.0, current version skipped')

if __name__=='__main__': run()
