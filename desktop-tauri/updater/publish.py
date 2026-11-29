#!/usr/bin/env python3
"""Publish a verified Tauri channel after installation acceptance. --dry-run is local."""
import argparse
import hashlib
import json
import shlex
import subprocess
import sys
import urllib.request
from pathlib import Path
from urllib.parse import unquote, urlsplit

from channels import CHANNELS, checked_version
from release import feed_base, require, verify_manifest

ROOT = Path(__file__).resolve().parent
REMOTE = '/home/tenney/app/bio-downloader-server/downloads/lite/tauri'
SSH = 'hkjc_ali'

# Use exactly the local release ordering on the remote host (stdlib only).
# Artifact links are immutable. latest.json changes once, inside the per-channel lock.
INSTALL = (ROOT / 'channels.py').read_text() + '''
import fcntl, hashlib, json, os, pathlib, sys, tempfile
root = pathlib.Path(sys.argv[1]); name, expected, version, channel = sys.argv[2:]
checked_version(version, channel)
if root.resolve() != root or name != pathlib.Path(name).name or name in ('', '.', '..'):
    raise ValueError('invalid publication path')
manifest = name == 'latest.json'
if (root.name != channel if manifest else (root.name != version or root.parent.name != channel)):
    raise ValueError('path does not match release channel and version')
root.mkdir(parents=True, exist_ok=True)
final = root / name
with tempfile.NamedTemporaryFile(dir=root, prefix='.upload-', delete=False) as tmp:
    path = pathlib.Path(tmp.name)
    try:
        digest = hashlib.sha256()
        while chunk := sys.stdin.buffer.read(1024*1024):
            tmp.write(chunk); digest.update(chunk)
        if digest.hexdigest() != expected: raise ValueError('upload checksum mismatch')
        tmp.flush(); os.fsync(tmp.fileno()); os.chmod(path, 0o644)
        if not manifest:
            try: os.link(path, final)
            except FileExistsError:
                old_digest = hashlib.sha256()
                with final.open('rb') as source:
                    while chunk := source.read(1024*1024): old_digest.update(chunk)
                if old_digest.hexdigest() != expected: raise ValueError('immutable artifact differs')
        else:
            new = json.loads(path.read_text())
            if new['version'] != version: raise ValueError('manifest version changed during publish')
            with (root/'.publish.lock').open('a') as lock:
                fcntl.flock(lock, fcntl.LOCK_EX)
                if final.exists():
                    old = json.loads(final.read_text()); checked_version(old['version'], channel)
                    if version_key(version) <= version_key(old['version']) and hashlib.sha256(final.read_bytes()).hexdigest() != expected:
                        raise ValueError('version already published with different data or downgrade')
                os.replace(path, final)
    finally:
        if path.is_file() and path.parent.resolve() == root and path.name.startswith('.upload-'): path.unlink()
'''


def digest(stream):
    result = hashlib.sha256()
    while chunk := stream.read(1024 * 1024):
        result.update(chunk)
    return result.hexdigest()


def put(local, remote_dir, version, channel, expected):
    # Replacing a local file after preflight must not change the committed bytes.
    command = shlex.join(['python3', '-I', '-c', INSTALL, remote_dir, local.name, expected, version, channel])
    with local.open('rb') as source:
        subprocess.run(['ssh', SSH, command], stdin=source, check=True)


def preflight(manifest, directory, channel, pubkey=ROOT / 'stable.pub'):
    require(manifest.name == 'latest.json', 'manifest must be named latest.json')
    manifest_bytes = manifest.read_bytes()
    feed = json.loads(manifest_bytes)
    checked_version(feed['version'], channel)
    require({'darwin-aarch64', 'windows-x86_64'}.issubset(feed['platforms']), 'desktop feed needs macOS arm64 and Windows x64')
    assets = verify_manifest(feed, directory, pubkey.read_text().strip(), channel, official=True)
    return feed, assets, hashlib.sha256(manifest_bytes).hexdigest()


def run():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('manifest', type=Path)
    parser.add_argument('directory', type=Path)
    parser.add_argument('--channel', choices=CHANNELS, default='stable')
    parser.add_argument('--dry-run', action='store_true', help='verify release signatures and official paths locally, then exit')
    args = parser.parse_args()
    feed, assets, manifest_digest = preflight(args.manifest, args.directory, args.channel)
    version = feed['version']
    if args.dry_run:
        print('Verified locally', args.channel, version)
        return
    remote_root = REMOTE + '/' + args.channel
    for item in feed['platforms'].values():
        url = item['url']
        local = args.directory / unquote(urlsplit(url).path.rsplit('/', 1)[-1])
        expected = assets[local.name]
        put(local, remote_root + '/' + version, version, args.channel, expected)
        with urllib.request.urlopen(url, timeout=60) as remote:
            require(digest(remote) == expected, 'public artifact checksum mismatch: ' + local.name)
    put(args.manifest, remote_root, version, args.channel, manifest_digest)
    with urllib.request.urlopen(feed_base(args.channel) + '/latest.json', timeout=20) as remote:
        require(digest(remote) == manifest_digest, 'public manifest mismatch')
    print('Verified public', args.channel, 'feed', version)


if __name__ == '__main__':
    try:
        run()
    except Exception as error:
        sys.exit(f'Publication failed: {error}')
