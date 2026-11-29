// No account state, credentials, or URL crosses this boundary.
export function createAccountPortal({ invoke, available, render, report }) {
  let busy = false;
  return {
    get busy() { return busy; },
    async open() {
      if (busy || !available()) return;
      busy = true; render();
      report('正在请求系统浏览器打开官网…', false);
      try {
        await invoke('open_account_portal', { request: {} });
        report('已向系统浏览器发送打开请求；请在网页单独登录原账号。若未出现页面，请检查默认浏览器设置。', false);
      } catch {
        // Never echo arbitrary bridge/OS errors or credential-bearing text.
        report('打开请求未确认。请稍候重试；若仍无法打开，请检查默认浏览器设置。', true);
      } finally {
        busy = false; render();
      }
    }
  };
}
