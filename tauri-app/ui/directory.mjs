// User-triggered picker only. No query, transfer, storage or filesystem ownership.
export function createDirectoryPicker({ available, read, write, invoke, render, report }) {
  let busy = false, revision = 0;
  return {
    get busy() { return busy; },
    invalidate() { ++revision; },
    async choose() {
      if (busy || !available()) return;
      busy = true;
      const capturedRevision = revision, original = read();
      const current = () => available() && revision === capturedRevision && read() === original;
      render(); report('请选择已存在的下载目录；取消将保留原位置。');
      try {
        const directory = await invoke('choose_download_directory');
        if (!current()) return;
        if (directory === null) { report('已取消选择，原下载位置未改变。'); return; }
        if (typeof directory !== 'string' || !directory || directory.includes('\0')) throw new Error('原生目录选择回执无效');
        write(directory);
        report('已选择下载目录；未扫描目录，也未开始下载。');
      } catch (error) {
        if (current()) report(`选择目录失败：${String(error)}。原下载位置未改变。`, true);
      } finally { busy = false; render(); }
    }
  };
}
