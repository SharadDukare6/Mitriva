'use strict';
const crypto = require('crypto');
const {getPool} = require('./db');
const {suspendOwnerLifetime}=require('./ownerPaidTest');

function adminPhones() {
  const raw=String(process.env.MITRIVA_ADMIN_LIFETIME_PHONES||'').trim();
  if(!raw) return [];
  const phones=raw.split(',').map(p=>p.replace(/\D/g,'')).filter(Boolean);
  if(phones.length!==3||new Set(phones).size!==3||phones.some(p=>!/^91[6-9]\d{9}$/.test(p)))
    throw new Error('Exactly three distinct valid Indian admin phone numbers are required');
  return phones;
}
async function grantVerifiedAdminLifetime(userId, phoneNumber) {
  const phone=String(phoneNumber||'').replace(/\D/g,'');
  if(!adminPhones().includes(phone)) return false;
  const pool=getPool();
  const [rows]=await pool.execute("SELECT id,phone_e164,is_phone_verified,status,deleted_at,role,email,auth_provider FROM mtr_users WHERE id=? AND phone_e164=? LIMIT 1",[userId,phone]);
  const u=rows[0];
  if(suspendOwnerLifetime(u)) return false;
  if(!u || u.status!=='active'||u.deleted_at||Number(u.is_phone_verified)!==1 || !['member','admin'].includes(u.role))
    throw new Error('Admin entitlement requires an active, verified phone account');
  const [paid]=await pool.execute("SELECT id FROM mtr_billing_subscriptions WHERE user_id=? AND status IN ('active','pending') AND auto_renew=1 LIMIT 1",[userId]);
  if(paid.length) throw new Error('Existing auto-renewing subscription must be reviewed before free lifetime grant');
  await pool.execute("INSERT INTO mtr_subscriptions(user_id,plan_code,status,provider,provider_subscription_id,starts_at,ends_at,auto_renew) VALUES(?,'lifetime','active','complimentary',NULL,UTC_TIMESTAMP(6),NULL,0) ON DUPLICATE KEY UPDATE plan_code='lifetime',status='active',provider='complimentary',provider_subscription_id=NULL,ends_at=NULL,auto_renew=0",[userId]);
  await pool.execute("UPDATE mtr_users SET role='admin' WHERE id=? AND phone_e164=? AND is_phone_verified=1 AND status='active' AND deleted_at IS NULL AND role IN ('member','admin')",[userId,phone]);
  const [check]=await pool.execute("SELECT u.role,s.plan_code,s.status,s.ends_at,s.auto_renew FROM mtr_users u JOIN mtr_subscriptions s ON s.user_id=u.id WHERE u.id=?",[userId]);
  if(check.length!==1 || check[0].role!=='admin'||check[0].plan_code!=='lifetime'||check[0].status!=='active'||check[0].ends_at!==null||Number(check[0].auto_renew)!==0)
    throw new Error('Admin and lifetime subscription verification failed');
  return true;
}
async function provisionAdminLifetimeAccounts() {
  const phones=adminPhones();
  if(!phones.length) return;
  const pool=getPool();
  let created=0,granted=0,pending=0;
  for(const phone of phones) {
    const [users]=await pool.execute("SELECT id,role,status,deleted_at,is_phone_verified FROM mtr_users WHERE phone_e164=?",[phone]);
    if(users.length>1 || users[0]?.deleted_at || (users[0] && !['member','admin'].includes(users[0].role)))
      throw new Error('Conflicting user record for configured admin account');
    let user=users[0];
    if(!user){
      const id=crypto.randomUUID();
      await pool.execute("INSERT INTO mtr_users(id,phone_e164,is_phone_verified,auth_provider,status,role) VALUES(?,?,0,'phone','active','member')",[id,phone]);
      user={id,role:'member',status:'active',is_phone_verified:0};
      created++;
    }
    if(user.status!=='active'){pending++;continue;}
    if(Number(user.is_phone_verified)===1){
      try{if(await grantVerifiedAdminLifetime(user.id,phone))granted++;}
      catch(e){ console.warn('[Mitriva admin lifetime] grant pending for verified account:',e.message);pending++; }
    } else pending++;
  }
  console.log('[Mitriva admin lifetime] configured=3 newlyCreated='+created+' lifetimeGranted='+granted+' pendingPhoneVerificationOrBillingReview='+pending);
}
module.exports={adminPhones,grantVerifiedAdminLifetime,provisionAdminLifetimeAccounts};
