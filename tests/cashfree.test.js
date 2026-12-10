'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const {validPayment,validWebhook,PLANS}=require('../src/billing/cashfree');
const row={order_id:'MIT_123',amount_inr:199};
const order={order_id:'MIT_123',order_status:'PAID',order_currency:'INR',order_amount:199};
const pay={payment_status:'SUCCESS',payment_currency:'INR',payment_amount:199,cf_payment_id:'1234'};
test('cashfree catalog is fixed server-side',()=>assert.deepEqual(Object.values(PLANS).map(x=>x.amount),[199,499,899,1499]));
test('only exact paid amount and order is accepted',()=>{
  assert.ok(validPayment(row,order,[pay]));
  assert.ok(!validPayment(row,{...order,order_id:'wrong'},[pay]));
  assert.ok(!validPayment(row,{...order,order_status:'ACTIVE'},[pay]));
  assert.ok(!validPayment(row,order,[{...pay,payment_amount:1}]));
  assert.ok(!validPayment(row,order,[{...pay,payment_status:'PENDING'}]));
  assert.ok(!validPayment(row,{...order,order_currency:'USD'},[pay]));
});
test('webhook signature uses original bytes and timestamp',()=>{
  const body=Buffer.from('{"type":"PAYMENT_SUCCESS_WEBHOOK"}'),timestamp='12345',secret='test-only';
  const sig=crypto.createHmac('sha256',secret).update(timestamp).update(body).digest('base64');
  assert.equal(validWebhook(body,timestamp,sig,secret),true);
  assert.equal(validWebhook(body,timestamp+'1',sig,secret),false);
  assert.equal(validWebhook(Buffer.from('{}'),timestamp,sig,secret),false);
  assert.equal(validWebhook(body,timestamp,sig,'wrong'),false);
});
