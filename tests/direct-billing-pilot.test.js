'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {enabled,pilotEnabled,PLANS}=require('../src/billing/razorpay');
const env={MITRIVA_RAZORPAY_BUSINESS_APPROVED:'true',MITRIVA_DIRECT_PILOT_ENABLED:'true',RAZORPAY_KEY_ID:'rzp_live_example',RAZORPAY_KEY_SECRET:'test-secret',MITRIVA_RAZORPAY_WEBHOOK_SECRET:'test-hook',MITRIVA_OWNER_EMAIL:'owner@example.invalid',MITRIVA_OWNER_PHONE:'919999999999'};
for(const p of Object.values(PLANS))env[p.env]='plan_Test123';
const owner={email:'owner@example.invalid',auth_provider:'google',status:'active',role:'member',deleted_at:null};
test('direct live checkout is owner-only and independent of Play approval',()=>{
 assert.equal(pilotEnabled(owner,env),true);assert.equal(enabled(env),false);
 const phone={...owner,email:null,auth_provider:'phone',phone_e164:env.MITRIVA_OWNER_PHONE,is_phone_verified:1};
 assert.equal(pilotEnabled(phone,env),true);assert.equal(pilotEnabled({...phone,is_phone_verified:0},env),false);
 for(const patch of [{email:'other@example.invalid'},{auth_provider:'otp'},{role:'demo'},{status:'inactive'},{deleted_at:'2026-01-01'}])assert.equal(pilotEnabled({...owner,...patch},env),false);
 assert.equal(pilotEnabled(owner,{...env,MITRIVA_DIRECT_PILOT_ENABLED:'false'}),false);
 assert.equal(pilotEnabled(owner,{...env,RAZORPAY_KEY_ID:'rzp_test_example'}),false);
 assert.equal(pilotEnabled(owner,{...env,MITRIVA_OWNER_EMAIL:''}),false);
});
