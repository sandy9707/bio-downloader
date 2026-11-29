#!/usr/bin/env python3
"""Stage the same renderer and backend used by the released desktop application."""
import argparse,json,shutil,subprocess,sys
from pathlib import Path
p=argparse.ArgumentParser();p.add_argument('--runtime',required=True,type=Path);p.add_argument('--modules',required=True,type=Path);p.add_argument('--platform',default=sys.platform);p.add_argument('--engines',type=Path);args=p.parse_args()
base=Path(__file__).resolve().parents[1];repo=base.parent; ui=base/'ui';resources=base/'src-tauri/resources';app=resources/'app'
for d in [ui,resources,app]:d.mkdir(parents=True,exist_ok=True)
def cp(src,dst):
 if src.is_dir(): shutil.copytree(src,dst,dirs_exist_ok=True)
 else:dst.parent.mkdir(parents=True,exist_ok=True);shutil.copy2(src,dst)
for f in ['renderer.js','shared','img','logo.png']:cp(repo/f,ui/f)
cp(base/'updater'/'settings.js',ui/'update-settings.js')
for f in ['index.html','speedtest.html']:
 text=(repo/f).read_text();text=text.replace('<head>','<head>\n<script src="desktop-bridge.js"></script>',1)
 if f=='index.html': text=text.replace('</head>','<script defer src="update-settings.js"></script>\n</head>',1)
 if f == 'index.html' and args.platform == 'darwin':
  # WKWebView can suspend opacity animations while the display is inactive.
  text = text.replace('</head>', '<style>.tab-view,.source-panel,.tab-content,.source-tab,.input-section {animation:none!important}</style></head>', 1)
 (ui/f).write_text(text)
preload=(repo/'preload.js').read_text().split('\n',1)[1];preload=preload.replace('contextBridge.exposeInMainWorld(\'api\', {','window.api = {',1);assert preload.rstrip().endswith('});');preload=preload.rstrip()[:-3]+'};\n';(ui/'desktop-bridge.js').write_text('(function(){\n'+(base/'scripts'/'bridge-prefix.js').read_text()+'\n'+preload+'\n})();\n')
for f in ['main.js','shared','src/main','src/download','packages/cli','package.json']:
 if (repo/f).exists():cp(repo/f,app/f)
# Include auxiliary modules pulled in by main; platform-specific bundled engines are selected below.
for item in (repo/'src').iterdir():
 if item.name not in ['bin','main','download']:cp(item,app/'src'/item.name)
platform='win32' if args.platform.startswith('win') else args.platform
engines=args.engines or repo/'src/bin'/platform
cp(engines,app/'src/bin'/platform)
for f in ['entry.cjs','dispatch.cjs']:cp(base/'sidecar'/f,resources/f)
cp(args.modules,app/'node_modules');cp(args.runtime,resources/('runtime.exe' if platform=='win32' else 'runtime'))
# The copied application manifest is also the release version authority for Rust.
from sync_version import sync_version
print('Staged', sync_version(repo), ui, resources)
