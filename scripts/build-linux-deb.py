#!/usr/bin/env python3
"""Build a Lite DEB from frozen sources and a checksum-verified Linux release cache."""
import argparse
import hashlib
import json
import os
import platform
import shutil
import subprocess
import tempfile
from datetime import datetime
from pathlib import Path


APP = Path('opt/bio-downloader-lite')
ROOT_FILES = {'index.html', 'logo.png', 'main.js', 'package-lock.json', 'package.json',
              'preload.js', 'renderer.js', 'speedtest.html'}
SOURCE_DIRS = ('src/main/', 'shared/', 'img/', 'packages/cli/', 'packages/web/')
PRO_MODULES = {'src/main/' + n for n in ('backend-request.js', 'hot-update.js',
                                          'linux-update.js', 'update-download.js')}
REQUIRED_LINUX_RUNTIME = ROOT_FILES | {
    'src/main/api-client.js',
    'packages/cli/biodl',
    'src/main/native-transfer/curl-range.js',
    'src/main/biodl-engine/package.json',
    'src/main/biodl-engine/src/index.js',
    'src/main/biodl-engine/src/curl-range.js',
    'src/main/biodl-engine/src/verify.js',
    'src/main/biodl-engine/src/repair.js',
}


def validate_linux_files(source_root, files):
    if not REQUIRED_LINUX_RUNTIME <= files.keys():
        missing = sorted(REQUIRED_LINUX_RUNTIME - files.keys())
        raise ValueError(f'Missing Linux runtime input: {", ".join(missing)}')
    for name, expected in files.items():
        path = source_root / name
        if (name not in ROOT_FILES and not name.startswith(SOURCE_DIRS)) or name in PRO_MODULES:
            raise ValueError(f'Unexpected Linux source: {name}')
        if (any(part.startswith('.') or part == 'node_modules' for part in Path(name).parts)
                or not path.resolve().is_relative_to(source_root.resolve()) or digest(path) != expected):
            raise ValueError(f'Invalid frozen source: {name}')


def digest(file):
    checksum = hashlib.sha256()
    with file.open('rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            checksum.update(chunk)
    return checksum.hexdigest()


def field(package, name):
    return subprocess.check_output(['dpkg-deb', '-f', package, name], text=True).strip()


def locked_dependencies(path):
    lock = json.loads(path.read_bytes())
    # A release changes the root version. All dependency records and root requirements must match.
    lock.pop('version', None)
    lock['packages'][''].pop('version', None)
    return lock


def copy_portable_aria2(source, manifest_path, expected_digest, destination):
    if digest(manifest_path) != expected_digest:
        raise ValueError('Portable aria2 file manifest digest mismatch')
    expected = json.loads(manifest_path.read_bytes())['files']
    actual = {p.relative_to(source).as_posix(): digest(p) for p in source.rglob('*') if p.is_file()}
    if actual != expected or any(p.is_symlink() for p in source.rglob('*')):
        raise ValueError('Portable aria2 files do not match the verified manifest')
    required = {'aria2c', 'aria2c.bin', 'musl/ld-musl-x86_64.so.1', 'COPYING',
                'ca-certificates.crt', 'sources.json', 'aria2-1.37.0.tar.gz'}
    if not required <= actual.keys():
        raise ValueError('Incomplete portable engine')
    shutil.copytree(source, destination)
    probe = subprocess.check_output([destination / 'aria2c', '--version'], text=True,
                                    env={'PATH': '/usr/bin:/bin', 'LC_ALL': 'C'})
    if not {'HTTPS', 'SFTP'} <= set(probe.split('Enabled Features: ')[1].splitlines()[0].split(', ')):
        raise ValueError('Portable engine is missing a required protocol')


def build(args):
    if (platform.system(), platform.machine()) != ('Linux', 'x86_64'):
        raise ValueError('A native Linux x86_64 builder is required')
    if digest(args.cache) != args.cache_sha256:
        raise ValueError('Baseline DEB digest mismatch')
    if (field(args.cache, 'Package'), field(args.cache, 'Architecture')) != ('biodownloader-lite', 'amd64'):
        raise ValueError('Wrong Linux release cache')
    manifest = json.loads(args.manifest.read_bytes())
    files = manifest['linuxFiles']
    validate_linux_files(args.source, files)
    if json.loads((args.source / 'package.json').read_bytes())['version'] != manifest['version']:
        raise ValueError('Frozen package version mismatch')
    epoch = int(datetime.fromisoformat(manifest['frozenAt']).timestamp())
    filename = f"biodownloader-lite_{manifest['version']}_amd64.deb"
    destination = args.output / filename
    with tempfile.TemporaryDirectory(prefix='biodl-deb-', dir=args.output) as temp:
        work = Path(temp)
        extracted, package = work / 'cache', work / 'package'
        subprocess.run(['dpkg-deb', '-x', args.cache, extracted], check=True)
        base, app = extracted / APP, package / APP
        if locked_dependencies(base / 'package-lock.json') != locked_dependencies(args.source / 'package-lock.json'):
            raise ValueError('Dependency lock changed; create a new verified native dependency cache')
        app.mkdir(parents=True)
        # Reuse exactly the verified Node, JS dependencies and Axel from the release cache.
        for name in ['runtime/node', 'node_modules', 'bin/linux/axel', 'bin/linux/AXEL-Debian-copyright',
                     'bin/linux/AXEL-LICENSE.txt', 'bin/linux/OPENSSL-LICENSE.txt']:
            src, target = base / name, app / name
            target.parent.mkdir(parents=True, exist_ok=True)
            if src.is_dir():
                shutil.copytree(src, target, symlinks=True)
            else:
                shutil.copy2(src, target)
        copy_portable_aria2(args.aria2, args.aria2_manifest, args.aria2_manifest_sha256, app / 'bin/linux/aria2')
        (app / 'THIRD_PARTY_NOTICES.md').write_text(
            '# BioDownloader Lite for Linux\n\n'
            'The standalone aria2 1.37.0 program uses a private musl runtime and supports HTTPS, FTP and SFTP. '
            'Its unmodified source, license, build flags, library versions, per-file hashes and corresponding '
            'source links are under `bin/linux/aria2/`.\n\n'
            'Axel 2.17.11 is retained from the Linux release cache. Its upstream source is '
            'https://github.com/axel-download-accelerator/axel/releases/tag/v2.17.11. '
            'Copyright and license terms are in `bin/linux/AXEL-Debian-copyright` and `bin/linux/AXEL-LICENSE.txt`. '
            'Axel links against the distribution OpenSSL 3 runtime.\n')
        if any(p.name in {'mihomo_linux_amd64', 'qtransc-engine', 'qtransc'} for p in (app / 'bin').rglob('*')):
            raise ValueError('Unexpected auxiliary engine in cache')
        for name in files:
            target = app / name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(args.source / name, target)
            target.chmod(0o755 if name in {'packages/cli/biodl', 'packages/cli/biodl-mac'} else 0o644)
        shutil.copy2(app / 'packages/cli/biodl', app / 'biodl')
        (package / 'usr/bin').mkdir(parents=True)
        shutil.copy2(extracted / 'usr/bin/biodl-lite', package / 'usr/bin/biodl-lite')
        control = package / 'DEBIAN/control'
        control.parent.mkdir()
        control.write_text('\n'.join(f'{key}: {value}' for key, value in [
            ('Package', 'biodownloader-lite'), ('Version', manifest['debianVersion']), ('Architecture', 'amd64'),
            ('Maintainer', field(args.cache, 'Maintainer')),
            ('Depends', 'bash, libc6 (>= 2.34), libstdc++6, libgcc-s1, ca-certificates, curl, libssl3, zlib1g'),
            ('Description', field(args.cache, 'Description'))]) + '\n')
        for path in [package, *package.rglob('*')]:
            if not path.is_symlink():
                if path.is_dir():
                    path.chmod(0o755)
                else:
                    path.chmod(0o755 if path.stat().st_mode & 0o111 else 0o644)
            os.utime(path, (epoch, epoch), follow_symlinks=False)
        deb_cmd = ['dpkg-deb', '--root-owner-group', '-Zxz', '-z6']
        if '--threads-max' in subprocess.run(['dpkg-deb', '--help'], capture_output=True, text=True).stdout:
            deb_cmd.append('--threads-max=2')
        subprocess.run([*deb_cmd, '--build', package, work / filename],
                       check=True, env={**os.environ, 'SOURCE_DATE_EPOCH': str(epoch)})
        os.link(work / filename, destination)  # Atomic and cannot replace an existing release.
    print(json.dumps({'version': manifest['version'], 'file': filename, 'bytes': destination.stat().st_size,
                      'sha256': digest(destination), 'cacheSha256': args.cache_sha256, 'sourceFiles': len(files)}))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    for option in ['source', 'manifest', 'cache', 'output', 'aria2', 'aria2-manifest']:
        parser.add_argument('--' + option, required=True, type=Path)
    parser.add_argument('--cache-sha256', required=True)
    parser.add_argument('--aria2-manifest-sha256', required=True)
    build(parser.parse_args())
