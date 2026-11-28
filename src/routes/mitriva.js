'use strict';

const express = require('express');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { OAuth2Client } = require('google-auth-library');
const { v4: uuidv4 } = require('uuid');
const { getPool } = require('../db');
const {grantVerifiedAdminLifetime}=require('../adminLifetime');
const { requireMitrivaAuth, createSession, refreshSession, sha256 } = require('../mitrivaAuth');

const router = express.Router();
const google = new OAuth2Client(process.env.MITRIVA_GOOGLE_CLIENT_ID || process.env.GOOGLE_CLIENT_ID);

function fail(message, status=400, code='BAD_REQUEST') {
  const e = new Error(message); e.status=status; e.code=code; throw e;
}
function asBool(v){ return Boolean(Number(v)); }
function parseJson(v,fallback){ if(v==null) return fallback; if(typeof v==='object') return v; try{return JSON.parse(v)}catch{return fallback} }
function normalizePhone(v){ return String(v||'').replace(/\D/g,''); }
function ageFromDate(d){ if(!d)return 18; const b=new Date(d),n=new Date(); let a=n.getUTCFullYear()-b.getUTCFullYear(); const m=n.getUTCMonth()-b.getUTCMonth(); if(m<0||(m===0&&n.getUTCDate()<b.getUTCDate()))a--; return a; }
function distanceKm(aLat,aLon,bLat,bLon){ const r=6371,dLat=(bLat-aLat)*Math.PI/180,dLon=(bLon-aLon)*Math.PI/180; const q=Math.sin(dLat/2)**2+Math.cos(aLat*Math.PI/180)*Math.cos(bLat*Math.PI/180)*Math.sin(dLon/2)**2; return r*2*Math.atan2(Math.sqrt(q),Math.sqrt(1-q)); }
function nowIso(v){ return v ? new Date(v).toISOString() : null; }

function isQaFixture(u) {
  return u?.role === 'demo' && String(u.email||'').startsWith('mitriva.qa.') &&
         String(u.email||'').endsWith('@example.invalid');
}
function isQaOwner(u) {
  if (process.env.MITRIVA_QA_PROVISION !== 'true' || !u || u.role === 'demo') return false;
  const expectedPhone = normalizePhone(process.env.MITRIVA_OWNER_PHONE);
  const expectedEmail = String(process.env.MITRIVA_OWNER_EMAIL||'').trim().toLowerCase();
  return (expectedPhone && u.phone_e164 === expectedPhone && asBool(u.is_phone_verified)) ||
    (expectedEmail && String(u.email||'').toLowerCase() === expectedEmail && u.auth_provider === 'google');
}
async function ownerCanTestFixture(userId, target) {
  if (!isQaFixture(target)) return false;
  const [rows] = await getPool().execute('SELECT phone_e164,email,is_phone_verified,auth_provider,role FROM mtr_users WHERE id=? AND status=? AND deleted_at IS NULL',[userId,'active']);
  return isQaOwner(rows[0]);
}
function qaAutoReply(text) {
  const input=String(text||'').trim().toLowerCase();
  if (/^(hi|hello|hey|hii|hiii|namaste|नमस्ते)[!.\s]*$/u.test(input)) return 'Hi! 👋 This is an automated Mitriva test chat.';
  if (/(how are you|how r u|how is it going)/.test(input)) return "I'm doing well, thanks! This is an automated test reply.";
  if (/(your name|who are you)/.test(input)) return "I'm an automated Mitriva QA profile, here to help test chat.";
  if (/(bye|goodbye|see you)/.test(input)) return 'Bye! Thanks for testing Mitriva. 👋';
  if (/(thank|thanks)/.test(input)) return "You're welcome! (Automated test reply)";
  return "Thanks for your message! I'm an automated test profile. Try saying hi, how are you, or bye.";
}


async function ensureDefaults(userId){
  const pool=getPool();
  await pool.execute(`INSERT IGNORE INTO mtr_user_preferences(user_id,interested_in,relationship_goal,discovery_relationship_goal) VALUES(?,'Everyone','Any','Any')`,[userId]);
  await pool.execute(`INSERT IGNORE INTO mtr_user_settings(user_id) VALUES(?)`,[userId]);
  await pool.execute(`INSERT IGNORE INTO mtr_subscriptions(user_id,plan_code,status) VALUES(?,'free','free')`,[userId]);
}

async function userDto(userId){
  const pool=getPool();
  const [rows]=await pool.execute(`SELECT u.*,p.display_name,p.verified,p.is_profile_complete FROM mtr_users u LEFT JOIN mtr_user_profiles p ON p.user_id=u.id WHERE u.id=? LIMIT 1`,[userId]);
  const u=rows[0]; if(!u) fail('User not found',404,'USER_NOT_FOUND');
  return { id:Number(u.legacy_user_id), phoneNumber:u.phone_e164?`+${u.phone_e164}`:'', isPhoneVerified:asBool(u.is_phone_verified), status:u.status, displayName:u.display_name||'', role:u.role||'member', profileVerified:asBool(u.verified), profileComplete:asBool(u.is_profile_complete) };
}

async function getByLegacy(id){ const [rows]=await getPool().execute('SELECT * FROM mtr_users WHERE legacy_user_id=? AND deleted_at IS NULL LIMIT 1',[Number(id)]); return rows[0]||null; }
async function getByUuid(id){const [rows]=await getPool().execute('SELECT * FROM mtr_users WHERE id=? AND deleted_at IS NULL LIMIT 1',[id]);return rows[0]||null;}

function mediaPath(rel){ const root=path.resolve(__dirname,'..','..','public','mitriva-media'); const full=path.resolve(root,rel); if(!full.startsWith(root)) fail('Invalid media path',400,'INVALID_MEDIA_PATH'); return full; }
function saveBase64(kind,userId,data,mime='image/jpeg'){
  const raw=String(data||''); const payload=raw.includes(',')?raw.slice(raw.indexOf(',')+1):raw; const buf=Buffer.from(payload,'base64'); if(!buf.length) fail('Image could not be read');
  const ext=mime.includes('png')?'png':mime.includes('webp')?'webp':'jpg'; const rel=`${kind}/${userId}/${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${ext}`; const full=mediaPath(rel); fs.mkdirSync(path.dirname(full),{recursive:true}); fs.writeFileSync(full,buf); return rel;
}
function mediaUrl(req,id){ const base=`${req.protocol}://${req.get('host')}`; return `${base}/api/v1/mitriva/media/photo/${encodeURIComponent(id)}`; }

async function profileJson(req,targetId,viewerId){
  const pool=getPool();
  const [rows]=await pool.execute(`SELECT u.*,p.*,pref.relationship_goal,pref.discovery_relationship_goal,s.show_online_status,s.show_distance FROM mtr_users u JOIN mtr_user_profiles p ON p.user_id=u.id LEFT JOIN mtr_user_preferences pref ON pref.user_id=u.id LEFT JOIN mtr_user_settings s ON s.user_id=u.id WHERE u.id=? LIMIT 1`,[targetId]);
  const r=rows[0]; if(!r)return null;
  let likedYou=false,superLikedYou=false;
  if(viewerId){ const [ir]=await pool.execute('SELECT action FROM mtr_user_interactions WHERE actor_user_id=? AND target_user_id=? LIMIT 1',[targetId,viewerId]); likedYou=ir[0]?.action==='like'; superLikedYou=ir[0]?.action==='super_like'; }
  const [photos]=await pool.execute(`SELECT * FROM mtr_user_photos WHERE user_id=? AND status='active' AND moderation_status IN ('approved','pending') ORDER BY is_primary DESC,position,created_at LIMIT 1`,[targetId]);
  const demoAvatar = r.role === 'demo' ? `https://api.dicebear.com/9.x/personas/png?size=512&seed=${encodeURIComponent(r.id)}` : null;
  return { id:Number(r.legacy_user_id),displayName:isQaFixture(r)?String(r.display_name||'').replace(/\s*\(Demo\)\s*$/i,''):r.display_name||'Mitriva member',isDemo:isQaFixture(r),automatedTestProfile:isQaFixture(r),allowsInteractions:true,age:ageFromDate(r.birth_date),birthDate:r.birth_date,gender:r.gender,city:r.city||'',cityId:r.city_id?Number(r.city_id):null,profession:r.profession||'',bio:r.bio||'',interests:parseJson(r.interests_json,[]),verified:asBool(r.verified),profileComplete:asBool(r.is_profile_complete),relationshipGoal:r.relationship_goal||'',likedYou,superLikedYou,online:asBool(r.show_online_status)&&!!r.last_active_at&&(Date.now()-new Date(r.last_active_at).getTime()<300000),lastActiveAt:nowIso(r.last_active_at),photoBase64:photos[0]?mediaUrl(req,photos[0].id):demoAvatar,photos:photos[0]?[{id:photos[0].id,dataBase64:mediaUrl(req,photos[0].id),photoUrl:mediaUrl(req,photos[0].id),mimeType:photos[0].mime_type||'image/jpeg',isPrimary:true}]:[] };
}

async function notify(userId,type,title,body,data={}){ const id=uuidv4(); await getPool().execute('INSERT INTO mtr_notification_events(id,user_id,type,title,body,data_json) VALUES(?,?,?,?,?,?)',[id,userId,type,title,body,JSON.stringify(data)]); return {id,type,title,body,status:'queued',data}; }

async function entitlementFor(userId){
  await ensureDefaults(userId);
  const [[subscription],[usage]] = await Promise.all([
    getPool().execute('SELECT plan_code,status,(ends_at IS NULL OR ends_at > UTC_TIMESTAMP(6)) AS within_paid_period FROM mtr_subscriptions WHERE user_id=?',[userId]),
    getPool().execute('SELECT likes_used,super_likes_used,rewinds_used FROM mtr_daily_entitlement_usage WHERE user_id=? AND usage_date=UTC_DATE()',[userId]),
  ]);
  const premium=subscription[0]?.status==='active'&&subscription[0]?.plan_code!=='free'&&asBool(subscription[0]?.within_paid_period);
  const u=usage[0]||{}; const likesLimit=premium?-1:15, superLikesLimit=premium?5:1, rewindsLimit=premium?5:0;
  return {isPremium:premium,planCode:premium?subscription[0].plan_code:'free',likesLimit,likesUsed:Number(u.likes_used||0),likesRemaining:likesLimit<0?-1:Math.max(0,likesLimit-Number(u.likes_used||0)),superLikesLimit,superLikesUsed:Number(u.super_likes_used||0),superLikesRemaining:Math.max(0,superLikesLimit-Number(u.super_likes_used||0)),rewindsLimit,rewindsUsed:Number(u.rewinds_used||0),rewindsRemaining:Math.max(0,rewindsLimit-Number(u.rewinds_used||0)),advancedFilters:premium,seeLikes:premium,incognito:premium,priorityDiscovery:premium};
}

router.get('/health', async (_req,res,next)=>{ try{ const [rows]=await getPool().query('SELECT 1 ok'); res.json({success:true,service:'Mitriva',database:rows[0]?.ok===1?'mysql':'unknown',timestamp:new Date().toISOString()}); }catch(e){next(e)} });

router.post('/auth/otp/request', async (req,res,next)=>{ try{
  const phone=normalizePhone(req.body.phoneNumber); if(phone.length<7||phone.length>15) fail('Invalid mobile number');
  const shouldCreate=req.body.shouldCreateUser!==false;
  // A dedicated account lets Google Play reviewers access the app without an SMS-capable personal number.
  // It is disabled unless all three production environment variables are explicitly configured.
  const reviewPhone=normalizePhone(process.env.MITRIVA_PLAY_REVIEW_PHONE);
  const reviewOtp=String(process.env.MITRIVA_PLAY_REVIEW_OTP||'').trim();
  const isPlayReview=process.env.MITRIVA_PLAY_REVIEW_ENABLED==='true'&&phone===reviewPhone&&/^\d{6}$/.test(reviewOtp);
  // Fixed OTP is deliberately limited to approved tester numbers and only when
  // a test build explicitly requests developer mode. It can never unlock public accounts.
  const testOtp=String(process.env.MITRIVA_TEST_OTP||'').trim();
  const testPhones=String(process.env.MITRIVA_TEST_OTP_PHONES||'').split(',').map(normalizePhone).filter(Boolean);
  const isApprovedTester=process.env.NODE_ENV==='development'&&process.env.MITRIVA_TEST_OTP_ENABLED==='true'&&req.body.developerMode===true&&/^\d{6}$/.test(testOtp)&&testPhones.includes(phone);
  const [u]=await getPool().execute('SELECT id FROM mtr_users WHERE phone_e164=? AND deleted_at IS NULL LIMIT 1',[phone]);
  if(!shouldCreate&&!u.length&&!isPlayReview) fail('No Mitriva account exists for this mobile number',404,'ACCOUNT_NOT_FOUND');
  const otp=isPlayReview?reviewOtp:(isApprovedTester?testOtp:String(crypto.randomInt(0,1000000)).padStart(6,'0'));
  const pool=getPool();
  if(!isPlayReview&&!isApprovedTester){
    // Mitriva's Play launch is India-only. Never attempt SMS delivery to malformed numbers.
    if(!/^91[6-9]\d{9}$/.test(phone)) fail('Enter a valid Indian mobile number',400,'INVALID_PHONE');
    const authkey=String(process.env.MSG91_AUTH_KEY||'').trim();
    const template=String(process.env.MSG91_TEMPLATE_ID||'').trim();
    if(!authkey||!template) fail('SMS provider is not configured',503,'SMS_NOT_CONFIGURED');
    const ip=String(req.ip||'').slice(0,64);
    const [[perMinute],[perHour],[perIp]] = await Promise.all([
      pool.execute('SELECT COUNT(*) AS total FROM mtr_otp_request_logs WHERE phone_e164=? AND requested_at>DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 60 SECOND)',[phone]),
      pool.execute('SELECT COUNT(*) AS total FROM mtr_otp_request_logs WHERE phone_e164=? AND requested_at>DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 1 HOUR)',[phone]),
      pool.execute('SELECT COUNT(*) AS total FROM mtr_otp_request_logs WHERE ip_address=? AND requested_at>DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 1 HOUR)',[ip])
    ]);
    if(Number(perMinute[0]?.total||0)>0 || Number(perHour[0]?.total||0)>=5 || Number(perIp[0]?.total||0)>=20)
      fail('Too many code requests. Please try again later.',429,'OTP_RATE_LIMITED');
    // Record attempts before sending so rejected requests cannot be retried indefinitely.
    await pool.execute('INSERT INTO mtr_otp_request_logs(phone_e164,ip_address) VALUES(?,?)',[phone,ip]);
    // MSG91 OTP templates use SendOTP, not the SMS Flow endpoint.
    // Supply the exact server-generated OTP so the hash stored below matches the SMS.
    const otpUrl=new URL('https://control.msg91.com/api/v5/otp');
    otpUrl.searchParams.set('template_id',template);
    otpUrl.searchParams.set('mobile',phone);
    otpUrl.searchParams.set('otp',otp);
    otpUrl.searchParams.set('otp_length','6');
    otpUrl.searchParams.set('otp_expiry','10');
    otpUrl.searchParams.set('realTimeResponse','1');
    let response;
    try {
      response=await fetch(otpUrl,{
        method:'POST',
        headers:{accept:'application/json',authkey,'content-type':'application/json'},
        signal:AbortSignal.timeout(12000)
      });
    } catch (_) { fail('SMS service is temporarily unavailable',502,'SMS_PROVIDER_UNAVAILABLE'); }
    let result;
    try { result=await response.json(); } catch (_) { fail('SMS provider returned an invalid response',502,'SMS_PROVIDER_RESPONSE'); }
    // MSG91 can report failures in a 200 HTTP response. Do not issue a usable code on failure.
    if(!response.ok || String(result?.type||'').toLowerCase()!=='success')
      fail('Unable to send verification code',502,'SMS_SEND_FAILED');
  } else {
    await pool.execute('INSERT INTO mtr_otp_request_logs(phone_e164,ip_address) VALUES(?,?)',[phone,req.ip||null]);
  }
  // Only a provider-accepted SMS (or explicitly configured reviewer/test login) may create a challenge.
  await pool.execute(`INSERT INTO mtr_otp_codes(phone_e164,otp_hash,purpose,expires_at) VALUES(?,?,?,DATE_ADD(UTC_TIMESTAMP(6),INTERVAL 10 MINUTE))`,[phone,sha256(otp),shouldCreate?'register':'login']);
  res.json({success:true,message:isApprovedTester?'Test verification code ready':'Verification code sent',expiresInSeconds:600,...(isApprovedTester?{debugOtp:otp}:{})});
}catch(e){next(e)} });

router.post('/auth/otp/verify', async (req,res,next)=>{ try{
  const phone=normalizePhone(req.body.phoneNumber), otp=String(req.body.otp||'');
  const reviewPhone=normalizePhone(process.env.MITRIVA_PLAY_REVIEW_PHONE);
  const reviewOtp=String(process.env.MITRIVA_PLAY_REVIEW_OTP||'').trim();
  const isPlayReview=process.env.MITRIVA_PLAY_REVIEW_ENABLED==='true'&&phone===reviewPhone&&otp===reviewOtp&&/^\d{6}$/.test(reviewOtp);
  const [codes]=await getPool().execute(`SELECT * FROM mtr_otp_codes WHERE phone_e164=? AND consumed_at IS NULL AND expires_at>UTC_TIMESTAMP(6) ORDER BY id DESC LIMIT 1`,[phone]);
  const c=codes[0]; if(!c||c.otp_hash!==sha256(otp)) fail('Invalid or expired verification code',401,'INVALID_OTP');
  await getPool().execute('UPDATE mtr_otp_codes SET consumed_at=UTC_TIMESTAMP(6) WHERE id=?',[c.id]);
  let [users]=await getPool().execute('SELECT * FROM mtr_users WHERE phone_e164=? AND deleted_at IS NULL LIMIT 1',[phone]); let u=users[0];
  if(!u){ if(!req.body.isRegistration&&!isPlayReview) fail('No Mitriva account exists for this mobile number',404,'ACCOUNT_NOT_FOUND'); const id=uuidv4(); await getPool().execute(`INSERT INTO mtr_users(id,phone_e164,is_phone_verified,auth_provider,status,role,last_active_at) VALUES(?,?,1,'phone','active','member',UTC_TIMESTAMP(6))`,[id,phone]); await ensureDefaults(id); [users]=await getPool().execute('SELECT * FROM mtr_users WHERE id=?',[id]); u=users[0]; }
  else await getPool().execute(`UPDATE mtr_users SET is_phone_verified=1,last_active_at=UTC_TIMESTAMP(6) WHERE id=?`,[u.id]);
  await grantVerifiedAdminLifetime(u.id,phone);
  const session=await createSession(u,req); res.json({success:true,user:await userDto(u.id),...session});
}catch(e){next(e)} });

router.post('/auth/google', async (req,res,next)=>{ try{
  const idToken=String(req.body.idToken||''); if(!idToken) fail('Google ID token is required'); const audience=process.env.MITRIVA_GOOGLE_CLIENT_ID||process.env.GOOGLE_CLIENT_ID; if(!audience) fail('Google login is not configured',503,'GOOGLE_NOT_CONFIGURED');
  let ticket;
  try { ticket = await google.verifyIdToken({idToken,audience}); }
  catch (_) { fail('Invalid Google ID token',401,'INVALID_GOOGLE_TOKEN'); }
  const p=ticket.getPayload(); if(!p?.email||!p.email_verified) fail('Google account email could not be verified',401,'GOOGLE_EMAIL_NOT_VERIFIED');
  let [users]=await getPool().execute('SELECT * FROM mtr_users WHERE LOWER(email)=LOWER(?) AND deleted_at IS NULL LIMIT 1',[p.email]); let u=users[0];
  if(!u){ const id=uuidv4(); await getPool().execute(`INSERT INTO mtr_users(id,email,auth_provider,status,role,last_active_at) VALUES(?,?,'google','active','member',UTC_TIMESTAMP(6))`,[id,p.email]); await ensureDefaults(id); [users]=await getPool().execute('SELECT * FROM mtr_users WHERE id=?',[id]); u=users[0]; }
  else await getPool().execute(`UPDATE mtr_users SET auth_provider='google',last_active_at=UTC_TIMESTAMP(6) WHERE id=?`,[u.id]);
  const session=await createSession(u,req); res.json({success:true,user:await userDto(u.id),...session});
}catch(e){next(e)} });

router.post('/auth/refresh',async(req,res,next)=>{try{res.json({success:true,...await refreshSession(String(req.body.refreshToken||''))})}catch(e){next(e)}});
router.get('/auth/me',requireMitrivaAuth,async(req,res,next)=>{try{res.json(await userDto(req.mitrivaUser.sub))}catch(e){next(e)}});
router.post('/auth/logout',requireMitrivaAuth,async(req,res,next)=>{try{await getPool().execute('UPDATE mtr_auth_sessions SET revoked_at=UTC_TIMESTAMP(6) WHERE id=? AND user_id=?',[req.mitrivaUser.sid,req.mitrivaUser.sub]);res.json({success:true})}catch(e){next(e)}});

router.get('/cities',async(req,res,next)=>{try{const q=String(req.query.query||'').trim().toLowerCase(); if(!q)return res.json({cities:[]}); const limit=Math.min(Math.max(Number(req.query.limit)||20,1),50); const [rows]=await getPool().execute(`SELECT id,name,state,country FROM mtr_city_master WHERE active=1 AND (LOWER(name) LIKE ? OR LOWER(state) LIKE ?) ORDER BY CASE WHEN LOWER(name)=? THEN 0 WHEN LOWER(name) LIKE ? THEN 1 ELSE 2 END,name LIMIT ${limit}`,[`%${q}%`,`%${q}%`,q,`${q}%`]);res.json({cities:rows.map(r=>({...r,id:Number(r.id)}))})}catch(e){next(e)}});

const legalDocuments = [
  {type:'privacy',title:'Privacy Policy',version:'2026-11-03',summary:'How Mitriva collects, uses and protects personal information.',content:'https://iconaisconsulting.com/privacy-policy.html'},
  {type:'terms',title:'Terms of Service',version:'2026-11-03',summary:'Rules for using Mitriva.',content:'https://iconaisconsulting.com/terms-of-service.html'},
  {type:'community',title:'Community Guidelines',version:'2026-11-03',summary:'Safety and respectful-conduct rules for the Mitriva community.',content:'https://iconaisconsulting.com/community-guidelines.html'}
];
router.get('/legal',async(_req,res)=>res.json({documents:legalDocuments}));
router.post('/legal/consent',requireMitrivaAuth,async(req,res,next)=>{try{
  const d=legalDocuments.find(x=>x.type===String(req.body.type||'')&&x.version===String(req.body.version||''));
  if(!d) fail('Legal document not found',404,'LEGAL_DOCUMENT_NOT_FOUND');
  await getPool().execute('INSERT IGNORE INTO mtr_legal_consents(user_id,document_type,version,ip_address,user_agent) VALUES(?,?,?,?,?)',[req.mitrivaUser.sub,d.type,d.version,req.ip||null,String(req.get('user-agent')||'').slice(0,500)]);
  res.json({success:true});
}catch(e){next(e)}});

router.get('/profile/me',requireMitrivaAuth,async(req,res,next)=>{try{const uid=req.mitrivaUser.sub; await ensureDefaults(uid); const [p]=await getPool().execute('SELECT * FROM mtr_user_profiles WHERE user_id=?',[uid]); const [u]=await getPool().execute('SELECT * FROM mtr_users WHERE id=?',[uid]); const [pref]=await getPool().execute('SELECT * FROM mtr_user_preferences WHERE user_id=?',[uid]); const row=p[0]; res.json({phoneNumber:u[0]?.phone_e164?`+${u[0].phone_e164}`:'',profileComplete:asBool(row?.is_profile_complete),profile:row?{displayName:row.display_name,birthDate:row.birth_date,gender:row.gender,city:row.city,profession:row.profession||'',bio:row.bio||'',interests:parseJson(row.interests_json,[]),verified:asBool(row.verified),photoBase64:(await profileJson(req,uid,uid))?.photoBase64||null}:{},preferences:pref[0]?{interestedIn:pref[0].interested_in,relationshipGoal:pref[0].relationship_goal,minimumAge:Number(pref[0].minimum_age),maximumAge:Number(pref[0].maximum_age),distanceKm:Number(pref[0].distance_km)}:{}})}catch(e){next(e)}});

router.put('/profile',requireMitrivaAuth,async(req,res,next)=>{try{const uid=req.mitrivaUser.sub,b=req.body; await ensureDefaults(uid); const [existing]=await getPool().execute('SELECT * FROM mtr_user_profiles WHERE user_id=?',[uid]); const [cities]=await getPool().execute('SELECT * FROM mtr_city_master WHERE LOWER(name)=LOWER(?) AND active=1 LIMIT 1',[String(b.city||'').trim()]); if(!cities[0])fail('Select a valid city'); const c=cities[0]; if(existing[0]) await getPool().execute(`UPDATE mtr_user_profiles SET display_name=?,city=?,city_id=?,profession=?,bio=?,interests_json=?,is_profile_complete=1 WHERE user_id=?`,[String(b.displayName||'').trim(),c.name,c.id,String(b.profession||'').trim()||null,String(b.bio||'').trim(),JSON.stringify(b.interests||[]),uid]); else { await getPool().execute(`INSERT INTO mtr_user_profiles(user_id,display_name,birth_date,gender,city,city_id,profession,bio,interests_json,is_profile_complete) VALUES(?,?,?,?,?,?,?,?,?,1)`,[uid,String(b.displayName||'').trim(),b.birthDate,String(b.gender||'').trim(),c.name,c.id,String(b.profession||'').trim()||null,String(b.bio||'').trim(),JSON.stringify(b.interests||[])]); await getPool().execute(`UPDATE mtr_user_preferences SET interested_in=?,relationship_goal=?,minimum_age=?,maximum_age=?,distance_km=? WHERE user_id=?`,[b.interestedIn||'Everyone',b.relationshipGoal||'Any',Number(b.minimumAge||23),Number(b.maximumAge||35),Number(b.distanceKm||50),uid]); } res.json({success:true,profile:await profileJson(req,uid,uid)})}catch(e){next(e)}});

router.get('/profiles/:legacy',requireMitrivaAuth,async(req,res,next)=>{try{const t=await getByLegacy(req.params.legacy); if(!t)fail('Profile not found',404,'PROFILE_NOT_FOUND'); const p=await profileJson(req,t.id,req.mitrivaUser.sub); if(!p)fail('Profile not found',404,'PROFILE_NOT_FOUND'); res.json(p)}catch(e){next(e)}});

router.get('/discovery/preferences',requireMitrivaAuth,async(req,res,next)=>{try{await ensureDefaults(req.mitrivaUser.sub); const [rows]=await getPool().execute('SELECT * FROM mtr_user_preferences WHERE user_id=?',[req.mitrivaUser.sub]); const p=rows[0]; res.json({preferences:{interestedIn:p.interested_in,relationshipGoal:p.discovery_relationship_goal||'Any',minimumAge:Number(p.minimum_age),maximumAge:Number(p.maximum_age),distanceKm:Number(p.distance_km),verifiedOnly:asBool(p.verified_only),recentlyActiveOnly:asBool(p.recently_active_only),discoveryMode:p.discovery_mode||'near_me',selectedCity:p.selected_city||'',city:p.selected_city||'',interests:parseJson(p.interest_filters_json,[])}})}catch(e){next(e)}});

router.put('/discovery/preferences',requireMitrivaAuth,async(req,res,next)=>{try{const uid=req.mitrivaUser.sub,b=req.body; await ensureDefaults(uid); let city=null;if(b.discoveryMode==='city'){const [c]=await getPool().execute('SELECT * FROM mtr_city_master WHERE LOWER(name)=LOWER(?) AND active=1 LIMIT 1',[b.selectedCity||b.city||'']);if(!c[0])fail('Select a valid city');city=c[0];} await getPool().execute(`UPDATE mtr_user_preferences SET discovery_relationship_goal=?,minimum_age=?,maximum_age=?,distance_km=?,discovery_mode=?,selected_city=?,selected_city_id=?,verified_only=?,recently_active_only=?,interest_filters_json=? WHERE user_id=?`,[b.relationshipGoal||'Any',Number(b.minimumAge||18),Number(b.maximumAge||80),Number(b.distanceKm||50),b.discoveryMode||'near_me',city?.name||null,city?.id||null,b.verifiedOnly?1:0,b.recentlyActiveOnly?1:0,JSON.stringify(b.interests||[]),uid]); const [rows]=await getPool().execute('SELECT * FROM mtr_user_preferences WHERE user_id=?',[uid]); const p=rows[0];res.json({preferences:{interestedIn:p.interested_in,relationshipGoal:p.discovery_relationship_goal,minimumAge:Number(p.minimum_age),maximumAge:Number(p.maximum_age),distanceKm:Number(p.distance_km),verifiedOnly:asBool(p.verified_only),recentlyActiveOnly:asBool(p.recently_active_only),discoveryMode:p.discovery_mode,selectedCity:p.selected_city||'',city:p.selected_city||'',interests:parseJson(p.interest_filters_json,[])}})}catch(e){next(e)}});

router.get('/discovery',requireMitrivaAuth,async(req,res,next)=>{try{const uid=req.mitrivaUser.sub; await ensureDefaults(uid); const [viewerRows]=await getPool().execute('SELECT phone_e164,email,is_phone_verified,auth_provider FROM mtr_users WHERE id=? AND status=\'active\' AND deleted_at IS NULL',[uid]); const viewer=viewerRows[0]||{}; const qaOwner=Boolean(isQaOwner(viewer)); const [[pref],[mine],[locRows]] = await Promise.all([getPool().execute('SELECT * FROM mtr_user_preferences WHERE user_id=?',[uid]),getPool().execute('SELECT * FROM mtr_user_profiles WHERE user_id=?',[uid]),getPool().execute('SELECT * FROM mtr_user_locations WHERE user_id=?',[uid])]); if(!mine[0])return res.json({profiles:[],locationRequired:false}); if(pref[0].discovery_mode==='near_me'&&!locRows[0])return res.json({profiles:[],locationRequired:true,message:'Precise GPS location is required for Near Me.'}); const [rows]=await getPool().execute(`SELECT u.id,u.role,u.legacy_user_id,u.last_active_at,p.*,cp.interested_in candidate_interested,cp.relationship_goal candidate_goal,s.profile_visible,ul.latitude,ul.longitude FROM mtr_users u JOIN mtr_user_profiles p ON p.user_id=u.id LEFT JOIN mtr_user_preferences cp ON cp.user_id=u.id LEFT JOIN mtr_user_settings s ON s.user_id=u.id LEFT JOIN mtr_user_locations ul ON ul.user_id=u.id WHERE u.id<>? AND u.status='active' AND u.deleted_at IS NULL AND p.is_profile_complete=1 AND (u.role<>'demo' OR (?=1 AND u.email LIKE 'mitriva.qa.%@example.invalid')) AND (COALESCE(s.profile_visible,1)=1 OR (u.role='demo' AND ?=1)) AND NOT EXISTS (SELECT 1 FROM mtr_user_blocks b WHERE (b.blocker_user_id=? AND b.blocked_user_id=u.id) OR (b.blocker_user_id=u.id AND b.blocked_user_id=?))`,[uid,qaOwner?1:0,qaOwner?1:0,uid,uid]); const [seen]=await getPool().execute('SELECT target_user_id FROM mtr_user_interactions WHERE actor_user_id=?',[uid]); const hidden=new Set(seen.map(x=>x.target_user_id)); const p0=pref[0], my=mine[0], myLoc=locRows[0]; const wanted=String(p0.interested_in||'Everyone').toLowerCase(); const goal=String(p0.discovery_relationship_goal||'Any').toLowerCase(); const out=[]; for(const r of rows){if(hidden.has(r.id))continue; const g=String(r.gender||'').toLowerCase(); if(wanted!=='everyone'&&!((wanted==='women'&&g==='woman')||(wanted==='men'&&g==='man')||wanted===g))continue; const age=ageFromDate(r.birth_date); if(age<Number(p0.minimum_age)||age>Number(p0.maximum_age))continue; if(goal!=='any'&&String(r.candidate_goal||'Any').toLowerCase()!==goal)continue; if(asBool(p0.verified_only)&&!asBool(r.verified))continue; let d=null; if(p0.discovery_mode==='city'){
  const selectedCity=String(p0.selected_city||'').trim().toLowerCase();
  const candidateCity=String(r.city||'').trim().toLowerCase();
  // Prefer master IDs, but retain a city-name fallback for older imported and
  // synthetic QA profiles that predate the city_id migration.
  if(p0.selected_city_id&&Number(r.city_id)!==Number(p0.selected_city_id)&&candidateCity!==selectedCity)continue;
} else if(p0.discovery_mode==='near_me'){if(r.latitude==null||r.longitude==null)continue;d=distanceKm(Number(myLoc.latitude),Number(myLoc.longitude),Number(r.latitude),Number(r.longitude));if(d>Number(p0.distance_km))continue;} const prof=await profileJson(req,r.id,uid); if(prof)out.push({...prof,isDemo:r.role==='demo',allowsInteractions:r.role!=='demo'||qaOwner,distanceKm:d==null?null:Math.round(d)});} if(p0.discovery_mode==='near_me')out.sort((a,b)=>(a.distanceKm??999999)-(b.distanceKm??999999)); res.json({profiles:out.slice(0,Math.min(Number(req.query.limit)||20,100)),locationRequired:false})}catch(e){next(e)}});

router.post('/interactions',requireMitrivaAuth,async(req,res,next)=>{try{const uid=req.mitrivaUser.sub,t=await getByLegacy(req.body.targetUserId),action=String(req.body.action||'').toLowerCase(); if(!t||t.id===uid)fail('Profile not found',404,'PROFILE_NOT_FOUND'); if(t.role==='demo' && !(await ownerCanTestFixture(uid,t))) fail('QA profile is unavailable',403,'QA_PROFILE_RESTRICTED'); if(!['like','super_like','pass'].includes(action))fail('Invalid interaction'); const [prev]=await getPool().execute('SELECT * FROM mtr_user_interactions WHERE actor_user_id=? AND target_user_id=?',[uid,t.id]); const entitlements=await entitlementFor(uid); if(!prev[0]&&action==='like'&&entitlements.likesRemaining===0)fail('Daily Like limit reached',429,'LIKE_LIMIT_REACHED'); if(!prev[0]&&action==='super_like'&&entitlements.superLikesRemaining===0)fail('Daily Super Like limit reached',429,'SUPER_LIKE_LIMIT_REACHED'); if(prev[0])await getPool().execute('UPDATE mtr_user_interactions SET action=?,updated_at=UTC_TIMESTAMP(6) WHERE id=?',[action,prev[0].id]); else {await getPool().execute('INSERT INTO mtr_user_interactions(actor_user_id,target_user_id,action) VALUES(?,?,?)',[uid,t.id,action]); if(action==='like'||action==='super_like'){const column=action==='like'?'likes_used':'super_likes_used';await getPool().execute(`INSERT INTO mtr_daily_entitlement_usage(user_id,usage_date,${column}) VALUES(?,UTC_DATE(),1) ON DUPLICATE KEY UPDATE ${column}=${column}+1`,[uid]);}} let matched=false,matchId=null;
if(['like','super_like'].includes(action)){
  const qa=isQaFixture(t) && await ownerCanTestFixture(uid,t);
  const [recip]=await getPool().execute("SELECT action FROM mtr_user_interactions WHERE actor_user_id=? AND target_user_id=? AND action IN ('like','super_like') LIMIT 1",[t.id,uid]);
  if(recip[0]){
    const pair=[uid,t.id].sort();
    const [existing]=await getPool().execute("SELECT id,status FROM mtr_matches WHERE user_one_id=? AND user_two_id=? LIMIT 1",pair);
    if(existing[0]){
      matchId=existing[0].id;
      matched=existing[0].status!=='active';
      if(matched) await getPool().execute("UPDATE mtr_matches SET status='active',conversation_started_at=UTC_TIMESTAMP(6) WHERE id=?",[matchId]);
    }else{
      matched=true;
      matchId=uuidv4();
      await getPool().execute("INSERT INTO mtr_matches(id,user_one_id,user_two_id,status,conversation_started_at) VALUES(?,?,?,'active',UTC_TIMESTAMP(6))",[matchId,pair[0],pair[1]]);
    }
    if(qa){
      // Each automated QA profile may match only with its verified owner.
      if(matched) await notify(uid,'match','Automated QA match','Test chat with an automated Mitriva profile.',{matchId});
      // A prior active QA match is not a new match notification.
    }else if(matched){
      await notify(uid,'match',"It's a match!",'You have a new Mitriva match.',{matchId});
      await notify(t.id,'match',"It's a match!",'You have a new Mitriva match.',{matchId});
    }
  }else{
    await notify(t.id,action==='super_like'?'super_like':'like','New like','Someone liked your profile on Mitriva.',{actorUserId:uid});
  }
}
await getPool().execute('INSERT INTO mtr_interaction_history(id,actor_user_id,target_user_id,action,previous_action,matched) VALUES(?,?,?,?,?,?)',[uuidv4(),uid,t.id,action,prev[0]?.action||null,matched?1:0]); res.json({success:true,matched,matchId,action,entitlements:await entitlementFor(uid)})}catch(e){next(e)}});

router.post('/interactions/rewind',requireMitrivaAuth,async(req,res,next)=>{try{const uid=req.mitrivaUser.sub;const [rows]=await getPool().execute('SELECT * FROM mtr_user_interactions WHERE actor_user_id=? ORDER BY updated_at DESC,id DESC LIMIT 1',[uid]);if(!rows[0])fail('Nothing to rewind',404,'NOTHING_TO_REWIND');const last=rows[0];await getPool().execute('DELETE FROM mtr_user_interactions WHERE id=? AND actor_user_id=?',[last.id,uid]);await getPool().execute('INSERT INTO mtr_interaction_history(id,actor_user_id,target_user_id,action,previous_action,matched) VALUES(?,?,?,?,?,?)',[uuidv4(),uid,last.target_user_id,'rewind',last.action,0]);res.json({success:true,profile:await profileJson(req,last.target_user_id,uid),entitlements:await entitlementFor(uid)})}catch(e){next(e)}});

router.get('/entitlements',requireMitrivaAuth,async(req,res,next)=>{try{res.json({entitlements:await entitlementFor(req.mitrivaUser.sub)})}catch(e){next(e)}});
router.get('/likes',requireMitrivaAuth,async(req,res,next)=>{try{const uid=req.mitrivaUser.sub; const [rows]=await getPool().execute(`SELECT i.actor_user_id FROM mtr_user_interactions i
 WHERE i.target_user_id=? AND i.action IN ('like','super_like')
 AND NOT EXISTS (SELECT 1 FROM mtr_user_interactions j WHERE j.actor_user_id=i.target_user_id AND j.target_user_id=i.actor_user_id AND j.action IN ('like','super_like'))
 AND NOT EXISTS (SELECT 1 FROM mtr_matches m WHERE m.status='active' AND ((m.user_one_id=i.actor_user_id AND m.user_two_id=i.target_user_id) OR (m.user_one_id=i.target_user_id AND m.user_two_id=i.actor_user_id)))
 ORDER BY i.updated_at DESC`,[uid]); const profiles=[]; for(const row of rows){const p=await profileJson(req,row.actor_user_id,uid);if(p)profiles.push(p);} const entitlements=await entitlementFor(uid); res.json({profiles,totalCount:profiles.length,locked:!entitlements.seeLikes&&profiles.length>0,entitlements})}catch(e){next(e)}});
router.get('/matches',requireMitrivaAuth,async(req,res,next)=>{try{const uid=req.mitrivaUser.sub;const hidden=req.query.hidden==='true';const [rows]=await getPool().execute(`SELECT m.*,ms.muted,ms.hidden_at FROM mtr_matches m LEFT JOIN mtr_match_user_settings ms ON ms.match_id=m.id AND ms.user_id=? WHERE m.status='active' AND (m.user_one_id=? OR m.user_two_id=?) AND ${hidden?'ms.hidden_at IS NOT NULL':'ms.hidden_at IS NULL'} ORDER BY COALESCE(m.conversation_started_at,m.created_at) DESC`,[uid,uid,uid]);const out=[];for(const m of rows){const other=m.user_one_id===uid?m.user_two_id:m.user_one_id;const p=await profileJson(req,other,uid);if(p)out.push({matchId:m.id,profile:p,matchedAt:nowIso(m.conversation_started_at||m.created_at),muted:asBool(m.muted)});}res.json({matches:out})}catch(e){next(e)}});
router.delete('/matches/:id',requireMitrivaAuth,async(req,res,next)=>{try{await getPool().execute(`UPDATE mtr_matches SET status='unmatched',updated_at=UTC_TIMESTAMP(6) WHERE id=? AND (user_one_id=? OR user_two_id=?)`,[req.params.id,req.mitrivaUser.sub,req.mitrivaUser.sub]);res.json({success:true})}catch(e){next(e)}});
router.put('/matches/:id/preferences',requireMitrivaAuth,async(req,res,next)=>{try{await getPool().execute(`INSERT INTO mtr_match_user_settings(match_id,user_id,muted,hidden_at) VALUES(?,?,?,?) ON DUPLICATE KEY UPDATE muted=VALUES(muted),hidden_at=VALUES(hidden_at),updated_at=UTC_TIMESTAMP(6)`,[req.params.id,req.mitrivaUser.sub,req.body.muted?1:0,req.body.hidden?new Date():null]);res.json({success:true})}catch(e){next(e)}});
router.get('/matches/:id/messages',requireMitrivaAuth,async(req,res,next)=>{try{const uid=req.mitrivaUser.sub;const [m]=await getPool().execute(`SELECT * FROM mtr_matches WHERE id=? AND status='active' AND (user_one_id=? OR user_two_id=?) LIMIT 1`,[req.params.id,uid,uid]);if(!m[0])fail('Match not found',404,'MATCH_NOT_FOUND');const [rows]=await getPool().execute('SELECT * FROM mtr_messages WHERE match_id=? ORDER BY created_at,id',[req.params.id]);await getPool().execute('UPDATE mtr_messages SET read_at=COALESCE(read_at,UTC_TIMESTAMP(6)) WHERE match_id=? AND sender_user_id<>? AND read_at IS NULL',[req.params.id,uid]);res.json({messages:rows.map(x=>({id:Number(x.id),text:x.deleted_at?'Message deleted':x.message_text,isMine:x.sender_user_id===uid,sentAt:nowIso(x.created_at),read:!!x.read_at,deleted:!!x.deleted_at}))})}catch(e){next(e)}});
router.post('/matches/:id/messages',requireMitrivaAuth,async(req,res,next)=>{try{const uid=req.mitrivaUser.sub,text=String(req.body.text||'').trim();if(!text||text.length>2000)fail('Enter a valid message');const [m]=await getPool().execute(`SELECT * FROM mtr_matches WHERE id=? AND status='active' AND (user_one_id=? OR user_two_id=?) LIMIT 1`,[req.params.id,uid,uid]);if(!m[0])fail('Match not found',404,'MATCH_NOT_FOUND');const [r]=await getPool().execute('INSERT INTO mtr_messages(match_id,sender_user_id,message_text) VALUES(?,?,?)',[req.params.id,uid,text]);const other=m[0].user_one_id===uid?m[0].user_two_id:m[0].user_one_id;const target=await getByUuid(other);let qaReply=null;if(isQaFixture(target) && await ownerCanTestFixture(uid,target)){const replyText=qaAutoReply(text);const [reply]=await getPool().execute('INSERT INTO mtr_messages(match_id,sender_user_id,message_text) VALUES(?,?,?)',[req.params.id,other,replyText]);qaReply={id:Number(reply.insertId),text:replyText,isMine:false,sentAt:new Date().toISOString(),read:false,deleted:false};}else{await notify(other,'message','New message','You have a new message on Mitriva.',{matchId:req.params.id});}res.json({autoReply:qaReply,message:{id:Number(r.insertId),text,isMine:true,sentAt:new Date().toISOString(),read:false,deleted:false}})}catch(e){next(e)}});

router.delete('/matches/:id/messages/:messageId',requireMitrivaAuth,async(req,res,next)=>{try{const uid=req.mitrivaUser.sub;const [m]=await getPool().execute('SELECT id FROM mtr_matches WHERE id=? AND status=\'active\' AND (user_one_id=? OR user_two_id=?)',[req.params.id,uid,uid]);if(!m[0])fail('Match not found',404,'MATCH_NOT_FOUND');await getPool().execute('UPDATE mtr_messages SET deleted_at=UTC_TIMESTAMP(6) WHERE id=? AND match_id=? AND sender_user_id=?',[req.params.messageId,req.params.id,uid]);res.json({success:true})}catch(e){next(e)}});
router.get('/location',requireMitrivaAuth,async(req,res,next)=>{try{const [r]=await getPool().execute('SELECT * FROM mtr_user_locations WHERE user_id=?',[req.mitrivaUser.sub]);const x=r[0];res.json({location:x?{latitude:Number(x.latitude),longitude:Number(x.longitude),city:x.city,accuracyMeters:x.accuracy_m==null?null:Number(x.accuracy_m),updatedAt:nowIso(x.updated_at)}:null})}catch(e){next(e)}});
router.put('/location',requireMitrivaAuth,async(req,res,next)=>{try{const b=req.body;await getPool().execute(`INSERT INTO mtr_user_locations(user_id,latitude,longitude,city,accuracy_m) VALUES(?,?,?,?,?) ON DUPLICATE KEY UPDATE latitude=VALUES(latitude),longitude=VALUES(longitude),city=VALUES(city),accuracy_m=VALUES(accuracy_m),updated_at=UTC_TIMESTAMP(6)`,[req.mitrivaUser.sub,Number(b.latitude),Number(b.longitude),b.city||null,b.accuracyMeters??null]);res.json({success:true,location:{latitude:Number(b.latitude),longitude:Number(b.longitude),city:b.city||null,accuracyMeters:b.accuracyMeters??null,updatedAt:new Date().toISOString()}})}catch(e){next(e)}});

router.get('/settings',requireMitrivaAuth,async(req,res,next)=>{try{await ensureDefaults(req.mitrivaUser.sub);const [r]=await getPool().execute('SELECT * FROM mtr_user_settings WHERE user_id=?',[req.mitrivaUser.sub]);const s=r[0];res.json({settings:{pushNotifications:asBool(s.push_notifications),messageNotifications:asBool(s.message_notifications),matchNotifications:asBool(s.match_notifications),showOnlineStatus:asBool(s.show_online_status),showDistance:asBool(s.show_distance),profileVisible:asBool(s.profile_visible)}})}catch(e){next(e)}});
router.put('/settings',requireMitrivaAuth,async(req,res,next)=>{try{const b=req.body;await ensureDefaults(req.mitrivaUser.sub);await getPool().execute(`UPDATE mtr_user_settings SET push_notifications=?,message_notifications=?,match_notifications=?,show_online_status=?,show_distance=?,profile_visible=? WHERE user_id=?`,[b.pushNotifications?1:0,b.messageNotifications?1:0,b.matchNotifications?1:0,b.showOnlineStatus?1:0,b.showDistance?1:0,b.profileVisible?1:0,req.mitrivaUser.sub]);res.json({success:true,settings:b})}catch(e){next(e)}});

async function photosFor(req,userId){const [r]=await getPool().execute('SELECT * FROM mtr_user_photos WHERE user_id=? ORDER BY position,created_at',[userId]);return r.map(x=>({id:x.id,dataBase64:mediaUrl(req,x.id),mimeType:x.mime_type,position:Number(x.position),isPrimary:asBool(x.is_primary),status:x.status,moderationStatus:x.moderation_status,storagePath:x.storage_path}));}
router.get('/photos',requireMitrivaAuth,async(req,res,next)=>{try{res.json({photos:await photosFor(req,req.mitrivaUser.sub)})}catch(e){next(e)}});
router.post('/photos',requireMitrivaAuth,async(req,res,next)=>{try{const uid=req.mitrivaUser.sub,b=req.body,id=uuidv4(),rel=saveBase64('profile-photos',uid,b.dataBase64,b.mimeType||'image/jpeg');const [c]=await getPool().execute('SELECT COUNT(*) c FROM mtr_user_photos WHERE user_id=?',[uid]);const primary=b.isPrimary||Number(c[0].c)===0;if(primary)await getPool().execute('UPDATE mtr_user_photos SET is_primary=0 WHERE user_id=?',[uid]);await getPool().execute(`INSERT INTO mtr_user_photos(id,user_id,storage_path,mime_type,position,is_primary,status,moderation_status) VALUES(?,?,?,?,?,?,'active','pending')`,[id,uid,rel,b.mimeType||'image/jpeg',Number(c[0].c),primary?1:0]);res.json({success:true,photos:await photosFor(req,uid)})}catch(e){next(e)}});
router.put('/photos/:id/primary',requireMitrivaAuth,async(req,res,next)=>{try{const uid=req.mitrivaUser.sub;const [p]=await getPool().execute('SELECT id FROM mtr_user_photos WHERE id=? AND user_id=?',[req.params.id,uid]);if(!p[0])fail('Photo not found',404);await getPool().execute('UPDATE mtr_user_photos SET is_primary=0 WHERE user_id=?',[uid]);await getPool().execute('UPDATE mtr_user_photos SET is_primary=1 WHERE id=?',[req.params.id]);res.json({photos:await photosFor(req,uid)})}catch(e){next(e)}});
router.put('/photos/reorder',requireMitrivaAuth,async(req,res,next)=>{try{const uid=req.mitrivaUser.sub;const ids=Array.isArray(req.body.photoIds)?req.body.photoIds:[];for(let i=0;i<ids.length;i++)await getPool().execute('UPDATE mtr_user_photos SET position=? WHERE id=? AND user_id=?',[i,ids[i],uid]);res.json({photos:await photosFor(req,uid)})}catch(e){next(e)}});
router.delete('/photos/:id',requireMitrivaAuth,async(req,res,next)=>{try{const uid=req.mitrivaUser.sub;await getPool().execute('DELETE FROM mtr_user_photos WHERE id=? AND user_id=?',[req.params.id,uid]);const remaining=await photosFor(req,uid);if(remaining.length&&!remaining.some(x=>x.isPrimary)){await getPool().execute('UPDATE mtr_user_photos SET is_primary=1 WHERE id=?',[remaining[0].id]);}res.json({photos:await photosFor(req,uid)})}catch(e){next(e)}});
router.get('/media/photo/:id',async(req,res,next)=>{try{const [r]=await getPool().execute('SELECT * FROM mtr_user_photos WHERE id=? AND status=? LIMIT 1',[req.params.id,'active']);if(!r[0])fail('Photo not found',404,'PHOTO_NOT_FOUND');const full=mediaPath(r[0].storage_path);if(!fs.existsSync(full))fail('Photo file not found',404,'PHOTO_FILE_NOT_FOUND');res.type(r[0].mime_type||'image/jpeg').sendFile(full)}catch(e){next(e)}});

router.post('/blocks',requireMitrivaAuth,async(req,res,next)=>{try{const t=await getByLegacy(req.body.targetUserId);if(!t)fail('Profile not found',404);await getPool().execute('INSERT IGNORE INTO mtr_user_blocks(blocker_user_id,blocked_user_id) VALUES(?,?)',[req.mitrivaUser.sub,t.id]);res.json({success:true})}catch(e){next(e)}});
router.get('/blocks',requireMitrivaAuth,async(req,res,next)=>{try{const uid=req.mitrivaUser.sub;const [rows]=await getPool().execute('SELECT blocked_user_id FROM mtr_user_blocks WHERE blocker_user_id=?',[uid]);const profiles=[];for(const row of rows){const p=await profileJson(req,row.blocked_user_id,uid);if(p)profiles.push(p);}res.json({profiles})}catch(e){next(e)}});
router.delete('/blocks/:legacy',requireMitrivaAuth,async(req,res,next)=>{try{const t=await getByLegacy(req.params.legacy);if(!t)fail('Profile not found',404);await getPool().execute('DELETE FROM mtr_user_blocks WHERE blocker_user_id=? AND blocked_user_id=?',[req.mitrivaUser.sub,t.id]);res.json({success:true})}catch(e){next(e)}});
router.post('/reports',requireMitrivaAuth,async(req,res,next)=>{try{const t=await getByLegacy(req.body.targetUserId);if(!t)fail('Profile not found',404);await getPool().execute('INSERT INTO mtr_user_reports(reporter_user_id,reported_user_id,reason,details) VALUES(?,?,?,?)',[req.mitrivaUser.sub,t.id,String(req.body.reason||'Other'),String(req.body.details||'')||null]);res.json({success:true})}catch(e){next(e)}});
router.get('/notifications',requireMitrivaAuth,async(req,res,next)=>{try{const [r]=await getPool().execute(`SELECT * FROM mtr_notification_events WHERE user_id=? AND status<>'cancelled' ORDER BY created_at DESC LIMIT 100`,[req.mitrivaUser.sub]);res.json({notifications:r.map(x=>({id:x.id,type:x.type,title:x.title,body:x.body,status:x.status,createdAt:nowIso(x.created_at),readAt:nowIso(x.read_at),data:parseJson(x.data_json,{})}))})}catch(e){next(e)}});
router.put('/notifications/read',requireMitrivaAuth,async(req,res,next)=>{try{const ids=Array.isArray(req.body.ids)?req.body.ids:[];for(const id of ids)await getPool().execute(`UPDATE mtr_notification_events SET read_at=COALESCE(read_at,UTC_TIMESTAMP(6)),status='read' WHERE id=? AND user_id=?`,[id,req.mitrivaUser.sub]);res.json({success:true})}catch(e){next(e)}});

router.get('/subscription',requireMitrivaAuth,async(req,res,next)=>{try{const uid=req.mitrivaUser.sub;await ensureDefaults(uid);const [r]=await getPool().execute('SELECT * FROM mtr_subscriptions WHERE user_id=?',[uid]);const s=r[0]||{};const premium=s.status==='active'&&s.plan_code!=='free'&&(!s.ends_at||new Date(s.ends_at)>new Date());res.json({subscription:{planCode:premium?s.plan_code:'free',status:premium?'active':'free',isPremium:premium,startsAt:nowIso(s.starts_at),endsAt:nowIso(s.ends_at),autoRenew:asBool(s.auto_renew)}})}catch(e){next(e)}});
router.get('/verification',requireMitrivaAuth,async(req,res,next)=>{try{const [r]=await getPool().execute('SELECT * FROM mtr_identity_verifications WHERE user_id=? ORDER BY submitted_at DESC LIMIT 1',[req.mitrivaUser.sub]);const v=r[0];res.json({verification:v?{id:v.id,status:v.status,documentType:v.document_type,submittedAt:nowIso(v.submitted_at),reviewedAt:nowIso(v.reviewed_at),notes:v.notes}: {status:'not_submitted'}})}catch(e){next(e)}});
router.post('/verification',requireMitrivaAuth,async(req,res,next)=>{try{const b=req.body;if(!String(b.selfieBase64||'').trim())fail('A selfie is required');const id=uuidv4(),rel=saveBase64('verification-selfies',req.mitrivaUser.sub,b.selfieBase64,'image/jpeg');await getPool().execute('INSERT INTO mtr_identity_verifications(id,user_id,status,selfie_storage_path,document_type,document_last4) VALUES(?,?,\'pending\',?,?,?)',[id,req.mitrivaUser.sub,rel,b.documentType||'none',b.documentLast4||null]);res.json({verification:{id,status:'pending',documentType:b.documentType||'none',submittedAt:new Date().toISOString()}})}catch(e){next(e)}});
router.get('/sessions',requireMitrivaAuth,async(req,res,next)=>{try{const uid=req.mitrivaUser.sub;const [rows]=await getPool().execute('SELECT * FROM mtr_auth_sessions WHERE user_id=? ORDER BY last_used_at DESC,created_at DESC',[uid]);res.json({sessions:rows.map(s=>({id:s.id,deviceId:s.device_id,deviceName:s.device_name||'Unknown device',expiresAt:nowIso(s.expires_at),createdAt:nowIso(s.created_at),revokedAt:nowIso(s.revoked_at),lastUsedAt:nowIso(s.last_used_at),current:s.id===req.mitrivaUser.sid,active:!s.revoked_at&&new Date(s.expires_at)>new Date()}))})}catch(e){next(e)}});
router.delete('/sessions/:id',requireMitrivaAuth,async(req,res,next)=>{try{if(req.params.id===req.mitrivaUser.sid)fail('Use log out to end the current session');await getPool().execute('UPDATE mtr_auth_sessions SET revoked_at=UTC_TIMESTAMP(6) WHERE id=? AND user_id=?',[req.params.id,req.mitrivaUser.sub]);res.json({success:true})}catch(e){next(e)}});
router.post('/sessions/logout-others',requireMitrivaAuth,async(req,res,next)=>{try{await getPool().execute('UPDATE mtr_auth_sessions SET revoked_at=UTC_TIMESTAMP(6) WHERE user_id=? AND id<>? AND revoked_at IS NULL',[req.mitrivaUser.sub,req.mitrivaUser.sid]);res.json({success:true})}catch(e){next(e)}});
router.get('/account/export',requireMitrivaAuth,async(req,res,next)=>{try{const uid=req.mitrivaUser.sub;const [[user],[profile],[preferences],[photos],[matches],[notifications]]=await Promise.all([getPool().execute('SELECT id,email,phone_e164,created_at FROM mtr_users WHERE id=?',[uid]),getPool().execute('SELECT * FROM mtr_user_profiles WHERE user_id=?',[uid]),getPool().execute('SELECT * FROM mtr_user_preferences WHERE user_id=?',[uid]),getPool().execute('SELECT * FROM mtr_user_photos WHERE user_id=?',[uid]),getPool().execute('SELECT * FROM mtr_matches WHERE user_one_id=? OR user_two_id=?',[uid,uid]),getPool().execute('SELECT * FROM mtr_notification_events WHERE user_id=?',[uid])]);res.json({exportedAt:new Date().toISOString(),user:user[0]||{},profile:profile[0]||{},preferences:preferences[0]||{},photos,matches,notifications})}catch(e){next(e)}});
router.post('/account/deactivate',requireMitrivaAuth,async(req,res,next)=>{try{const uid=req.mitrivaUser.sub;await getPool().execute("UPDATE mtr_users SET status='inactive' WHERE id=?",[uid]);await getPool().execute('UPDATE mtr_user_settings SET profile_visible=0 WHERE user_id=?',[uid]);await getPool().execute('UPDATE mtr_auth_sessions SET revoked_at=UTC_TIMESTAMP(6) WHERE user_id=?',[uid]);res.json({success:true})}catch(e){next(e)}});
router.delete('/account',requireMitrivaAuth,async(req,res,next)=>{try{const uid=req.mitrivaUser.sub;await getPool().execute('UPDATE mtr_users SET deleted_at=UTC_TIMESTAMP(6),status=\'deleted\' WHERE id=?',[uid]);await getPool().execute('UPDATE mtr_auth_sessions SET revoked_at=UTC_TIMESTAMP(6) WHERE user_id=?',[uid]);res.json({success:true})}catch(e){next(e)}});
router.get('/admin/dashboard',requireMitrivaAuth,async(req,res,next)=>{try{const [u]=await getPool().execute('SELECT role FROM mtr_users WHERE id=?',[req.mitrivaUser.sub]);if(u[0]?.role!=='admin')fail('Administrator access required',403,'ADMIN_REQUIRED');const q=async sql=>Number((await getPool().query(sql))[0][0].c||0);res.json({dashboard:{totalUsers:await q('SELECT COUNT(*) c FROM mtr_users WHERE deleted_at IS NULL'),activeUsers:await q("SELECT COUNT(*) c FROM mtr_users WHERE status='active' AND deleted_at IS NULL"),completeProfiles:await q('SELECT COUNT(*) c FROM mtr_user_profiles WHERE is_profile_complete=1'),openReports:await q("SELECT COUNT(*) c FROM mtr_user_reports WHERE status='open'"),activeMatches:await q("SELECT COUNT(*) c FROM mtr_matches WHERE status='active'"),totalMessages:await q('SELECT COUNT(*) c FROM mtr_messages')}})}catch(e){next(e)}});

module.exports = router;
