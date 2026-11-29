'use strict';
const {normalizeLegacyOrders}=require('./legacy-order-normalizer');
const {previewMembershipMigration}=require('./membership-preview');
const {legacyBenefit}=require('./membership-policy');
// Observed records are enough for a human gift proposal, never enough to prove
// lifetime completeness. This output cannot be applied as an entitlement grant.
function previewLegacyGifts({accounts,refunds=[]}){
 if(!Array.isArray(accounts))throw Error('需要账号订单导出数组');
 const normalized=accounts.map(account=>({accountId:account.accountId,...normalizeLegacyOrders(account)}));
 const trades=new Map(),tradeIssues=new Map();
 for(const account of accounts)for(const order of account.orders){
  if(order.status!=='paid'||order.payType!=='alipay'||!['package','balance_recharge'].includes(order.orderType)||!order.tradeNo)continue;
  if(typeof order.tradeNo!=='string'||order.tradeNo.length>256){tradeIssues.set(account.accountId,true);continue;}
  const previous=trades.get(order.tradeNo);
  if(previous&&(previous.accountId!==account.accountId||previous.orderId!==order.orderId)){tradeIssues.set(account.accountId,true);tradeIssues.set(previous.accountId,true);}
  else trades.set(order.tradeNo,{accountId:account.accountId,orderId:order.orderId});
 }
 const observed=previewMembershipMigration({accounts:normalized.map(account=>({accountId:account.accountId,historyComplete:false})),payments:normalized.flatMap(account=>account.payments),refunds});
 const byAccount=new Map(normalized.map(account=>[account.accountId,account]));
 const orderOwners=new Map(),pendingAccounts=new Set();
 for(const account of normalized)for(const payment of account.payments){
  if(!orderOwners.has(payment.orderId))orderOwners.set(payment.orderId,new Set());
  orderOwners.get(payment.orderId).add(account.accountId);
 }
 for(const refund of refunds)if(refund.status==='pending')for(const accountId of orderOwners.get(refund.orderId)||[])pendingAccounts.add(accountId);
 return {mode:'gift-proposal-only',productionWrites:false,requiresUserConfirmation:true,rows:observed.rows.map(row=>{
  const source=byAccount.get(row.accountId);
  const issues=[...row.issues,...source.issues.map(issue=>issue.reason+':'+issue.orderId)];
  if(pendingAccounts.has(row.accountId))issues.push('refund-pending');
  if(tradeIssues.has(row.accountId))issues.push('ambiguous-provider-trade');
  const proposal=issues.length?{kind:'review-required'}:legacyBenefit({paidCents:row.paidCents,refundedCents:row.refundedCents,complete:true});
  return {accountId:row.accountId,observedPaidCents:row.paidCents,observedRefundedCents:row.refundedCents,proposedKind:proposal.kind,observedNetCents:proposal.netCents??null,historyComplete:false,refundsComplete:false,excludedWalletOrders:source.excluded.length,issues,warnings:['surviving-orders-only','refund-history-unconfirmed','not-an-entitlement-grant']};
 })};
}
module.exports={previewLegacyGifts};
