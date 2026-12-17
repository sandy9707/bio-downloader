import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createAccountPortal } from '../account-portal.mjs';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');

test('explicit click invokes only empty request; unavailable and duplicate clicks do not invoke', async () => {
  let enabled = false, resolve;
  const calls = [], notices = [], states = [];
  const portal = createAccountPortal({
    available: () => enabled,
    invoke: (...args) => { calls.push(args); return new Promise(done => { resolve = done; }); },
    render: () => states.push(portal.busy),
    report: (...args) => notices.push(args)
  });
  assert.equal(calls.length, 0);
  await portal.open(); assert.equal(calls.length, 0);
  enabled = true;
  const pending = portal.open();
  await portal.open();
  assert.deepEqual(calls, [['open_account_portal', { request: {} }]]);
  assert.equal(portal.busy, true);
  resolve(); await pending;
  assert.deepEqual(states, [true, false]);
  assert.match(notices.at(-1)[0], /已向系统浏览器发送打开请求/);
  assert.match(notices.at(-1)[0], /单独登录/);
  assert.equal(notices.at(-1)[1], false);
});

test('failure is local and sanitized; a later explicit retry is allowed', async () => {
  let calls = 0;
  const notices = [];
  const portal = createAccountPortal({ available: () => true,
    invoke: async () => { calls++; throw new Error('private credential and OS path'); },
    render() {}, report: (...args) => notices.push(args) });
  await portal.open();
  assert.equal(portal.busy, false);
  assert.equal(notices.at(-1)[1], true);
  assert.doesNotMatch(notices.at(-1)[0], /private|credential|OS path/);
  await portal.open(); assert.equal(calls, 2);
});

test('UI wiring has one explicit button, no credential reads or remote embed; normal handler only', () => {
  const controller = read('../account-portal.mjs');
  const app = read('../app.js');
  const html = read('../index.html');
  assert.doesNotMatch(controller, /localStorage|sessionStorage|fetch\(|window\.open|\.token|account\.|https:/);
  assert.match(app, /\$\('account-portal-open'\)\.addEventListener\('click', \(\) => void accountPortal\.open\(\)\)/);
  assert.match(app, /\$\('account-portal-open'\)\.disabled = !connected \|\| disposed \|\| accountPortal\.busy/);
  assert.equal((html.match(/id="account-portal-open"/g) || []).length, 1);
  assert.match(html, /在浏览器管理套餐与订单/);
  assert.match(html, /需单独网页登录原账号/);
  assert.match(html, /id="store-open"[^>]*>前往官网购买/);
  assert.match(app, /\$\('store-open'\)\.addEventListener\('click', \(\) => void accountPortal\.open\(\)\)/);
  assert.doesNotMatch(html, /href="https:\/\/biodown/);
  const iframes = html.match(/<iframe\b[^>]*>/gi) || [];
  assert.equal(iframes.length, 1, 'only the single sandboxed cloudEmbedFrame iframe is allowed');
  assert.match(iframes[0], /id="cloudEmbedFrame"/);
  assert.match(iframes[0], /sandbox="[^"]*allow-scripts[^"]*"/);
  assert.doesNotMatch(iframes[0], /\bsrc=/i);
  const host = read('../../src-tauri/src/lib.rs');
  assert.match(host, /tauri_adapter::open_account_portal,/);
  const validation = read('../../src-tauri/src/native_ui_validation.rs');
  assert.doesNotMatch(validation, /open_account_portal/);
});
