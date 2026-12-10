'use strict';
function paymentTestIdentity(user,env=process.env) {
  if(!user || user.status!=='active' || user.deleted_at || !['member','admin'].includes(user.role)) return false;
  const emails=new Set(String(env.MITRIVA_CASHFREE_QA_EMAILS||'').split(',').map(x=>x.trim().toLowerCase()).filter(x=>/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(x)));
  const phones=new Set(String(env.MITRIVA_CASHFREE_QA_PHONES||'').split(',').map(x=>x.replace(/\D/g,'')).map(x=>/^[6-9]\d{9}$/.test(x)?'91'+x:x).filter(x=>/^91[6-9]\d{9}$/.test(x)));
  return Boolean((user.auth_provider==='google' && emails.has(String(user.email||'').trim().toLowerCase())) ||
    (Number(user.is_phone_verified)===1 && phones.has(String(user.phone_e164||''))));
}
module.exports={paymentTestIdentity};
