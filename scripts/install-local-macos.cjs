'use strict';
// Launch the legacy Electron build for a single, isolated local test session.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),cp=require('node:child_process');
const root=path.resolve(__dirname,'..');
const dependencies='/Volumes/lev/Documents/app/闲鱼业务/20260712_生信原始数据下载器/node_modules';
const electron=path.join(dependencies,'electron/dist/Electron.app');
if (process.platform !== 'darwin') throw Error('此测试仅用于本机 macOS');
const temporaryRoot = fs.realpathSync(os.tmpdir());
const temporary = fs.mkdtempSync(path.join(temporaryRoot, 'biodl-local-qa-'));
const candidate = path.join(temporary, 'BioDownloader Lite 测试版.app');
const profile = path.join(temporary, 'profile');
try{
 cp.execFileSync('/usr/bin/ditto',[electron,candidate]);
 const resources=path.join(candidate,'Contents/Resources');
 const defaultApp=path.join(resources,'default_app.asar');
 if(fs.existsSync(defaultApp))fs.unlinkSync(defaultApp);
 const app=path.join(resources,'app');fs.mkdirSync(app,{recursive:true});
 for(const name of ['main.js','preload.js','renderer.js','index.html','logo.png','speedtest.html','shared','icons','img','src','packages']){
  const from=path.join(root,name);if(fs.existsSync(from))fs.cpSync(from,path.join(app,name),{recursive:true});
 }
 const pkg=JSON.parse(fs.readFileSync(path.join(root,'package.json'),'utf8'));
 const installed={...pkg,name:'bio-downloader-lite-local-test',productName:'BioDownloader Lite 测试版',version:pkg.version,localBuild:{installedAt:new Date().toISOString(),source:root}};
 delete installed.build;delete installed.devDependencies;delete installed.scripts;
 fs.writeFileSync(path.join(app,'package.json'),JSON.stringify(installed,null,2));
 const seen=new Map();
 function copyDependency(name,from,parent=app){
  let manifest;
  try{manifest=require.resolve(name+'/package.json',{paths:[from,dependencies]});}
  catch(error){let entry=require.resolve(name,{paths:[from,dependencies]});let directory=path.dirname(entry);for(;;){const file=path.join(directory,'package.json');if(fs.existsSync(file)&&JSON.parse(fs.readFileSync(file,'utf8')).name===name){manifest=file;break;}const parent=path.dirname(directory);if(parent===directory)throw error;directory=parent;}}
  const data=JSON.parse(fs.readFileSync(manifest,'utf8'));const directory=path.dirname(manifest);
  let destination=path.join(app,'node_modules',name);
  if(seen.has(name)){if(seen.get(name)===data.version)return;destination=path.join(parent,'node_modules',name);if(fs.existsSync(destination))return;}
  else seen.set(name,data.version);
  fs.cpSync(directory,destination,{recursive:true});
  for(const child of Object.keys(data.dependencies||{}))copyDependency(child,directory,destination);
  for(const child of Object.keys(data.optionalDependencies||{})){try{copyDependency(child,directory,destination);}catch(error){if(error.code!=='MODULE_NOT_FOUND')throw error;}}
 }
 for(const name of Object.keys(pkg.dependencies))copyDependency(name,root);
 const plist=path.join(candidate,'Contents/Info.plist');
 fs.renameSync(path.join(candidate,'Contents/MacOS/Electron'),path.join(candidate,'Contents/MacOS/BioDownloaderLite'));
 cp.execFileSync('/usr/bin/plutil',['-replace','CFBundleExecutable','-string','BioDownloaderLite',plist]);
 for(const [key,value] of Object.entries({CFBundleIdentifier:'com.biodl.downloader.lite.localtest',CFBundleName:'BioDownloader Lite 测试版',CFBundleDisplayName:'BioDownloader Lite 测试版',CFBundleShortVersionString:pkg.version,CFBundleVersion:pkg.version}))cp.execFileSync('/usr/bin/plutil',['-replace',key,'-string',value,plist]);
 if(fs.existsSync(path.join(root,'icons/icon.icns'))){fs.copyFileSync(path.join(root,'icons/icon.icns'),path.join(resources,'biodl.icns'));cp.execFileSync('/usr/bin/plutil',['-replace','CFBundleIconFile','-string','biodl.icns',plist]);}
 // Preserve Electron's signed frameworks; ad-hoc sign the locally modified outer bundle.
 cp.execFileSync('/usr/bin/codesign',['--force','--deep','--sign','-',candidate],{stdio:'inherit'});
 const env = { ...process.env, BIODL_LITE_DATA_DIR: profile };
 delete env.ELECTRON_RUN_AS_NODE;
 console.log('已启动临时测试会话，退出测试应用后会清理本轮副本。');
 cp.execFileSync(path.join(candidate, 'Contents/MacOS/BioDownloaderLite'), [`--user-data-dir=${profile}`], { env, stdio: 'inherit' });
} finally {
 if (fs.realpathSync(temporary) !== temporary || path.dirname(temporary) !== temporaryRoot || !path.basename(temporary).startsWith('biodl-local-qa-')) {
   throw Error('临时测试目录校验失败');
 }
 fs.rmSync(temporary, { recursive: true });
}
