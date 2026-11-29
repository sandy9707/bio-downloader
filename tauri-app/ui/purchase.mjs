// One confirmation sends one creation request. Reconciliation uses only order reads.
export function createPurchase(send) {
  let stage = 'idle';
  return {
    get stage() { return stage; },
    async submit(packageId, quantity, payType) {
      if (stage !== 'idle') return;
      if (!packageId || !Number.isInteger(quantity) || quantity < 1 || quantity > 99 || !['alipay','balance'].includes(payType)) throw new Error('请选择支付方式和有效数量');
      stage = 'submitting';
      try {
        const result = await send({action:{action:'createOrder', packageId, quantity, payType}});
        if (result?.success && payType === 'balance' && result.isBalancePay === true) {
          stage = 'paid'; return {message:result.message || '余额支付成功'};
        }
        if (result?.success && payType === 'alipay') {
          const id = new URL(result.checkoutUrl).searchParams.get('out_trade_no');
          if (/^ORD_[A-Za-z0-9_]{1,76}$/.test(id || '')) { stage = 'pending'; return {id,message:'订单已创建，请打开收银台付款。'}; }
        }
        stage = 'review'; return {message: result?.error || result?.message || '请核对订单后继续。'};
      } catch { stage = 'review'; return {message:'订单结果未确认，请先核对订单和账户余额。'}; }
    }
  };
}
