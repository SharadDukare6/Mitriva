'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {suspendOwnerLifetime,revokeOwnerComplimentaryLifetime}=require('../src/ownerPaidTest');
const env={MITRIVA_OWNER_PAID_TEST:'true',MITRIVA_OWNER_EMAIL:'owner@example.invalid'};
const owner={id:'owner-id',email:'owner@example.invalid',auth_provider:'google',status:'active',role:'admin',deleted_at:null};
test('only verified owner Google account is excluded from lifetime grants',()=>{
 assert.equal(suspendOwnerLifetime(owner,env),true);
 for(const patch of [{email:'other@example.invalid'},{auth_provider:'phone'},{status:'inactive'},{role:'demo'},{deleted_at:'2026-01-01'}])assert.equal(suspendOwnerLifetime({...owner,...patch},env),false);
 assert.equal(suspendOwnerLifetime(owner,{}),false);
});
test('revocation targets only owner complimentary lifetime and preserves paid grants',async()=>{
 let changed=0;
 const pool={execute:async(sql,args)=>{
  if(sql.startsWith('SELECT id,'))return [[owner]];
  if(sql.startsWith('UPDATE')){assert.deepEqual(args,['owner-id']);assert.match(sql,/plan_code='lifetime' AND provider='complimentary'/);assert.match(sql,/provider_subscription_id IS NULL AND auto_renew=0/);changed++;return [{affectedRows:0}];}
  return [[{plan_code:'monthly',status:'active',provider:'razorpay',auto_renew:1}]];
 }};
 assert.deepEqual(await revokeOwnerComplimentaryLifetime(env,pool),{matched:1,revoked:0,plan:'monthly'});
 assert.equal(changed,1);
});
test('ambiguous account does not mutate subscription',async()=>{
 let count=0;
 await assert.rejects(revokeOwnerComplimentaryLifetime(env,{execute:async()=>{count++;return [[owner,owner]];}}),/not uniquely verified/);
 assert.equal(count,1);
});
