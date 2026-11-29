(() => {
  let generation = 0;
  async function refresh() {
    const owner = typeof identity === 'undefined' ? null : identity;
    const epoch = ++generation;
    const account = owner ? String(owner.accountId) : null;
    LitePioneer.draw(null);
    try {
      const headers = owner ? {Authorization: `Bearer ${owner.token}`, 'X-Lite-Account-Id': account} : {};
      const res = await fetch('/api/lite/pioneer', {headers, cache:'no-store', redirect:'error', credentials:'same-origin', signal:AbortSignal.timeout(10000)});
      if (!res.ok) return;
      const record = LitePioneer.parse(await res.json(), account);
      if (epoch === generation) LitePioneer.draw(record);
    } catch { /* The unconfirmed state is already visible. */ }
  }
  for (const name of ['lite-account-changed','lite-pioneer-refresh','pageshow','focus']) window.addEventListener(name,refresh);
  refresh();
})();
