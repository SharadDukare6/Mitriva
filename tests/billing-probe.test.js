'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { probeRazorpay } = require('../src/billing/probe');
test('probe skips missing live credentials', async () => {
  assert.deepEqual(await probeRazorpay({}, () => { throw Error('unexpected call'); }), {status:'not_configured'});
});
test('probe is read only and reports status, not provider content', async () => {
  const env = {RAZORPAY_KEY_ID:'rzp_live_example',RAZORPAY_KEY_SECRET:'fake-only'};
  for (const code of [200,403]) {
    const result = await probeRazorpay(env, async (url, options) => {
      if (url === 'https://api.ipify.org') {
        assert.equal(options.headers, undefined);
        return {ok:true,text:async()=> '203.0.113.10'};
      }
      assert.equal(url,'https://api.razorpay.com/v1/plans?count=1');
      assert.equal(options.method,'GET');
      assert.equal(options.redirect,'error');
      return {ok:code===200,status:code,json:async()=>({error:{description:'IP not whitelisted; sensitive details omitted'}})};
    });
    assert.deepEqual(result,code===200 ? {status:'reachable',httpStatus:200} : {status:'rejected',httpStatus:403,reason:'ip_restriction',observedOutboundIPv4:'203.0.113.10'});
  }
  assert.deepEqual(await probeRazorpay(env, async () => {throw Error('sensitive error');}),{status:'network_error'});
});
