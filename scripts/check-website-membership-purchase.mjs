// Run with: node scripts/check-website-membership-purchase.mjs (uses the installed Ego Lite browser).
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export async function checkWebsitePurchase(page) {
  const files = new Map();
  for (const name of ['user.html','lite-account.js','lite-purchase.js','lite-page-shell.js','lite-pioneer.js','pioneer-view.js']) {
    files.set('/downloads/lite/' + name, await readFile(new URL('../website/lite/' + name,import.meta.url)));
  }
  const users = {member:9011, other:9012};
  const tiers = {9011:'permanent', 9012:'expired'};
  const orderId = 'LITE_' + 'c'.repeat(32);
  let posts = 0, paid = false, rejected = '', mismatch = false, ownerOfOrder, outage = false;
  let delayNext, release, legacyMarkup = false;
  const ordersRead = [];
  const plans = ['month','quarter','year','permanent'].map((plan,i) => ({plan,days:[30,90,365,null][i],amountCents:[680,1980,3980,3980][i]}));
  const server = createServer(async (req,res) => {
    function json(data, code = 200) {
      res.writeHead(code, {'Content-Type':'application/json', 'Cache-Control':'no-store'}); res.end(JSON.stringify(data));
    }
    try {
      const {pathname} = new URL(req.url,'http://127.0.0.1');
      if (files.has(pathname)) {
        res.writeHead(200, {'Content-Type':pathname.endsWith('.js')?'text/javascript':'text/html; charset=utf-8',
          'Content-Security-Policy':"default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'", 'Cache-Control':'no-store'});
        const content = files.get(pathname);
        if (legacyMarkup && pathname.endsWith('/user.html')) {
          return res.end(content.toString().replace(/<p id="purchaseEligibility"[^>]*><\/p>/,'').replaceAll('member-guard-1','pioneer1'));
        }
        return res.end(content);
      }
      if (pathname.startsWith('/theme/')) {
        res.writeHead(200,{'Content-Type':pathname.endsWith('.js')?'text/javascript':'text/css'}); return res.end();
      }
      if (pathname==='/api/auth/login') {
        let body=''; for await (const chunk of req) body+=chunk;
        const uid=users[JSON.parse(body).username];
        return json(uid?{uid,token:'fixture-'+uid}:{error:true},uid?200:401);
      }
      const uid = req.headers['x-lite-account-id'];
      if (!tiers[uid] || req.headers.authorization !== 'Bearer fixture-'+uid) return json({error:true},401);
      if (pathname==='/api/lite/entitlement') {
        const status=tiers[uid];
        if (delayNext) { const notify=delayNext; delayNext=null; await new Promise(done=>{release=done;notify();}); }
        return json({product:'lite',accountId:mismatch?'9000':uid,status,expiresAt:status==='active'?'2030-01-01T00:00:00.000Z':null});
      }
      if (pathname==='/api/lite/pioneer') return json({product:'lite',accountId:uid,claimed:0,remaining:200,capacity:200,amountCents:3980,isPioneer:false,rank:null});
      if (pathname==='/api/lite/plans') return outage?json({error:true},503):json({success:true,plans});
      if (pathname==='/api/lite/orders' || pathname==='/api/lite/orders/'+orderId) {
        if (req.method==='POST') {
          posts++;
          if (rejected || tiers[uid]==='permanent') return json({success:false,code:rejected||'ALREADY_PERMANENT'},409);
          let body=''; for await (const chunk of req) body+=chunk;
          assert.deepEqual(JSON.parse(body),{plan:'month',payType:'wxpay'});
          ownerOfOrder=uid;
        } else { ordersRead.push(uid); if (ownerOfOrder!==uid) return json({error:true},404); }
        const status=paid?'paid':tiers[uid]==='permanent'?'closed':'pending';
        return json({success:true,orderId,plan:'month',amountCents:680,status,
          ...(status==='pending'?{checkoutUrl:'https://zpayz.cn/submit.php?out_trade_no='+orderId}:{})});
      }
      return json({error:true},404);
    } catch(error) { json({error:true},500); console.error(error); }
  });
  await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
  const wait = predicate => page.waitForFunction(predicate,undefined,{timeout:6500});
  const blocked = () => wait(() => document.querySelector('#purchaseCreate').disabled && document.querySelector('#purchasePlan').disabled &&
    document.querySelector('#purchaseChannel').disabled && document.querySelectorAll('#purchasePlan option:disabled').length===4 &&
    document.querySelector('#purchaseEligibility').textContent.includes('不可重复购买') && document.querySelector('#purchaseCreate').textContent==='不可重复购买');
  const eligible = () => wait(() => !document.querySelector('#purchaseCreate').disabled && !document.querySelector('#purchasePlan').disabled &&
    document.querySelectorAll('#purchasePlan option:enabled').length===4 && document.querySelector('#purchaseEligibility').hidden);
  async function login(user) {
    await page.fill('#loginUsername',user); await page.fill('#loginPassword','fixture-login');
    await page.click('#login-pane button',{label:'登录测试账号'});
    await wait(() => !document.querySelector('#appView').hidden);
  }
  try {
    await page.goto('http://127.0.0.1:'+server.address().port+'/downloads/lite/user.html?plan=month#purchase');
    await login('member'); await blocked();
    await page.evaluate(() => document.querySelector('#purchaseForm').requestSubmit()); assert.equal(posts,0);
    await page.click('#logoutButton',{label:'退出永久会员'});
    await login('other'); await eligible();
    mismatch=true; await page.click('#refreshButton',{label:'核对账号绑定'});
    await wait(() => document.querySelector('#purchaseEligibility').textContent.includes('无法确认') && document.querySelector('#purchaseCreate').disabled);
    mismatch=false; await page.click('#refreshButton',{label:'恢复有效权益'}); await eligible();
    // Submit without a browser-focus refresh in between to exercise the form's own preflight.
    tiers[9012]='permanent'; await page.evaluate(() => document.querySelector('#purchaseForm').requestSubmit());
    await blocked(); assert.equal(posts,0);
    tiers[9012]='active'; await page.click('#refreshButton',{label:'刷新会员权益'}); await eligible();
    await page.selectOption('#purchaseChannel','wxpay');
    rejected='CHECKOUT_REQUEST_CONFLICT'; await page.click('#purchaseCreate',{label:'核对订单冲突'});
    await wait(() => document.querySelector('#purchaseState').textContent.includes('不可用') && !document.querySelector('#purchaseCreate').disabled);
    rejected='ALREADY_PERMANENT'; await page.click('#purchaseCreate',{label:'核对建单时权益'}); await blocked(); assert.equal(posts,2);
    rejected=''; await page.click('#refreshButton',{label:'更新购买资格'}); await eligible();
    await page.click('#purchaseCreate',{label:'创建模拟月订单'});
    await wait(() => !document.querySelector('#purchasePay').hidden && document.querySelector('#purchasePay').getAttribute('href')?.startsWith('https://zpayz.cn/submit.php'));
    assert.equal(posts,3); assert.equal(ownerOfOrder,'9012');
    tiers[9012]='permanent'; await page.click('#refreshButton',{label:'收回旧付款入口'}); await blocked();
    await wait(() => !document.querySelector('#purchasePay').hasAttribute('href') && !document.querySelector('#purchaseCheck').disabled && document.querySelector('#purchaseState').textContent.includes('关闭付款入口'));
    // A pointer click also restores window focus, whose automatic query may finish first.
    paid=true; await page.evaluate(() => document.getElementById('purchaseCheck').click());
    await wait(() => document.querySelector('#purchaseState').textContent.includes('已支付 ¥6.80'));
    await blocked(); assert(ordersRead.every(id=>id==='9012'));
    outage=true; await page.reload(); await blocked(); assert.equal(posts,3); outage=false;
    const delayed=new Promise(done=>{delayNext=done;});
    tiers[9012]='active';
    await page.evaluate(() => { document.getElementById('refreshButton').click(); window.qaOldLookup = refreshEntitlement(); });
    await delayed;
    await page.click('#logoutButton',{label:'切换测试账号'}); await login('member'); await blocked();
    release(); await page.evaluate(() => window.qaOldLookup); await blocked(); assert.equal(posts,3);
    legacyMarkup=true; await page.reload();
    await wait(() => !document.querySelector('#purchaseEligibility') && document.querySelectorAll('#purchasePlan option:disabled').length===4 &&
      document.querySelector('#purchaseCreate').disabled && document.querySelector('#purchaseCreate').textContent==='不可重复购买');
    await page.evaluate(() => document.getElementById('purchaseForm').requestSubmit()); assert.equal(posts,3);
    console.log('PASS website member controls, account mismatch, refresh, guard before POST, exact 409 code, ordinary checkout, pending suppression, paid history, pricing outage, account switch and legacy HTML');
  } finally {
    release?.(); server.closeAllConnections(); await new Promise(resolve=>server.close(resolve));
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const script = `const task=await taskSpace('本地 Lite 用户中心购买回归'); const test=await import(${JSON.stringify(import.meta.url)}); await test.checkWebsitePurchase(task.page('p1')); await task.finish({keep:[]});`;
  execFileSync('ego-browser',['nodejs','-e',script],{stdio:'inherit',timeout:120000});
}
