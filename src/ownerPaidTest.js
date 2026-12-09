'use strict';
const {getPool}=require('./db');
function suspendOwnerLifetime(user,env=process.env) {
  const email=String(env.MITRIVA_OWNER_EMAIL||'').trim().toLowerCase();
  return env.MITRIVA_OWNER_PAID_TEST==='true' && Boolean(email) &&
    user?.status==='active' && !user.deleted_at && ['member','admin'].includes(user.role) &&
    user.auth_provider==='google' && String(user.email||'').trim().toLowerCase()===email;
}
async function revokeOwnerComplimentaryLifetime(env=process.env,pool) {
  if(env.MITRIVA_OWNER_PAID_TEST!=='true')return {matched:0,revoked:0};
  const email=String(env.MITRIVA_OWNER_EMAIL||'').trim().toLowerCase();
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))throw new Error('Owner paid-test email not configured');
  pool=pool||getPool();
  const [rows]=await pool.execute("SELECT id,email,auth_provider,status,role,deleted_at FROM mtr_users WHERE LOWER(email)=? AND deleted_at IS NULL",[email]);
  if(rows.length!==1||!suspendOwnerLifetime(rows[0],env))throw new Error('Owner paid-test account not uniquely verified');
  const user=rows[0];
  const [result]=await pool.execute("UPDATE mtr_subscriptions SET plan_code='free',status='free',provider=NULL,provider_subscription_id=NULL,starts_at=NULL,ends_at=NULL,auto_renew=0 WHERE user_id=? AND plan_code='lifetime' AND provider='complimentary' AND provider_subscription_id IS NULL AND auto_renew=0",[user.id]);
  const [check]=await pool.execute('SELECT plan_code,status,provider,auto_renew FROM mtr_subscriptions WHERE user_id=?',[user.id]);
  const state=check[0]||{};
  // Never remove an existing paid subscription or a reviewer grant.
  if(state.plan_code==='lifetime'&&state.provider==='complimentary')throw new Error('Owner complimentary lifetime still present');
  console.log('[Mitriva owner paid test] matched=1 revoked='+result.affectedRows+' plan='+String(state.plan_code||'none')+' status='+String(state.status||'none'));
  return {matched:1,revoked:result.affectedRows,plan:state.plan_code||null};
}
module.exports={suspendOwnerLifetime,revokeOwnerComplimentaryLifetime};
