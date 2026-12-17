#!/usr/bin/env node
const { program } = require('commander');
const os = require('os');
const path = require('path');

const SERVER_VERSION = require('../../package.json').version;
process.env.BIODL_SERVER_VERSION = SERVER_VERSION;
process.env.BIODL_HEADLESS = '1';
const main = require('../../main');

function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0, n = value;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i ? 2 : 0)} ${units[i]}`;
}

program
  .name('biodl-lite')
  .description('BioDownloader Lite - 国内直连下载与本机 Web 服务')
  .version(SERVER_VERSION);

// 原版 Web/CLI 桥接，仅允许回环访问。
program
  .command('start')
  .description('启动后台下载服务与 Web 管理界面')
  .option('-p, --port <port>', '本机 Web 服务监听端口', 43281)
  .option('-h, --host <host>', '仅支持回环地址；远程使用 SSH 转发', '127.0.0.1')
  .action(async (options) => {
    if (!/^\d+$/.test(String(options.port)) || Number(options.port) > 65535) throw new Error('Web 端口必须为0–65535的整数');
    const { BiodlServer } = require('./server');
    const server = new BiodlServer({
      host: options.host,
      port: Number(options.port),
      enableIdentity: true
    });

    const shutdown = () => {
      Promise.resolve(server.stop()).finally(() => process.exit(0));
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);

    try {
      await server.start();
      const port = server.server.address().port;
      console.log(`BioDownloader Lite 本机界面：http://127.0.0.1:${port}
远程使用 SSH 转发，不开放公网端口：
ssh -N -L ${port}:127.0.0.1:${port} 用户名@服务器地址
按 Ctrl+C 停止服务。`);
    } catch (e) {
      console.error('启动服务失败:', e.message);
      process.exit(1);
    }
  });

// 3. biodl get: 命令行单项或批量下载
program
  .command('get <type> <accession>')
  .description('快速解析并下载生信数据 (SRA / EBI / GEO / 直链)')
   .option('-o, --output <dir>', '保存目录', path.join(os.homedir(), process.platform === 'win32' ? 'Desktop' : 'Downloads'))
  .option('-c, --concurrent <number>', '同时下载的文件数（默认读取设置，未设置时为 5）')
  .option('--engine <name>', '本次 HTTP 下载引擎：native / aria2 / axel')
  .action(async (type, accession, options) => {
    if (options.engine && !['native', 'aria2', 'axel'].includes(options.engine)) throw new Error('引擎必须是 native、aria2 或 axel');
    if (options.concurrent !== undefined && (!Number.isSafeInteger(Number(options.concurrent)) || Number(options.concurrent) < 1)) throw new Error('并发下载数必须为正整数');
    const typeMap = {
      'sra': 'sra_raw',
      'ebi': 'ebi_raw',
      'ena': 'ebi_raw',
      'geo': 'geo_suppl',
      'links': 'links'
    };
    const realType = typeMap[type.toLowerCase()] || type;

    console.log(`🔍 正在解析 ${realType} 编号: ${accession}...`);
    try {
      const files = await main.callIpcHandler('check-download-size', { type: realType, inputVal: accession });
      if (!files.length) {
        console.log('❌ 未找到可下载的文件');
        process.exitCode = 1;
        return;
      }
      console.log(`✅ 解析到 ${files.length} 个任务:`);
      files.forEach(f => console.log(`   - ${f.name} (${(f.size / (1024*1024)).toFixed(2)} MB)`));

      // 启动下载
      console.log('🚀 正在启动直连下载...');
      main.eventBus.on('download-progress', (data) => {
        process.stdout.write(`\r[进度] ${data.percentage}% | 速度: ${data.speed}      `);
      });
      main.eventBus.on('download-status', (data) => {
        if (data.status === 'completed') console.log(`\n🎉 [已完成] ${data.fileName}`);
        if (data.status === 'failed') { console.log(`\n❌ [失败] ${data.fileName}: ${data.speed}`); process.exitCode = 1; }
      });

      if (options.concurrent !== undefined && typeof main.setStandaloneCliConcurrency === 'function') {
        main.setStandaloneCliConcurrency(Number(options.concurrent));
      }
      await main.callIpcHandler('start-download', {
        files: files.map(file => ({ ...file, networkMode: 'direct', ...(options.engine && /^https?:/i.test(file.url) ? { engine: options.engine } : {}) })),
        targetDir: path.resolve(options.output),
        maxConcurrent: options.concurrent
      });

    } catch (e) {
      console.error('下载出错:', e.message);
      process.exitCode = 1;
    }
  });

// 5. biodl status: 查询下载状态与任务历史
program
  .command('status')
  .description('查看当前 profile 已保存的完成历史（非实时任务）')
  .action(async () => {
    const data = await main.callIpcHandler('get-transfers-history');
    console.log('=== 当前 profile 已保存的完成历史（非实时任务） ===');
    console.log('独立 get 下载暂不自动归档到此列表；运行中 GUI 的任务请使用 gui-status。');
    if (!data.completed.length) console.log('  (暂无完成记录)');
    else data.completed.slice(0, 5).forEach(c => console.log(`  - ✅ ${c.name} (${c.completedAt})`));
  });

program.command('paths').description('显示程序、配置及默认下载目录（不显示凭据）')
  .action(async () => {
    const settings = await main.callIpcHandler('get-settings');
    const data = require('../../src/main/lite-profile').headlessProfile();
    const appDir = path.resolve(__dirname, '../..');
    console.log('程序目录: ' + appDir);
    console.log('配置、历史与会话目录: ' + data);
    console.log('默认下载目录: ' + (settings.defaultDir || path.join(os.homedir(), 'Downloads')));
    console.log('下载文件和断点保存在各任务的目标目录，请一起保留。');
    const status = await main.callIpcHandler('plugin-get-status');
    for (const plugin of status.plugins || []) {
      if (!['native','aria2','axel','curl'].includes(plugin.id)) continue;
      console.log(`引擎 ${plugin.id}: ${plugin.internal ? '内置 JavaScript / Worker' : (plugin.path || '未找到可执行程序')} (${plugin.usable ? '就绪' : '不可用'})`);
    }
    if (data === appDir || data.startsWith(appDir + path.sep)) console.log('注意：当前 BIODL_LITE_DATA_DIR 位于程序目录内。删除程序前请先备份并迁移此目录，然后更新环境变量。');
  });

function desktopProfile() {
  return require('../../src/main/lite-profile').desktopProfile();
}
program.command('gui-status').description('查询同账户运行中GUI的传输状态')
  .action(async () => {
    try { console.log(JSON.stringify(await require('../../src/main/desktop-command').callDesktop(desktopProfile(), 'status'), null, 2)); }
    catch (e) { console.error(e.message);process.exitCode = 1; }
  });
program.command('gui-get <type> <accession>').description('把下载任务提交给运行中的GUI，不另启动下载内核')
  .option('-o, --output <dir>', '最终保存目录', process.platform === 'win32' ? 'Z:\\11' : path.join(os.homedir(), 'Downloads'))
  .action(async (type, accession, options) => {
    try { console.log(JSON.stringify(await require('../../src/main/desktop-command').callDesktop(desktopProfile(), 'submit', { type, accession, output: path.resolve(options.output) }), null, 2)); }
    catch (e) { console.error(e.message);process.exitCode = 1; }
  });
program.parseAsync(process.argv).catch(error => { console.error('操作失败:', error.message); process.exitCode = 1; });
