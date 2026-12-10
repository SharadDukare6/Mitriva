'use strict';
const express = require('express');
const crypto = require('crypto');
const {getPool} = require('../db');
const {requireMitrivaAuth} = require('../mitrivaAuth');
const {ownerIdentity} = require('../ownerPaidTest');
const {paymentTestIdentity} = require('./paymentTestIdentity');
const {customerPaymentIdentity} = require('./customerPaymentIdentity');
const PLANS = Object.freeze({monthly:{amount:199,months:1},quarterly:{amount:499,months:3},halfyearly:{amount:899,months:6},annual:{amount:1499,months:12}});
const fail=(message,status=400,code='BILLING_ERROR')=>Object.assign(new Error(message),{status,code});
function createBilling({sandbox=false}={}) {
const router=express.Router();
const mode=()=>sandbox?'sandbox':'production';
const keyId=()=>sandbox?process.env.MITRIVA_CASHFREE_SANDBOX_APP_ID:process.env.MITRIVA_CASHFREE_APP_ID;
const secretKey=()=>sandbox?process.env.MITRIVA_CASHFREE_SANDBOX_SECRET_KEY:process.env.MITRIVA_CASHFREE_SECRET_KEY;
const credentials=()=>Boolean(keyId() && secretKey());
async function eligible(req) {
  // Explicitly authorized QA accounts only; never grant all customers access.
  const web=!sandbox && String(req.baseUrl||'').endsWith('/website-billing');
  const webPublic=web && process.env.MITRIVA_CASHFREE_WEB_PUBLIC_ENABLED==='true';
  const enabled=web?(webPublic?'true':process.env.MITRIVA_CASHFREE_WEB_OWNER_ENABLED):(sandbox?process.env.MITRIVA_CASHFREE_SANDBOX_ENABLED:process.env.MITRIVA_CASHFREE_DIRECT_PILOT_ENABLED);
  if((!web && !String(req.baseUrl||'').endsWith(sandbox?'/sandbox-billing':'/direct-billing')) || enabled!=='true' || !credentials())return null;
  if(web && req.get('origin')!=='https://mitriva.in')return null;
  if(!sandbox && process.env.MITRIVA_CASHFREE_ENV!=='production')return null;
  if(mode()==='production' && process.env.MITRIVA_CASHFREE_BUSINESS_APPROVED!=='true')return null;
  const [rows]=await getPool().execute('SELECT u.* FROM mtr_users u JOIN mtr_auth_sessions s ON s.user_id=u.id WHERE u.id=? AND s.id=? AND s.revoked_at IS NULL AND s.expires_at>UTC_TIMESTAMP(6) LIMIT 1',[req.mitrivaUser.sub,req.mitrivaUser.sid]);
  const user=rows[0];
  return (ownerIdentity(user) || (!web && !sandbox && paymentTestIdentity(user)) || (webPublic && customerPaymentIdentity(user)))?user:null;
}
async function callApi(method,path,data,idempotency){
  const base=mode()==='production'?'https://api.cashfree.com/pg':'https://sandbox.cashfree.com/pg';
  const headers={'x-api-version':'2025-01-01','x-client-id':keyId(),'x-client-secret':secretKey(),'content-type':'application/json'};
  if(idempotency)headers['x-idempotency-key']=idempotency;
  const response=await fetch(base+path,{method,headers,body:data?JSON.stringify(data):undefined,signal:AbortSignal.timeout(18000)});
  const json=await response.json().catch(()=>null);
  if(!response.ok || !json)throw fail('Cashfree request could not be confirmed',502,'CASHFREE_API_ERROR');
  return json;
}
async function migrate(){
  await getPool().execute(`CREATE TABLE IF NOT EXISTS mtr_cashfree_orders (
    order_id VARCHAR(64) PRIMARY KEY, user_id CHAR(36) NOT NULL, plan_code VARCHAR(40) NOT NULL,
    amount_inr INT NOT NULL, environment VARCHAR(16) NOT NULL, status VARCHAR(24) NOT NULL DEFAULT 'creating',
    payment_session_id TEXT NULL, payment_id VARCHAR(100) NULL, activated_at DATETIME(6) NULL,
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    KEY idx_cf_user (user_id,status), UNIQUE KEY uq_cf_payment (environment,payment_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
}
function validPayment(row,order,payments){
  return order.order_id===row.order_id && order.order_status==='PAID' &&
    order.order_currency==='INR' && Math.round(Number(order.order_amount)*100)===row.amount_inr*100 &&
    Array.isArray(payments) && payments.find(p=>p.payment_status==='SUCCESS' && p.payment_currency==='INR' &&
      Math.round(Number(p.payment_amount)*100)===row.amount_inr*100 && p.cf_payment_id);
}
async function reconcile(orderId, userId){
  const pool=getPool();
  const [rows]=await pool.execute('SELECT * FROM mtr_cashfree_orders WHERE order_id=?',[orderId]);
  const row=rows[0];
  if(!row || (userId && row.user_id!==userId))throw fail('Order not found',404);
  if(row.environment!==mode())throw fail('Payment environment does not match',409);
  if(row.status==='activated')return {premiumActivated:true,status:'active'};
  if(row.status==='sandbox_verified')return {premiumActivated:false,sandboxVerified:true,status:'sandbox_verified'};
  const remote=await callApi('GET','/orders/'+encodeURIComponent(orderId));
  if(remote.order_status!=='PAID'){
    if(['EXPIRED','TERMINATED'].includes(remote.order_status))await pool.execute("UPDATE mtr_cashfree_orders SET status='expired' WHERE order_id=? AND status IN ('creating','pending')",[orderId]);
    return {premiumActivated:false,status:remote.order_status};
  }
  const payments=await callApi('GET','/orders/'+encodeURIComponent(orderId)+'/payments');
  const paid=validPayment(row,remote,payments);
  if(!paid)throw fail('Cashfree payment details do not match',409);
  const conn=await pool.getConnection();
  try{
    await conn.beginTransaction();
    await conn.execute('SELECT id FROM mtr_users WHERE id=? FOR UPDATE',[row.user_id]);
    const [locked]=await conn.execute('SELECT * FROM mtr_cashfree_orders WHERE order_id=? FOR UPDATE',[orderId]);
    const current=locked[0];
    if(current.status==='activated'||current.status==='sandbox_verified'){
      await conn.commit();return {premiumActivated:current.status==='activated',sandboxVerified:current.status==='sandbox_verified'};
    }
    if(sandbox || row.environment==='sandbox'){
      await conn.execute("UPDATE mtr_cashfree_orders SET status='sandbox_verified',payment_id=? WHERE order_id=?",[String(paid.cf_payment_id),orderId]);
      await conn.commit();return {premiumActivated:false,sandboxVerified:true};
    }
    const [active]=await conn.execute("SELECT * FROM mtr_subscriptions WHERE user_id=? AND status='active' AND plan_code<>'free' AND (ends_at IS NULL OR ends_at>UTC_TIMESTAMP(6)) FOR UPDATE",[row.user_id]);
    if(active.length)throw fail('Existing membership requires payment reconciliation',409);
    const plan=PLANS[row.plan_code];
    if(!plan || plan.amount!==row.amount_inr)throw fail('Invalid stored plan',409);
    await conn.execute(`INSERT INTO mtr_subscriptions(user_id,plan_code,status,provider,provider_subscription_id,starts_at,ends_at,auto_renew)
      VALUES(?,?,'active','cashfree',?,UTC_TIMESTAMP(6),DATE_ADD(UTC_TIMESTAMP(6),INTERVAL ? MONTH),0)
      ON DUPLICATE KEY UPDATE plan_code=VALUES(plan_code),status='active',provider='cashfree',provider_subscription_id=VALUES(provider_subscription_id),starts_at=VALUES(starts_at),ends_at=VALUES(ends_at),auto_renew=0`,[row.user_id,row.plan_code,orderId,plan.months]);
    await conn.execute("UPDATE mtr_cashfree_orders SET status='activated',payment_id=?,activated_at=UTC_TIMESTAMP(6) WHERE order_id=?",[String(paid.cf_payment_id),orderId]);
    await conn.commit();return {premiumActivated:true,status:'active'};
  }catch(e){await conn.rollback();throw e;}finally{conn.release();}
}
router.get('/plans',requireMitrivaAuth,async(req,res,next)=>{
  try{res.json({gateway:'cashfree',environment:mode(),enabled:Boolean(await eligible(req)),plans:Object.entries(PLANS).map(([code,p])=>({code,priceInr:p.amount,currency:'INR',interval:p.months,period:'monthly'}))});}catch(e){next(e);}
});
router.post('/orders',requireMitrivaAuth,async(req,res,next)=>{
  try{
    const user=await eligible(req);if(!user)throw fail('Cashfree checkout is not enabled',503);
    const code=String(req.body.planCode||'');const plan=Object.hasOwn(PLANS,code)?PLANS[code]:null;if(!plan)throw fail('Unknown plan');
    const phone=String(user.phone_e164||(ownerIdentity(user)?process.env.MITRIVA_OWNER_PHONE:'')||'').replace(/\D/g,'').replace(/^91(?=\d{10}$)/,'');
    if(!/^[6-9]\d{9}$/.test(phone))throw fail('A valid mobile number is required for checkout');
    const pool=getPool(),conn=await pool.getConnection();
    let id,previous;
    try{
      await conn.beginTransaction();
      await conn.execute('SELECT id FROM mtr_users WHERE id=? FOR UPDATE',[user.id]);
      const [active]=await conn.execute("SELECT user_id FROM mtr_subscriptions WHERE user_id=? AND status='active' AND plan_code<>'free' AND (ends_at IS NULL OR ends_at>UTC_TIMESTAMP(6))",[user.id]);
      if(!sandbox && active.length)throw fail('Manage your existing membership first',409);
      const [pending]=await conn.execute("SELECT * FROM mtr_cashfree_orders WHERE user_id=? AND status IN ('creating','pending') AND environment=? ORDER BY created_at DESC LIMIT 1",[user.id,mode()]);
      previous=pending[0];
      if(!previous){
        id='MIT_'+crypto.randomUUID().replace(/-/g,'');
        await conn.execute("INSERT INTO mtr_cashfree_orders(order_id,user_id,plan_code,amount_inr,environment) VALUES(?,?,?,?,?)",[id,user.id,code,plan.amount,mode()]);
      }
      await conn.commit();
    }catch(e){await conn.rollback();throw e;}finally{conn.release();}
    if(previous){
      const result=await reconcile(previous.order_id,user.id);
      if(result.premiumActivated||result.sandboxVerified||['EXPIRED','TERMINATED'].includes(result.status))throw fail('Previous payment was reconciled. Refresh and try again.',409);
      if(previous.plan_code!==code || !previous.payment_session_id)throw fail('Previous checkout needs reconciliation before starting another.',409);
      return res.json({gateway:'cashfree',orderId:previous.order_id,paymentSessionId:previous.payment_session_id,planCode:code,environment:mode()});
    }
    const details={customer_id:user.id,customer_phone:phone};
    if(user.email)details.customer_email=user.email;
    const order=await callApi('POST','/orders',{order_id:id,order_amount:plan.amount,order_currency:'INR',customer_details:details,order_expiry_time:new Date(Date.now()+30*60*1000).toISOString(),order_meta:{payment_methods:'upi,cc,dc',...(String(req.baseUrl||'').endsWith('/website-billing')?{return_url:'https://mitriva.in/web-application/premium-checkout.html?order_id='+encodeURIComponent(id)}:{})}},id.slice(4).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5'));
    if(order.order_id!==id || !order.payment_session_id)throw fail('Invalid Cashfree session',502);
    await pool.execute("UPDATE mtr_cashfree_orders SET payment_session_id=?,status='pending' WHERE order_id=?",[order.payment_session_id,id]);
    res.status(201).json({gateway:'cashfree',orderId:id,paymentSessionId:order.payment_session_id,planCode:code,environment:mode()});
  }catch(e){next(e);}
});
router.post('/orders/verify',requireMitrivaAuth,async(req,res,next)=>{
  try{if(!await eligible(req))throw fail('Cashfree checkout is not enabled',503);res.json(await reconcile(String(req.body.orderId||''),req.mitrivaUser.sub));}catch(e){next(e);}
});
router.get('/subscriptions/current',requireMitrivaAuth,async(req,res,next)=>{
  try{
    const [subs]=await getPool().execute('SELECT plan_code,status,ends_at,auto_renew,provider FROM mtr_subscriptions WHERE user_id=?',[req.mitrivaUser.sub]);
    const [orders]=await getPool().execute("SELECT order_id FROM mtr_cashfree_orders WHERE user_id=? AND environment=? AND status IN ('pending','creating') ORDER BY created_at DESC LIMIT 1",[req.mitrivaUser.sub,mode()]);
    res.json({subscription:subs[0]||null,pendingOrderId:orders[0]?.order_id||null});
  }catch(e){next(e);}
});
function validWebhook(raw,timestamp,signature,secret){
  if(!Buffer.isBuffer(raw)||!timestamp||!signature||!secret)return false;
  const expected=crypto.createHmac('sha256',secret).update(String(timestamp)).update(raw).digest();
  const actual=Buffer.from(String(signature),'base64');
  return actual.length===expected.length&&crypto.timingSafeEqual(actual,expected);
}
async function webhook(req,res,next){
  try{
    if(!validWebhook(req.body,req.get('x-webhook-timestamp'),req.get('x-webhook-signature'),secretKey()))return res.status(401).json({error:'INVALID_SIGNATURE'});
    const event=JSON.parse(req.body.toString('utf8'));
    if(event.type!=='PAYMENT_SUCCESS_WEBHOOK')return res.json({ignored:true});
    const id=String(event.data?.order?.order_id||'');
    if(!/^MIT_[a-f0-9]{32}$/.test(id))return res.json({ignored:true});
    const result=await reconcile(id);
    if(!result.premiumActivated&&!result.sandboxVerified)throw fail('Retry payment verification',503);
    res.json({accepted:true});
  }catch(e){next(e);}
}
return {router,webhook,migrate,validPayment,validWebhook,PLANS};
}
const live=createBilling();
const sandboxBilling=createBilling({sandbox:true});
module.exports={...live,sandboxBilling};
