'use strict';
// Pure display/preview policy. Never authorizes a purchase, coupon or entitlement:
// authoritative eligibility and payment application must be server-side/atomic.
const TRIAL_DAYS=3;
function cents(value){if(!Number.isSafeInteger(value)||value<0)throw Error('金额必须为非负整数分');return value;}
function quotePlan(plan,{firstMonthlyPurchaseAvailable=false}={}){
 if(plan==='month')return {plan,priceCents:firstMonthlyPurchaseAvailable===true?680:980,originalPriceCents:980,introductory:firstMonthlyPurchaseAvailable===true};
 if(plan==='quarter')return {plan,priceCents:1980};
 if(plan==='year')return {plan,priceCents:3980};
 if(plan==='permanent')return {plan,priceCents:3980,originalPriceCents:40000};
 throw Error('未知会员套餐');
}
function legacyBenefit({paidCents,refundedCents,complete=false}){
 cents(paidCents);cents(refundedCents);
 if(complete!==true)return {kind:'review-required',reason:'history-incomplete'};
 if(refundedCents>paidCents)return {kind:'review-required',reason:'refund-exceeds-payment'};
 const netCents=paidCents-refundedCents;
 return {netCents,kind:netCents>=4000?'permanent':netCents>=2000?'year-coupon':netCents>=1000?'month-coupon':'none'};
}
module.exports={TRIAL_DAYS,quotePlan,legacyBenefit};
