"""Integrate the Lite adapter into the installed merchant server (output is staged separately)."""
from pathlib import Path
import sys
source, target = map(Path, sys.argv[1:])
text = source.read_text()
def change(old, new):
    global text
    assert text.count(old) == 1, 'Unexpected server layout'
    text = text.replace(old, new)
change('registerLiteEntitlement(app, redis, getRedisKey, apiLimiter, redisHealthCheck);', '''registerLiteEntitlement(app, redis, getRedisKey, apiLimiter, redisHealthCheck);
const liteOrders = require('./modules/lite-purchase/lite-orders.cjs').register({app,redis,getRedisKey,apiLimiter,redisHealthCheck,buildEpayCheckoutUrl,queryEpayOrder});''')
change(': `Bio-Downloader 套餐`;', ": orderObj.orderType === 'lite_membership' ? `BioDownloader Lite ${ {month:'月',quarter:'季度',year:'年度',permanent:'永久'}[orderObj.plan] }会员` : `Bio-Downloader 套餐`;")
change("const result = await settlePaidOrder(out_trade_no, trade_no, money);", "if (String(out_trade_no).startsWith('LITE_') && String(data.pid) !== String(EPAY_CONFIG.pid)) return res.send('fail');\n      const result = await settlePaidOrder(out_trade_no, trade_no, money);")
change('async function settlePaidOrder(outTradeNo, tradeNo, money) {', "async function settlePaidOrder(outTradeNo, tradeNo, money) {\n  if (String(outTradeNo).startsWith('LITE_')) return liteOrders.settle(outTradeNo, tradeNo, money);")
change("    const tradeStatus = obj.trade_status || inner.trade_status;", """    const tradeStatus = obj.trade_status || inner.trade_status;
    if (String(outTradeNo).startsWith('LITE_')) {
      const details = {...obj,...inner};
      if (String(details.out_trade_no) !== outTradeNo || (details.pid != null && String(details.pid) !== String(EPAY_CONFIG.pid))) return {status:'NOT_PAID'};
      if ((tradeStatus === 'TRADE_SUCCESS' || (String(details.code) === '1' && String(details.status) === '1')) && details.trade_no && details.money != null)
        return {status:'TRADE_SUCCESS',trade_no:String(details.trade_no),money:details.money};
      return {status:'NOT_PAID'};
    }""")
target.write_text(text)
