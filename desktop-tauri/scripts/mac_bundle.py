"""Create a DMG and single-root updater archive from a built Tauri macOS app."""
import argparse
import json
import os
import plistlib
import shutil
import subprocess
import tarfile
import tempfile
from pathlib import Path


def archive_member(info):
    if any(part == '__MACOSX' or part == '.DS_Store' or part.startswith('._') for part in Path(info.name).parts):
        return None
    return info


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('app', type=Path)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    version = json.loads((Path(__file__).resolve().parents[2] / 'package.json').read_text())['version']
    manifest = plistlib.loads((args.app / 'Contents/Info.plist').read_bytes())
    if manifest['CFBundleShortVersionString'] != version:
        raise ValueError('Built app version differs from release manifest')
    args.output.mkdir(parents=True, exist_ok=True)
    name = f'BioDownloader-Lite-{version}-arm64'
    dmg = args.output / (name + '.dmg')
    archive = args.output / (name + '.app.tar.gz')
    if dmg.exists() or archive.exists():
        raise FileExistsError('Choose a fresh output directory')
    with tempfile.TemporaryDirectory(dir=args.output) as tmp:
        work = Path(tmp)
        volume = work / 'volume'
        volume.mkdir()
        app = volume / args.app.name
        subprocess.run(['ditto', '--norsrc', '--noextattr', args.app, app], check=True)
        subprocess.run(['codesign', '--force', '--deep', '--sign', '-', app], check=True)
        subprocess.run(['codesign', '--verify', '--deep', '--strict', app], check=True)
        with tarfile.open(work / archive.name, 'w:gz', compresslevel=9) as tar:
            tar.add(app, arcname=app.name, filter=archive_member)
        with tarfile.open(work / archive.name, 'r:gz') as tar:
            names = tar.getnames()
            if {Path(n).parts[0] for n in names} != {app.name} or names[0] != app.name:
                raise ValueError('Invalid updater archive root')
        (volume / 'Applications').symlink_to('/Applications')
        subprocess.run(['hdiutil', 'create', '-fs', 'HFS+', '-format', 'ULMO', '-volname',
                        f'BioDownloader Lite {version}', '-srcfolder', volume, work / dmg.name], check=True)
        subprocess.run(['hdiutil', 'verify', work / dmg.name], check=True)
        os.rename(work / archive.name, archive)
        os.rename(work / dmg.name, dmg)
    print(dmg, archive, sep='\n')


if __name__ == '__main__':
    main()
