#!/usr/bin/env python3
"""Apply a stable-signed macOS artifact to an isolated copy of a shipped app."""
import argparse
import functools
import hashlib
import http.server
import json
import os
import plistlib
import shutil
import subprocess
import tempfile
import threading
from pathlib import Path

p = argparse.ArgumentParser(description=__doc__)
p.add_argument('runner', type=Path)
p.add_argument('prior_app', type=Path)
p.add_argument('feed', type=Path)
args = p.parse_args()
root = Path(__file__).resolve().parents[1]
spec = json.loads(args.feed.read_text())
target = spec['platforms']['darwin-aarch64']
asset = args.feed.parent / target['url'].split('/')[-1]
signature = target['signature']
with tempfile.TemporaryDirectory(prefix='lite-signed-upgrade-') as work:
    work = Path(work)
    old = work / args.prior_app.name
    subprocess.run(['ditto',str(args.prior_app),str(old)],check=True)
    plist = old/'Contents/Info.plist'
    old_info = plistlib.loads(plist.read_bytes())
    binary = old/'Contents/MacOS'/old_info['CFBundleExecutable']
    previous = old_info['CFBundleShortVersionString']
    assert previous != spec['version']
    host = work/'feed'; host.mkdir()
    os.link(asset, host/asset.name)
    handler = functools.partial(http.server.SimpleHTTPRequestHandler,directory=str(host))
    with http.server.ThreadingHTTPServer(('127.0.0.1',0),handler) as server:
        threading.Thread(target=server.serve_forever,daemon=True).start()
        origin = f'http://127.0.0.1:{server.server_port}'
        spec['platforms'] = {'darwin-aarch64':{'url':origin+'/'+asset.name,'signature':signature}}
        (host/'latest.json').write_text(json.dumps(spec))
        def apply(current):
            return subprocess.check_output([str(args.runner.resolve()),origin+'/latest.json',str(root/'stable.pub'),str(binary),current],text=True)
        print(apply(previous).strip())
        assert plistlib.loads(plist.read_bytes())['CFBundleShortVersionString'] == spec['version']
        subprocess.run(['codesign','--verify','--deep','--strict',str(old)],check=True)
        assert 'Already current' in apply(spec['version'])
        assert plistlib.loads((args.prior_app/'Contents/Info.plist').read_bytes()) == old_info
        print(json.dumps({'prior':previous,'installed':spec['version'],'sha256':hashlib.sha256(asset.read_bytes()).hexdigest(),'signature':'stable','codesign':'passed','same_version':'skipped'}))
        server.shutdown()
