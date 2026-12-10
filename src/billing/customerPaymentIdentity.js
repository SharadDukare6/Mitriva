'use strict';
// Public independent website purchases only. Not a Google Play billing authorization.
function customerPaymentIdentity(user) {
  return Boolean(user && user.status==='active' && !user.deleted_at &&
    ['member','admin'].includes(user.role) && Number(user.is_phone_verified)===1 &&
    /^91[6-9]\d{9}$/.test(String(user.phone_e164||'')));
}
module.exports={customerPaymentIdentity};
