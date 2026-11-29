'use strict';
// Input: sanitized export of the old /api/user/orders projection, already bound
// to an account by a trusted exporter. Never read Redis or account tokens here.
function normalizeLegacyOrders({accountId,orders}){
 if(typeof accountId!=='string'||!accountId.trim()||accountId.length>256||!Array.isArray(orders))throw Error('旧订单导出格式无效');
 const payments=[],excluded=[],issues=[];
 for(const order of orders){
  if(!order||typeof order.orderId!=='string'||!order.orderId.trim()||order.orderId.length>256)throw Error('旧订单标识无效');
  const orderId=order.orderId;
  if(order.payType==='balance'){excluded.push({orderId,reason:'internal-balance-spend-not-new-cash'});continue;}
  if(order.payType!=='alipay'||!['package','balance_recharge'].includes(order.orderType)){issues.push({orderId,reason:'unknown-payment-origin'});continue;}
  // Reject ambiguous floats instead of silently rounding an export.
  const amount=String(order.amount);
  if(!/^\d+(?:\.\d{1,2})?$/.test(amount)){issues.push({orderId,reason:'invalid-amount'});continue;}
  const [whole,fraction='']=amount.split('.');const cents=Number(whole)*100+Number(fraction.padEnd(2,'0'));
  if(!Number.isSafeInteger(cents)||cents<0){issues.push({orderId,reason:'invalid-amount'});continue;}
  if(!['paid','pending'].includes(order.status)){issues.push({orderId,reason:'unknown-order-status'});continue;}
  payments.push({accountId,orderId,paidCents:cents,status:order.status});
 }
 return {payments,excluded,issues,historyComplete:false,refundsComplete:false};
}
module.exports={normalizeLegacyOrders};
