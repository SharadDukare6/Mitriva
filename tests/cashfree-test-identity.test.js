'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {paymentTestIdentity}=require('../src/billing/paymentTestIdentity');
const env={MITRIVA_CASHFREE_QA_EMAILS:' tester@example.invalid , second@example.invalid',MITRIVA_CASHFREE_QA_PHONES:'9876543210'};
const u={status:'active',role:'member',auth_provider:'google',email:'TESTER@example.invalid'};
test('explicit Google test identity accepted; unspecified account rejected',()=>{
 assert.equal(paymentTestIdentity(u,env),true);
 assert.equal(paymentTestIdentity({...u,email:'other@example.invalid'},env),false);
 assert.equal(paymentTestIdentity(u,{}),false);
});
test('only verified explicitly listed phone accepted',()=>{
 const phone={...u,email:'',auth_provider:'phone',phone_e164:'919876543210'};
 assert.equal(paymentTestIdentity({...phone,is_phone_verified:1},env),true);
 assert.equal(paymentTestIdentity({...phone,is_phone_verified:0},env),false);
 assert.equal(paymentTestIdentity({...phone,is_phone_verified:1,phone_e164:'919876543211'},env),false);
});
test('deleted, inactive and demo test accounts remain blocked',()=>{
 for(const bad of [{deleted_at:'now'},{status:'inactive'},{role:'demo'},{auth_provider:'phone'}]) assert.equal(paymentTestIdentity({...u,...bad},env),false);
});
