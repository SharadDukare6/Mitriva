'use strict';
const {getPool}=require('./db');
function ownerIdentity(user,env=process.env) {
  if(!user || user.status!=='active' || user.deleted_at || !['member','admin'].includes(user.role))return false;
  const email=String(env.MITRIVA_OWNER_EMAIL||'').trim().toLowerCase();
  const phone=String(env.MITRIVA_OWNER_PHONE||'').replace(/\D/g,'');
  return Boolean((/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) &&
    user.auth_provider==='google' && String(user.email||'').trim().toLowerCase()===email) ||
    (/^91[6-9]\d{9}$/.test(phone) && user.phone_e164===phone && Number(user.is_phone_verified)===1));
}
function suspendOwnerLifetime(user,env=process.env) {
  return env.MITRIVA_OWNER_PAID_TEST==='true' && ownerIdentity(user,env);
}
async function revokeOwnerComplimentaryLifetime(env=process.env,pool) {
  if(env.MITRIVA_OWNER_PAID_TEST!=='true')return {matched:0,revoked:0};
  const email=String(env.MITRIVA_OWNER_EMAIL||'').trim().toLowerCase();
  const phone=String(env.MITRIVA_OWNER_PHONE||'').replace(/\D/g,'');
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||!/^91[6-9]\d{9}$/.test(phone))throw new Error('Owner paid-test identifiers not configured');
  pool=pool||getPool();
  const [rows]=await pool.execute("SELECT id,email,phone_e164,is_phone_verified,auth_provider,status,role,deleted_at FROM mtr_users WHERE (LOWER(email)=? OR phone_e164=?) AND deleted_at IS NULL",[email,phone]);
  const verified=rows.filter(u=>ownerIdentity(u,env));
  if(rows.length>2 || !verified.length || new Set(rows.map(u=>u.id)).size!==rows.length)throw new Error('Owner paid-test account not uniquely verified');
  let revoked=0;
  for(const user of verified){
    const [result]=await pool.execute("UPDATE mtr_subscriptions SET plan_code='free',status='free',provider=NULL,provider_subscription_id=NULL,starts_at=NULL,ends_at=NULL,auto_renew=0 WHERE user_id=? AND plan_code='lifetime' AND provider='complimentary' AND provider_subscription_id IS NULL AND auto_renew=0",[user.id]);
    revoked+=result.affectedRows;
    const [check]=await pool.execute('SELECT plan_code,status,provider,auto_renew FROM mtr_subscriptions WHERE user_id=?',[user.id]);
    const state=check[0]||{};
    if(state.plan_code==='lifetime'&&state.provider==='complimentary')throw new Error('Owner complimentary lifetime still present');
    console.log('[Mitriva owner paid test] identity='+((user.auth_provider==='google'&&String(user.email||'').toLowerCase()===email)?'google':'verified_phone')+' revoked='+result.affectedRows+' plan='+String(state.plan_code||'none')+' status='+String(state.status||'none'));
  }
  console.log('[Mitriva owner paid test] matched='+verified.length+' revoked='+revoked);
  return {matched:verified.length,revoked};
}
module.exports={ownerIdentity,suspendOwnerLifetime,revokeOwnerComplimentaryLifetime};
