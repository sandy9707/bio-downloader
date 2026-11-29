#!/usr/bin/env python3
"""Exercise both updater channels using only disposable macOS bundles, keys and loopback feeds."""
import argparse
import copy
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
PREFIX = '/downloads/lite/tauri'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('runner', type=Path)
    args = parser.parse_args()
    runner = args.runner.resolve(strict=True)
    if sys.platform != 'darwin':
        parser.error('requires the Tauri macOS bundle installer')
    env = {**os.environ, 'npm_config_offline': 'true', 'PYTHONDONTWRITEBYTECODE': '1'}
    target = 'darwin-' + ('aarch64' if platform.machine() == 'arm64' else 'x86_64')
    with tempfile.TemporaryDirectory(prefix='lite-preview-updater-') as temporary:
        work = Path(temporary).resolve()
        feed = work / 'feed'; feed.mkdir()
        key = work / 'fixture.key'
        mask = os.umask(0o077)
        try:
            subprocess.run(['npx', '--yes', '@tauri-apps/cli@2.12.6', 'signer', 'generate', '--ci', '-p', '', '-w', str(key)],
                           check=True, stdout=subprocess.DEVNULL, env=env)
        finally:
            os.umask(mask)
        public = Path(str(key) + '.pub')
        requests = []

        class Handler(http.server.SimpleHTTPRequestHandler):
            def do_GET(self):
                requests.append(self.path)
                return super().do_GET()

            def log_message(self, *args):
                pass

        handler = functools.partial(Handler, directory=str(feed))
        with http.server.ThreadingHTTPServer(('127.0.0.1', 0), handler) as server:
            threading.Thread(target=server.serve_forever, daemon=True).start()
            origin = f'http://127.0.0.1:{server.server_port}'
            host = feed / PREFIX.lstrip('/')
            release = [sys.executable, '-B', str(UPDATER / 'release.py')]
            installed = work / 'installed' / 'QA.app'; binpath = installed / 'Contents/MacOS/QA'
            plist = installed / 'Contents/Info.plist'
            history = work / 'profile' / 'transfers.json'; history.parent.mkdir()
            history.write_bytes(b'{"active":[{"id":8,"status":"paused"}],"completed":[{"id":7}]}')
            original_history = history.read_bytes()

            def make_app(app, version):
                contents = app / 'Contents'; (contents / 'MacOS').mkdir(parents=True, exist_ok=True)
                binary = contents / 'MacOS/QA'
                shutil.copyfile('/usr/bin/true', binary)
                binary.chmod(0o755)
                (contents / 'Info.plist').write_bytes(plistlib.dumps({'CFBundleExecutable':'QA', 'CFBundleShortVersionString':version}))

            def artifact(channel, version):
                root = host / channel / version; root.mkdir(parents=True)
                app = work / 'source' / version / 'QA.app'; make_app(app, version)
                package = root / 'Fixture.app.tar.gz'
                with tarfile.open(package, 'w:gz') as arch:
                    arch.add(app, arcname=app.name)
                subprocess.run(release + ['sign', version, str(package), '--channel', channel, '--key', str(key), '--pubkey', str(public)],
                               check=True, stdout=subprocess.DEVNULL, env=env)
                manifest = root / 'signed.json'
                subprocess.run(release + ['manifest', version, '--channel', channel, '--output', str(manifest), '--pubkey', str(public), target + '=' + str(package)],
                               check=True, stdout=subprocess.DEVNULL, env=env)
                spec = json.loads(manifest.read_text()); spec['platforms'][target]['url'] = f'{origin}{PREFIX}/{channel}/{version}/{package.name}'
                return spec, package

            def serve(channel, spec):
                (host / channel / 'latest.json').write_text(json.dumps(spec))

            def run(mode, action, expected, success=True):
                requests.clear()
                current = plistlib.loads(plist.read_bytes())['CFBundleShortVersionString']
                result = subprocess.run([str(runner), origin + PREFIX + '/stable/latest.json', str(public), str(binpath), current, mode, action],
                                        capture_output=True, text=True, env=env, timeout=30)
                assert (result.returncode == 0) == success, (result.stdout, result.stderr)
                assert expected in result.stdout + result.stderr, (expected, result.stdout, result.stderr)
                assert history.read_bytes() == original_history
                if mode == 'stable':
                    assert all(path.startswith(PREFIX + '/stable/') for path in requests), requests
                if action == 'check':
                    assert all(path.endswith('/latest.json') for path in requests), requests
                return list(requests)

            previous, _ = artifact('stable', '0.2.2')
            first, _ = artifact('preview', '0.2.3-preview.1')
            second, package = artifact('preview', '0.2.3-preview.2')
            final, _ = artifact('stable', '0.2.3')
            serve('stable', previous); serve('preview', first)
            make_app(installed, '0.2.2')
            assert run('stable', 'check', 'Already current') == [PREFIX + '/stable/latest.json']
            # First preview is installed manually. The stable frontier on the server is still 0.2.2.
            make_app(installed, '0.2.3-preview.1')
            run('stable', 'check', 'Already current')
            serve('preview', second)
            assert set(run('advanced', 'check', 'Offer Preview 0.2.3-preview.2')) == {PREFIX + '/stable/latest.json', PREFIX + '/preview/latest.json'}
            before = plist.read_bytes()
            for action in ('revoke-downloading', 'revoke-verified'):
                run('advanced', action, '更新设置已变化', False)
                assert plist.read_bytes() == before
            data = package.read_bytes(); package.write_bytes(b'bad archive bytes')
            run('advanced', 'install', 'signature', False); assert plist.read_bytes() == before
            package.write_bytes(data)
            swapped = copy.deepcopy(second); swapped['platforms'][target]['signature'] = first['platforms'][target]['signature']
            serve('preview', swapped); run('advanced', 'install', 'signature', False); assert plist.read_bytes() == before
            # A valid signature and the right archive, announced under a different preview number.
            mismatch = copy.deepcopy(second); mismatch['version'] = '0.2.3-preview.3'; fake = host / 'preview' / mismatch['version']; fake.mkdir()
            os.link(package, fake / package.name)
            mismatch['platforms'][target]['url'] = f'{origin}{PREFIX}/preview/{mismatch["version"]}/{package.name}'
            serve('preview', mismatch); run('advanced', 'install', 'version', False); assert plist.read_bytes() == before
            serve('preview', second); run('advanced', 'install', 'Installed 0.2.3-preview.2')
            assert plistlib.loads(plist.read_bytes())['CFBundleShortVersionString'] == '0.2.3-preview.2'
            serve('stable', final); run('advanced', 'check', 'Offer Stable 0.2.3')
            run('stable', 'install', 'Installed 0.2.3')
            assert plistlib.loads(plist.read_bytes())['CFBundleShortVersionString'] == '0.2.3'
            run('advanced', 'check', 'Already current')
            make_app(installed, '0.2.2'); serve('stable', second)
            run('stable', 'check', 'Already current')
            # Persisted mode is off; an erroneous stable manifest cannot grant preview access.
            assert not key.with_suffix('.opt-in').exists()
            server.shutdown()
        print('PASS official Tauri macOS updater + loopback: stable-only old build, manual preview, two-feed maximum, preview upgrade, same-base stable install, unchanged paused history, revoked download / verified install, 3 signature failures and misrouted stable feed')


if __name__ == '__main__':
    main()
