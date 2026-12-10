'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {ownerIdentity,suspendOwnerLifetime,revokeOwnerComplimentaryLifetime}=require('../src/ownerPaidTest');
const env={MITRIVA_OWNER_PAID_TEST:'true',MITRIVA_OWNER_EMAIL:'owner@example.invalid',MITRIVA_OWNER_PHONE:'919999999999'};
const owner={id:'owner-id',email:'owner@example.invalid',auth_provider:'google',status:'active',role:'admin',deleted_at:null};
const phone={id:'phone-id',phone_e164:env.MITRIVA_OWNER_PHONE,is_phone_verified:1,auth_provider:'phone',status:'active',role:'admin',deleted_at:null};
test('only verified configured owner identities are excluded from lifetime grants',()=>{
 assert.equal(suspendOwnerLifetime(owner,env),true);
 assert.equal(suspendOwnerLifetime(phone,env),true);
 assert.equal(ownerIdentity({...phone,is_phone_verified:0},env),false);
 assert.equal(ownerIdentity({...phone,phone_e164:'918888888888'},env),false);
 for(const patch of [{email:'other@example.invalid'},{auth_provider:'phone'},{status:'inactive'},{role:'demo'},{deleted_at:'2026-01-01'}])assert.equal(suspendOwnerLifetime({...owner,...patch},env),false);
 assert.equal(suspendOwnerLifetime(owner,{}),false);
});
test('revocation targets only verified owner complimentary lifetime and preserves paid grants',async()=>{
 const changed=[];
 const pool={execute:async(sql,args)=>{
  if(sql.startsWith('SELECT id,'))return [[owner,phone]];
  if(sql.startsWith('UPDATE')){assert.match(sql,/plan_code='lifetime' AND provider='complimentary'/);assert.match(sql,/provider_subscription_id IS NULL AND auto_renew=0/);changed.push(args[0]);return [{affectedRows:args[0]==='phone-id'?1:0}];}
  return [[args[0]==='owner-id'?{plan_code:'monthly',status:'active',provider:'cashfree',auto_renew:0}:{plan_code:'free',status:'free'}]];
 }};
 assert.deepEqual(await revokeOwnerComplimentaryLifetime(env,pool),{matched:2,revoked:1});
 assert.deepEqual(changed,['owner-id','phone-id']);
});
test('ambiguous account does not mutate subscription',async()=>{
 let count=0;
 await assert.rejects(revokeOwnerComplimentaryLifetime(env,{execute:async()=>{count++;return [[owner,owner]];}}),/not uniquely verified/);
 assert.equal(count,1);
});
