'use strict';
const { isIPv4 } = require('node:net');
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
    if (response.ok) return { status: 'reachable', httpStatus: response.status };
    let reason = 'unknown';
    try {
      const body = await response.json();
      const description = String(body?.error?.description || '').toLowerCase();
      if (/ip.{0,40}(whitelist|allowlist|not allowed|not authorized|not authorised|restrict)|whitelist|allowlist/.test(description)) reason = 'ip_restriction';
      else if (/authentication|invalid.{0,20}(key|secret)|credential/.test(description)) reason = 'authentication';
      else if (/permission|not enabled|not activated|not supported/.test(description)) reason = 'permission_or_product';
    } catch (_) { /* never log provider payload */ }
    let observedOutboundIPv4 = null;
    try {
      const ipResponse = await fetcher('https://api.ipify.org', { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(5000) });
      if (ipResponse.ok) {
        const value = (await ipResponse.text()).trim();
        if (isIPv4(value)) observedOutboundIPv4 = value;
      }
    } catch (_) { /* no credential is sent to the IP service */ }
    return { status: 'rejected', httpStatus: response.status, reason, observedOutboundIPv4 };
  } catch (_) {
    return { status: 'network_error' };
  }
}
module.exports = { probeRazorpay };
