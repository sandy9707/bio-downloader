"""Synchronize packaged desktop versions with the repository release manifest."""
import json
import re
from pathlib import Path


def sync_version(repo):
    version = json.loads((repo / 'package.json').read_text())['version']
    if not re.fullmatch(r'\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?', version):
        raise ValueError(f'Invalid release version: {version!r}')
    crate = repo / 'desktop-tauri/src-tauri'
    config = crate / 'tauri.conf.json'
    config_text = config.read_text()
    current = json.loads(config_text)['version']
    if current != version:
        config.write_text(config_text.replace(f'"version": "{current}"', f'"version": "{version}"', 1))
    for filename in ('Cargo.toml', 'Cargo.lock'):
        path = crate / filename
        text = path.read_text()
        updated, count = re.subn(r'(?m)^(name = "biodownloader-lite"\nversion = ")[^"]+(")$',
                                 lambda m: m[1] + version + m[2], text)
        if count != 1:
            raise ValueError(f'Missing or duplicate desktop package in {path}')
        if updated != text:
            path.write_text(updated)
    return version


if __name__ == '__main__':
    print(sync_version(Path(__file__).resolve().parents[2]))
