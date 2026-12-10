'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const express=require('express');
const db=require('../src/db');
const auth=require('../src/mitrivaAuth');
const crypto=require('crypto');
// Isolated fixture: no network to Cashfree and no real DB or accounts.
const actualFetch=global.fetch;
const user={id:'qa-owner',status:'active',role:'member',auth_provider:'google',email:'qa@example.invalid',phone_e164:'919999999999'};
const customer={id:'qa-customer',status:'active',role:'member',auth_provider:'google',email:'customer@example.invalid',phone_e164:'919876543210',is_phone_verified:1};
const state={orders:new Map(),subscriptions:[],remote:new Map(),payments:new Map(),writes:0,created:0};
const env={MITRIVA_OWNER_EMAIL:user.email,MITRIVA_CASHFREE_SANDBOX_ENABLED:'true',MITRIVA_CASHFREE_SANDBOX_APP_ID:'fake',MITRIVA_CASHFREE_SANDBOX_SECRET_KEY:'fake-sandbox',MITRIVA_CASHFREE_WEB_OWNER_ENABLED:'true',MITRIVA_CASHFREE_ENV:'production',MITRIVA_CASHFREE_DIRECT_PILOT_ENABLED:'true',MITRIVA_CASHFREE_BUSINESS_APPROVED:'true',MITRIVA_CASHFREE_APP_ID:'fake',MITRIVA_CASHFREE_SECRET_KEY:'fake-live'};
Object.assign(process.env,env);
let queue=Promise.resolve();
const pool={async execute(sql,args=[]){
 if(sql.includes('JOIN mtr_auth_sessions'))return [args[0]===user.id?[user]:args[0]===customer.id?[customer]:[]];
 if(sql.startsWith('SELECT id FROM mtr_users'))return [[{id:user.id}]];
 if(sql.startsWith('SELECT * FROM mtr_cashfree_orders WHERE order_id='))return [[state.orders.get(args[0])].filter(Boolean)];
 if(sql.startsWith('SELECT * FROM mtr_cashfree_orders WHERE user_id=')||sql.startsWith('SELECT order_id FROM mtr_cashfree_orders'))return [[...state.orders.values()].filter(o=>o.user_id===args[0]&&o.environment===args[1]&&['pending','creating'].includes(o.status))];
 if(sql.startsWith('SELECT')&&sql.includes('FROM mtr_subscriptions'))return [state.subscriptions.filter(s=>s.user_id===args[0])];
 if(sql.startsWith('INSERT INTO mtr_cashfree_orders')){const [order_id,user_id,plan_code,amount_inr,environment]=args;state.orders.set(order_id,{order_id,user_id,plan_code,amount_inr,environment,status:'creating'});return [{}];}
 if(sql.includes("SET payment_session_id=")){const o=state.orders.get(args[1]);o.payment_session_id=args[0];o.status='pending';return [{}];}
 if(sql.includes("SET status='sandbox_verified'")){const o=state.orders.get(args[1]);o.status='sandbox_verified';o.payment_id=args[0];return [{}];}
 if(sql.includes("SET status='expired'")){state.orders.get(args[0]).status='expired';return [{}];}
 if(sql.startsWith('INSERT INTO mtr_subscriptions')){state.writes++;state.subscriptions.push({user_id:args[0],plan_code:args[1],provider_subscription_id:args[2],months:args[3],status:'active'});return [{}];}
 if(sql.includes("SET status='activated'")){state.orders.get(args[1]).status='activated';return [{}];}
 throw Error('Unexpected fixture SQL: '+sql);
 },async getConnection(){let release;return {...pool,async beginTransaction(){const old=queue;queue=new Promise(r=>release=r);await old;},async commit(){release?.();},async rollback(){release?.();},release(){release?.();}}}};
db.getPool=()=>pool;
// Mock authentication exclusively inside this local test process.
auth.requireMitrivaAuth=(req,res,next)=>{if(!req.get('x-test-user'))return res.status(401).json({error:'AUTH_REQUIRED'});req.mitrivaUser={sub:req.get('x-test-user'),sid:'qa-session'};next();};
global.fetch=async (url,opts)=>{
 const u=new URL(url);
 if(!['api.cashfree.com','sandbox.cashfree.com'].includes(u.hostname))return actualFetch(url,opts);
 if(opts.method==='POST'){const body=JSON.parse(opts.body);state.created++;const o={order_id:body.order_id,order_status:'ACTIVE',order_currency:'INR',order_amount:body.order_amount,payment_session_id:'fixture_session'};state.remote.set(o.order_id,o);return Response.json(o);}
 const id=u.pathname.split('/')[3];
 const row=state.remote.get(id);
 if(!row)return Response.json({error:'missing'},{status:404});
 return Response.json(u.pathname.endsWith('/payments')?(state.payments.get(id)||[]):row);
};
const billing=require('../src/billing/cashfree');
test('HTTP payment routes: sandbox success, cancellation, failure, tampering, replay and production activation fixture',async t=>{
 const app=express();app.use(express.json());app.use('/sandbox-billing',billing.sandboxBilling.router);app.use('/direct-billing',billing.router);app.use('/website-billing',billing.router);
 app.use((err,req,res,next)=>res.status(err.status||500).json({error:err.code||'ERROR',message:err.message}));
 const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
 const base='http://127.0.0.1:'+server.address().port;
 async function req(path,body,who=user.id,origin='https://mitriva.in'){const r=await actualFetch(base+path,{method:body?'POST':'GET',headers:{'Content-Type':'application/json',Origin:origin,...(who?{'x-test-user':who}:{})},body:body?JSON.stringify(body):undefined});return {status:r.status,data:await r.json()};}
 const sb='/sandbox-billing',live='/direct-billing',web='/website-billing';
 const make=async(path,plan='monthly')=>(await req(path+'/orders',{planCode:plan})).data;
 const verify=(path,id,who)=>req(path+'/orders/verify',{orderId:id},who);
 const markPaid=(id,amount=199,status='SUCCESS')=>{state.remote.get(id).order_status='PAID';state.payments.set(id,[{payment_status:status,payment_currency:'INR',payment_amount:amount,cf_payment_id:'pay_'+id}]);};
 try{
 await t.test('owner-only catalog and unauthorized checkout',async()=>{assert.equal((await req(sb+'/plans',null,'')).status,401);assert.equal((await req(sb+'/plans',null,'other')).data.enabled,false);assert.equal((await req(sb+'/orders',{planCode:'monthly'},'other')).status,503);assert.equal((await req(sb+'/plans')).data.environment,'sandbox');});
 await t.test('unknown plan and tampered client amount',async()=>{assert.equal((await req(sb+'/orders',{planCode:'invalid'})).status,400);const r=await req(sb+'/orders',{planCode:'monthly',amount:1});assert.equal(r.status,201);assert.equal(state.remote.get(r.data.orderId).order_amount,199);});
 const id=[...state.orders.keys()][0];
 await t.test('cancelled checkout stays unpaid and retry reuses order',async()=>{const r=await verify(sb,id);assert.equal(r.data.premiumActivated,false);assert.equal(r.data.status,'ACTIVE');assert.equal((await make(sb)).orderId,id);assert.equal(state.created,1);assert.equal(state.writes,0);});
 await t.test('failed attempt cannot activate membership',async()=>{state.payments.set(id,[{payment_status:'FAILED',payment_amount:199,payment_currency:'INR'}]);assert.equal((await verify(sb,id)).data.premiumActivated,false);assert.equal(state.writes,0);});
 await t.test('sandbox successful verification rejects incorrect amount',async()=>{markPaid(id,1);assert.equal((await verify(sb,id)).status,409);assert.equal(state.writes,0);});
 await t.test('sandbox cannot activate live access; repeated verification idempotent',async()=>{markPaid(id);for(let i=0;i<3;i++){const r=await verify(sb,id);assert.equal(r.data.sandboxVerified,true);assert.equal(r.data.premiumActivated,false);}assert.equal(state.writes,0);assert.equal((await verify(live,id)).status,409);});
 await t.test('expired order cannot activate access',async()=>{const next=await make(sb,'annual');state.remote.get(next.orderId).order_status='EXPIRED';assert.equal((await verify(sb,next.orderId)).data.status,'EXPIRED');assert.equal(state.orders.get(next.orderId).status,'expired');assert.equal(state.writes,0);});
 await t.test('mock production success grants one fixed-duration membership even on repeated callbacks',async()=>{assert.equal((await req(web+'/plans',null,user.id,'https://invalid.example')).data.enabled,false);assert.equal((await req(web+'/plans',null,'other')).data.enabled,false);assert.equal((await req(web+'/plans')).data.enabled,true);const o=await make(web,'quarterly');markPaid(o.orderId,499);const results=await Promise.all([verify(web,o.orderId),verify(live,o.orderId)]);assert.ok(results.every(r=>r.data.premiumActivated));assert.equal(state.writes,1);assert.equal(state.subscriptions[0].months,3);assert.equal(state.subscriptions[0].plan_code,'quarterly');assert.equal((await verify(sb,o.orderId)).status,409);});
 await t.test('public website flag grants verified customer checkout only on website, not Android pilot',async()=>{
   assert.equal((await req(web+'/plans',null,customer.id)).data.enabled,false);
   process.env.MITRIVA_CASHFREE_WEB_PUBLIC_ENABLED='true';
   try{
     assert.equal((await req(web+'/plans',null,customer.id)).data.enabled,true);
     assert.equal((await req(web+'/plans',null,customer.id,'https://invalid.example')).data.enabled,false);
     assert.equal((await req(live+'/plans',null,customer.id)).data.enabled,false);
     assert.equal((await req(sb+'/plans',null,customer.id)).data.enabled,false);
     assert.equal((await req(web+'/orders',{planCode:'monthly'},customer.id)).status,201);
     const o=[...state.orders.values()].find(x=>x.user_id===customer.id);
     assert.equal(o.amount_inr,199);
     assert.equal((await verify(web,o.order_id,user.id)).status,404);
     markPaid(o.order_id);
     assert.equal((await verify(web,o.order_id,customer.id)).data.premiumActivated,true);
     assert.equal(state.subscriptions.filter(x=>x.user_id===customer.id).length,1);
   }finally{delete process.env.MITRIVA_CASHFREE_WEB_PUBLIC_ENABLED;}
 });
 }finally{server.closeAllConnections();await new Promise(r=>server.close(r));global.fetch=actualFetch;}
});
