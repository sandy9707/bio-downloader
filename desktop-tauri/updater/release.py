#!/usr/bin/env python3
"""Sign, prepare and verify a Lite Tauri channel locally. Requires PyNaCl."""
import argparse
import base64
import hashlib
import json
import os
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import quote, unquote, urlsplit

from nacl.signing import VerifyKey
from channels import CHANNELS, checked_version

ROOT = Path(__file__).resolve().parent
KEY = Path.home() / '.local/share/local-secrets/biodownloader-lite-updater/stable.key'
CLI = ['npx', '--yes', '@tauri-apps/cli@2.12.6']
DOMAIN = 'https://biodown.ye.aimeals.cn'
FORMATS = {'darwin-aarch64': '.app.tar.gz', 'darwin-x86_64': '.app.tar.gz', 'windows-x86_64': '.exe',
           'linux-x86_64': '.AppImage', 'linux-x86_64-deb': '.deb'}


def require(ok, message):
    if not ok:
        raise ValueError(message)


def decode(value):
    return base64.b64decode(value.strip(), validate=True)


def verify(path, signature, pubkey, version):
    pub = decode(decode(pubkey).decode().splitlines()[1])
    lines = decode(signature).decode().splitlines()
    require(len(lines) == 4 and lines[2].startswith('trusted comment: '), 'invalid minisign envelope')
    packet, comment, global_sig = decode(lines[1]), lines[2][17:], decode(lines[3])
    require(len(pub) == 42 and pub[:2] == b'Ed' and len(packet) == 74 and packet[:2] == b'ED' and pub[2:10] == packet[2:10], 'unexpected signature type or signing key')
    key = VerifyKey(pub[10:]); sig = packet[10:]
    key.verify(sig + comment.encode(), global_sig)
    fields = [s[8:] for s in comment.split('\t') if s.startswith('version:')]
    require(fields == [version], 'signature version differs from release version')
    digest = hashlib.blake2b(digest_size=64)
    sha256 = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(block)
            sha256.update(block)
    key.verify(digest.digest(), sig)
    return sha256.hexdigest()


def feed_base(channel):
    require(channel in CHANNELS, 'unknown channel')
    return f'{DOMAIN}/downloads/lite/tauri/{channel}'


def asset_url(base, filename):
    url = urlsplit(base)
    require(url.scheme == 'https' and url.hostname and '@' not in url.netloc and not url.query and not url.fragment, 'asset root must be HTTPS')
    return base.rstrip('/') + '/' + quote(filename, safe='.-_')


def check_location(url, version, channel, official=False):
    parsed = urlsplit(url)
    filename = unquote(parsed.path.rsplit('/', 1)[-1])
    require(filename not in ('', '.', '..') and Path(filename).name == filename and '\\' not in filename, 'invalid filename')
    require(parsed.scheme == 'https' and parsed.hostname and '@' not in parsed.netloc and not parsed.query and not parsed.fragment, 'invalid asset URL')
    if official or parsed.hostname == urlsplit(DOMAIN).hostname:
        require(url == asset_url(f'{feed_base(channel)}/{version}', filename), f'unexpected {channel} asset location')
    return filename


def verify_manifest(feed, directory, pubkey, channel, official=False):
    version = checked_version(feed['version'], channel)
    require(bool(feed['platforms']), 'missing platform entries')
    digests = {}
    for target, entry in feed['platforms'].items():
        filename = check_location(entry['url'], version, channel, official)
        require(target in FORMATS and filename.endswith(FORMATS[target]) and filename not in digests, 'unexpected asset type or duplicate filename')
        digests[filename] = verify(directory / filename, entry['signature'], pubkey, version)
    return digests


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True)
    sign = commands.add_parser('sign'); sign.add_argument('version'); sign.add_argument('file', type=Path); sign.add_argument('--key', type=Path, default=KEY)
    prepare = commands.add_parser('manifest'); prepare.add_argument('version'); prepare.add_argument('--base-url'); prepare.add_argument('--output', required=True, type=Path); prepare.add_argument('--notes', default=''); prepare.add_argument('assets', nargs='+', metavar='PLATFORM=FILE')
    check = commands.add_parser('check'); check.add_argument('manifest', type=Path); check.add_argument('directory', type=Path)
    for sub in (sign, prepare, check):
        sub.add_argument('--pubkey', type=Path, default=ROOT / 'stable.pub')
        sub.add_argument('--channel', choices=CHANNELS, default='stable')
    args = parser.parse_args()
    pubkey = args.pubkey.read_text().strip()
    if args.command == 'sign':
        version = checked_version(args.version, args.channel)
        require(args.key.is_file() and (os.name == 'nt' or not args.key.stat().st_mode & 0o077), 'private key must be owner-only')
        env = dict(os.environ, TAURI_SIGNING_PRIVATE_KEY_PATH=str(args.key.resolve()))
        env.setdefault('TAURI_SIGNING_PRIVATE_KEY_PASSWORD', '')
        subprocess.run(CLI + ['signer', 'sign', '--app-version', version, str(args.file)], env=env, stdout=subprocess.DEVNULL, check=True)
        verify(args.file, Path(str(args.file) + '.sig').read_text(), pubkey, version)
    elif args.command == 'manifest':
        version = checked_version(args.version, args.channel)
        base = args.base_url or f'{feed_base(args.channel)}/{version}'
        platforms = {}
        names = set()
        for item in args.assets:
            target, filename = item.split('=', 1); path = Path(filename)
            require(target in FORMATS and target not in platforms and path.name.endswith(FORMATS[target]) and path.name not in names, 'unexpected platform, filename or duplicate')
            url = asset_url(base, path.name)
            check_location(url, version, args.channel)
            signature = Path(filename + '.sig').read_text().strip(); verify(path, signature, pubkey, version)
            names.add(path.name); platforms[target] = {'url': url, 'signature': signature}
        feed = {'version': version, 'notes': args.notes, 'pub_date': datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z'), 'platforms': platforms}
        with args.output.open('x') as stream:
            json.dump(feed, stream, indent=2, ensure_ascii=False); stream.write('\n')
    else:
        verify_manifest(json.loads(args.manifest.read_text()), args.directory, pubkey, args.channel)
    print('OK', args.channel, args.command)


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        sys.exit(f'Update preparation failed: {error}')
