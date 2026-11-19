#!/usr/bin/env python3
"""Publish a locally verified static Tauri feed after installation acceptance."""
import argparse
import hashlib
import json
import shlex
import subprocess
import sys
import urllib.request
from pathlib import Path
from urllib.parse import unquote, urlsplit

ROOT = Path(__file__).resolve().parent
DOMAIN = 'https://biodown.ye.aimeals.cn'
REMOTE = '/home/tenney/app/bio-downloader-server/downloads/lite/tauri/stable'
SSH = 'hkjc_ali'

# The immutable artifact links appear first. The locked manifest publish is the commit point.
INSTALL = '''import fcntl, hashlib, json, os, pathlib, shutil, sys, tempfile
root = pathlib.Path(sys.argv[1]); name = sys.argv[2]; expected = sys.argv[3]; version = sys.argv[4]
root.mkdir(parents=True, exist_ok=True); assert root.resolve() == root
final = root / name; assert final.parent == root
with tempfile.NamedTemporaryFile(dir=root, prefix='.upload-', delete=False) as tmp:
    path = pathlib.Path(tmp.name)
    try:
        digest = hashlib.sha256()
        while chunk := sys.stdin.buffer.read(1024*1024):
            tmp.write(chunk); digest.update(chunk)
        assert digest.hexdigest() == expected; tmp.flush(); os.fsync(tmp.fileno()); os.chmod(path, 0o644)
        if name != 'latest.json':
            try: os.link(path, final)
            except FileExistsError:
                with final.open('rb') as source:
                    old_digest = hashlib.sha256()
                    while chunk := source.read(1024*1024): old_digest.update(chunk)
                assert old_digest.hexdigest() == expected, 'immutable artifact differs'
        else:
            with (root/'.publish.lock').open('a') as lock:
                fcntl.flock(lock, fcntl.LOCK_EX)
                if final.exists():
                    old = json.loads(final.read_text()); old_v = tuple(map(int, old['version'].split('.'))); new_v = tuple(map(int, version.split('.')))
                    assert new_v > old_v or (old_v==new_v and old==json.loads(path.read_text())), 'version already published with different data or downgrade'
                os.replace(path, final)
    finally:
        if path.is_file() and path.parent.resolve() == root.resolve() and path.name.startswith('.upload-'): path.unlink()
'''


def digest(stream):
    h=hashlib.sha256()
    while chunk:=stream.read(1024*1024): h.update(chunk)
    return h.hexdigest()


def put(local, remote_dir, version):
    with local.open('rb') as source: hashed=digest(source)
    command=shlex.join(['python3','-c',INSTALL,remote_dir,local.name,hashed,version])
    with local.open('rb') as source: subprocess.run(['ssh',SSH,command],stdin=source,check=True)
    return hashed


def run():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('manifest',type=Path);parser.add_argument('directory',type=Path);args=parser.parse_args()
    if args.manifest.name!='latest.json': parser.error('manifest must be named latest.json')
    subprocess.run([sys.executable,str(ROOT/'release.py'),'check',str(args.manifest),str(args.directory)],check=True)
    spec=json.loads(args.manifest.read_text());version=spec['version']; entries=spec['platforms']
    if not {'darwin-aarch64','windows-x86_64'}.issubset(entries): parser.error('stable desktop feed needs macOS arm64 and Windows x64')
    prefix=f'{DOMAIN}/downloads/lite/tauri/stable/{version}/'
    artifacts=[]
    for item in entries.values():
        url=item['url']; path=urlsplit(url); name=unquote(path.path.split('/')[-1]);local=args.directory/name
        if not url.startswith(prefix) or path.query or path.fragment or unquote(url[len(prefix):])!=name: parser.error('unexpected stable asset location')
        artifacts.append((url,local))
    for url,local in artifacts:
        expected=put(local,REMOTE+'/'+version,version)
        with urllib.request.urlopen(url,timeout=60) as remote:
            if digest(remote)!=expected: raise RuntimeError('public artifact checksum mismatch: '+local.name)
    expected=put(args.manifest,REMOTE,version)
    with urllib.request.urlopen(DOMAIN+'/downloads/lite/tauri/stable/latest.json',timeout=20) as remote:
        if digest(remote)!=expected:raise RuntimeError('public manifest mismatch')
    print('Verified public stable feed',version)

if __name__=='__main__':run()
