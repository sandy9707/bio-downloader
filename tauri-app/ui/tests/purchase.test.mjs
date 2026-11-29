import test from 'node:test';
import assert from 'node:assert/strict';
import { createPurchase } from '../purchase.mjs';
const simulate = async (method, response, expected) => {
  const calls = [];
  const purchase = createPurchase(async args => {calls.push(args); return response();});
  const first = purchase.submit('pkg_10g',2,method);
  await purchase.submit('pkg_10g',2,method);
  const result = await first;
  await purchase.submit('pkg_10g',2,method);
  assert.equal(purchase.stage, expected);
  assert.deepEqual(calls,[{action:{action:'createOrder',packageId:'pkg_10g',quantity:2,payType:method}}]);
  return result;
};
test('balance confirmation performs one debit request', async()=>await simulate('balance',()=>({success:true,isBalancePay:true}), 'paid'));
test('Alipay preserves the order number for read-only payment handoff', async()=> assert.equal((await simulate('alipay',()=>({success:true,checkoutUrl:'https://example.invalid/submit.php?out_trade_no=ORD_123_A'}),'pending')).id,'ORD_123_A'));
test('a lost response and a rejected payment require order review', async()=>{
  await simulate('balance',()=>{throw Error('simulated disconnect');},'review');
  await simulate('balance',()=>({error:'模拟余额不足'}),'review');
});
