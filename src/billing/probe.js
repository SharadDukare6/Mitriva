'use strict';
async function probeRazorpay(env = process.env, fetcher = globalThis.fetch) {
  if (!/^rzp_live_/.test(env.RAZORPAY_KEY_ID || '') || !env.RAZORPAY_KEY_SECRET) {
    return { status: 'not_configured' };
  }
  try {
    const auth = Buffer.from(env.RAZORPAY_KEY_ID + ':' + env.RAZORPAY_KEY_SECRET).toString('base64');
    const response = await fetcher('https://api.razorpay.com/v1/plans?count=1', {
      method: 'GET', headers: { Authorization: 'Basic ' + auth },
      redirect: 'error', signal: AbortSignal.timeout(10000)
    });
    return { status: response.ok ? 'reachable' : 'rejected', httpStatus: response.status };
  } catch (_) {
    return { status: 'network_error' };
  }
}
module.exports = { probeRazorpay };
