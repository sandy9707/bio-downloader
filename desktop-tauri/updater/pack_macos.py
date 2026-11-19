#!/usr/bin/env python3
"""Create one signed app bundle root for Tauri's macOS update installer."""
import argparse
import os
import subprocess
import tarfile
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('app', type=Path)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    if not args.app.is_dir() or args.app.suffix != '.app':
        parser.error('expected a macOS .app bundle')
    subprocess.run(['codesign', '--verify', '--deep', '--strict', str(args.app)], check=True)
    try:
        with args.output.open('xb') as out:
            try:
                with tarfile.open(fileobj=out, mode='w:gz', dereference=False) as archive:
                    archive.add(args.app, arcname=args.app.name)
                out.flush()
                os.fsync(out.fileno())
            except BaseException:
                args.output.unlink()
                raise
    except FileExistsError:
        parser.error('output already exists')

if __name__ == '__main__':
    main()
