// Build an explicit allowlist; private backend, profiles and credentials are never packaged.
if (process.platform !== 'linux' || process.arch !== 'x64') throw new Error('Linux x64 构建必须在 Linux x64 宿主运行；禁止混入其他平台运行时');
const fs = require('fs'), path = require('path'), cp = require('child_process'), crypto = require('crypto');
const root = path.resolve(__dirname, '..'), version = require('../package.json').version;
const runtime = process.env.BIODL_NODE_RUNTIME || process.execPath;
require('./linux-runtime-preflight').checkLinuxRuntime(runtime);
const out = path.join(root, 'dist'), bundle = path.join(out, 'BioDownloader-Lite-Linux-x64');
if (path.resolve(bundle) !== path.join(root, 'dist', 'BioDownloader-Lite-Linux-x64')) throw new Error('Unexpected bundle path');
fs.rmSync(bundle, { recursive: true, force: true });fs.mkdirSync(bundle, { recursive: true });
for (const item of ['main.js','renderer.js','preload.js','index.html','speedtest.html','package.json','package-lock.json','THIRD_PARTY_NOTICES.md','packages','shared','img','src/main']) {
  fs.cpSync(path.join(root, item), path.join(bundle,item), {recursive:true});
}
// Keep the Lite identity adapter (api-client.js). Only the Pro backend and
// in-place update entry points are excluded, as in the desktop package.
for (const name of ['backend-request.js', 'hot-update.js', 'linux-update.js', 'update-download.js']) {
  const target = path.resolve(bundle, 'src/main', name);
  if (path.dirname(target) !== path.join(bundle, 'src/main')) throw new Error('Unexpected core exclusion path');
  fs.unlinkSync(target);
}
for (const item of ['axel', 'aria2', 'AXEL-LICENSE.txt', 'OPENSSL-LICENSE.txt']) {
  fs.cpSync(path.join(root, 'bin/linux', item), path.join(bundle, 'bin/linux', item), { recursive: true });
}
fs.mkdirSync(path.join(bundle,'runtime'),{recursive:true});
fs.copyFileSync(runtime,path.join(bundle,'runtime/node'));
require('./linux-runtime-preflight').checkLinuxRuntime(path.join(bundle,'runtime/node'));
fs.copyFileSync(path.join(root,'packages/cli/biodl'),path.join(bundle,'biodl'));
fs.copyFileSync(path.join(root,'logo.png'),path.join(bundle,'packages/web/logo.png'));
for(const file of ['runtime/node','biodl','bin/linux/axel','bin/linux/aria2/aria2c'])fs.chmodSync(path.join(bundle,file),0o755);

cp.execFileSync('npm',['ci','--omit=dev','--ignore-scripts','--no-audit'],{cwd:bundle,stdio:'inherit'});
cp.execFileSync(path.join(bundle,'runtime/node'),['--version'],{stdio:'inherit'});
cp.execFileSync(path.join(bundle,'bin/linux/axel'),['--version'],{stdio:'inherit'});
cp.execFileSync(path.join(bundle,'bin/linux/aria2/aria2c'),['--version'],{stdio:'inherit'});
const name=`BioDownloader-Lite-Linux-x64-${version}.tar.gz`;
cp.execFileSync('tar',['-czf',path.join(out,name),'-C',out,'BioDownloader-Lite-Linux-x64']);
const hash=crypto.createHash('sha256').update(fs.readFileSync(path.join(out,name))).digest('hex');
fs.writeFileSync(path.join(out,name+'.sha256'),`${hash}  ${name}\n`);
console.log('LINUX_PACKAGE',JSON.stringify({version,name,sha256:hash,bytes:fs.statSync(path.join(out,name)).size}));
