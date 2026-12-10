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

test('sandbox and live webhooks require distinct signatures',async()=>{
  const live=require('../src/billing/cashfree');
  const env=process.env;
  const names=['MITRIVA_CASHFREE_SECRET_KEY','MITRIVA_CASHFREE_SANDBOX_SECRET_KEY'];
  const previous=names.map(n=>env[n]);
  env[names[0]]='mock-live-key';
  env[names[1]]='mock-sandbox-key';
  const body=Buffer.from('{"type":"TEST_CONNECTIVITY"}');
  const ts='12345';
  const request=key=>({body,get:n=>n==='x-webhook-timestamp'?ts:crypto.createHmac('sha256',key).update(ts).update(body).digest('base64')});
  async function response(handler,key){
    const res={statusCode:200,status(c){this.statusCode=c;return this;},json(d){this.data=d;return this;}};
    await handler(request(key),res,e=>{throw e;});
    return res;
  }
  try{
    assert.equal((await response(live.webhook,'mock-sandbox-key')).statusCode,401);
    assert.equal((await response(live.sandboxBilling.webhook,'mock-live-key')).statusCode,401);
    assert.deepEqual((await response(live.sandboxBilling.webhook,'mock-sandbox-key')).data,{ignored:true});
    assert.deepEqual((await response(live.webhook,'mock-live-key')).data,{ignored:true});
  }finally{names.forEach((n,i)=>{if(previous[i]===undefined)delete env[n];else env[n]=previous[i];});}
});
