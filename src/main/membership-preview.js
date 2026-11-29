'use strict';
const {legacyBenefit}=require('./membership-policy');
function invalid(message){throw Object.assign(Error('迁移预览数据无效：'+message),{code:'MIGRATION_PREVIEW_INVALID'});}
function id(value){if(typeof value!=='string'||!value.trim()||value.length>256)invalid('标识无效');return value;}
function money(value){if(!Number.isSafeInteger(value)||value<0)invalid('金额不是非负整数分');return value;}
function previewMembershipMigration({accounts,payments,refunds}){
 if(![accounts,payments,refunds].every(Array.isArray))invalid('需要规范化账号/付款/退款数组');
 const users=new Map();
 for(const account of accounts){const key=id(account.accountId);if(users.has(key))invalid('重复账号');users.set(key,{accountId:key,paidCents:0,refundedCents:0,complete:account.historyComplete===true,issues:[]});}
 const orders=new Map(),returns=new Map(),orderOwners=new Map();
 for(const payment of payments){
  const event={orderId:id(payment.orderId),accountId:id(payment.accountId),paidCents:money(payment.paidCents),status:payment.status};
  const user=users.get(event.accountId);if(!user)invalid('付款无法归属账号');
  if(!['paid','pending','cancelled'].includes(event.status))invalid('付款状态未知');
  if(!orderOwners.has(event.orderId))orderOwners.set(event.orderId,new Set());
  orderOwners.get(event.orderId).add(event.accountId);
  if(orders.has(event.orderId)){
   const old=orders.get(event.orderId);
   if(JSON.stringify(old)!==JSON.stringify(event)){user.issues.push('conflicting-order:'+event.orderId);users.get(old.accountId).issues.push('conflicting-order:'+event.orderId);}
  }else orders.set(event.orderId,event);
 }
 for(const event of orders.values())if(event.status==='paid'){const user=users.get(event.accountId);user.paidCents+=event.paidCents;if(!Number.isSafeInteger(user.paidCents))invalid('累计付款溢出');}
 for(const refund of refunds){
  const event={refundId:id(refund.refundId),orderId:id(refund.orderId),refundedCents:money(refund.refundedCents),status:refund.status};
  const order=orders.get(event.orderId);if(!order)invalid('退款无法归属订单');
  if(!['succeeded','pending','failed'].includes(event.status))invalid('退款状态未知');
  const user=users.get(order.accountId);
  if(event.status==='pending')for(const owner of orderOwners.get(event.orderId))users.get(owner).issues.push('refund-pending:'+event.refundId);
  if(returns.has(event.refundId)){
   const old=returns.get(event.refundId);
   if(JSON.stringify(old)!==JSON.stringify(event)){user.issues.push('conflicting-refund:'+event.refundId);users.get(orders.get(old.orderId).accountId).issues.push('conflicting-refund:'+event.refundId);}
  }else returns.set(event.refundId,event);
 }
 const refundedByOrder=new Map();
 for(const event of returns.values())if(event.status==='succeeded'){
  const order=orders.get(event.orderId),user=users.get(order.accountId);
  user.refundedCents+=event.refundedCents;if(!Number.isSafeInteger(user.refundedCents))invalid('累计退款溢出');
  const amount=(refundedByOrder.get(event.orderId)||0)+event.refundedCents;refundedByOrder.set(event.orderId,amount);
  if(order.status!=='paid'||amount>order.paidCents)user.issues.push('invalid-order-refund:'+event.orderId);
 }
 const rows=[...users.values()].map(user=>{
  const benefit=legacyBenefit({...user,complete:user.complete&&user.issues.length===0});
  return {accountId:user.accountId,paidCents:user.paidCents,refundedCents:user.refundedCents,...benefit,issues:[...new Set(user.issues)].sort()};
 }).sort((a,b)=>a.accountId.localeCompare(b.accountId));
 return {mode:'preview-only',policyVersion:'lite-legacy-20261109',rows};
}
module.exports={previewMembershipMigration};
