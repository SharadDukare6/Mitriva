'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {customerPaymentIdentity}=require('../src/billing/customerPaymentIdentity');
const user={status:'active',role:'member',is_phone_verified:1,phone_e164:'919876543210'};
test('verified active customer can be eligible for independent website checkout',()=>{
 assert.equal(customerPaymentIdentity(user),true);
 assert.equal(customerPaymentIdentity({...user,role:'admin'}),true);
});
test('unverified, deleted, inactive, malformed and demo accounts rejected',()=>{
 for(const bad of [{is_phone_verified:0},{deleted_at:'now'},{status:'inactive'},{role:'demo'},{phone_e164:''},{phone_e164:'123'}]) assert.equal(customerPaymentIdentity({...user,...bad}),false);
});
