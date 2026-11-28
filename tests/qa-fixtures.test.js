'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const db=require('../src/db');
process.env.MITRIVA_QA_PROVISION='true';
process.env.MITRIVA_OWNER_PHONE='917756998787';
process.env.MITRIVA_OWNER_EMAIL='sharad.dukare6@gmail.com';
const owner='qa-owner-uuid';
const target='qa-portrait-uuid';
const fixture={id:target,legacy_user_id:7788,role:'demo',email:'mitriva.qa.pune-w01@example.invalid',status:'active'};
const ownerData={id:owner,phone_e164:'917756998787',is_phone_verified:1,auth_provider:'sms',email:null,role:'member',status:'active'};
let matchId=null, messages=[], blocks=[], interactions=[], reciprocalLiked=false;
db.getPool=()=>({
 async execute(sql, params=[]){
   if(sql.includes('FROM mtr_users WHERE legacy_user_id')) return [[fixture]];
   if(sql.includes('FROM mtr_users WHERE id=? AND status=?')) return [params[0]===owner?[ownerData]:[]];
   if(sql.includes('FROM mtr_users WHERE id=? AND deleted_at')) return [[params[0]===target?fixture:ownerData]];
   if(sql.includes('FROM mtr_subscriptions WHERE user_id')) return [[{plan_code:'lifetime',status:'active',within_paid_period:1}]];
   if(sql.includes('FROM mtr_daily_entitlement_usage')) return [[]];
   if(sql.includes('FROM mtr_user_interactions WHERE actor_user_id')) return [reciprocalLiked?[{id:'incoming-like',action:'like'}]:[]];
   if(sql.includes('SELECT id,status FROM mtr_matches')) return [[...(matchId?[{id:matchId,status:'active'}]:[])]];
   if(sql.includes('INSERT INTO mtr_matches')) {matchId=params[0];return [{affectedRows:1}];}
   if(sql.includes("SELECT * FROM mtr_matches WHERE id=?")) return [[{id:matchId,status:'active',user_one_id:owner,user_two_id:target}]];
   if(sql.includes('INSERT INTO mtr_messages')){messages.push({sender:params[1],text:params[2]});return [{insertId:messages.length}];}
   if(sql.includes('INSERT IGNORE INTO mtr_user_blocks')) {blocks.push(params);return [{affectedRows:1}];}
   if(sql.includes('INSERT INTO mtr_user_interactions')) {interactions.push(params);return [{affectedRows:1}];}
   return [{affectedRows:1}];
 }
});
const router=require('../src/routes/mitriva');
function handle(method,path){
 const layer=router.stack.find(l=>l.route?.path===path&&l.route.methods[method]);
 assert.ok(layer,method+' '+path);
 return layer.route.stack.at(-1).handle;
}
async function invoke(method,path,{body={},userId=owner,params={}}={}){
 const result={data:null,error:null};
 await handle(method,path)({body,params,mitrivaUser:{sub:userId}},{
   json(x){result.data=x;}
 },error=>{result.error=error;});
 return result;
}
test('QA like alone does not create a match; reciprocal like does',async()=>{
 const oneWay=await invoke('post','/interactions',{body:{targetUserId:7788,action:'like'}});
 assert.equal(oneWay.error,null);
 assert.equal(oneWay.data?.matched,false);
 assert.equal(oneWay.data?.matchId,null);
 assert.equal(matchId,null);
 assert.equal(interactions.length,1);
 reciprocalLiked=true;
 const mutual=await invoke('post','/interactions',{body:{targetUserId:7788,action:'like'}});
 assert.equal(mutual.error,null);
 assert.equal(mutual.data?.matched,true);
 assert.ok(mutual.data?.matchId);
 assert.ok(matchId);
 const duplicate=await invoke('post','/interactions',{body:{targetUserId:7788,action:'like'}});
 assert.equal(duplicate.data?.matched,false,'Already matched profiles must not repeat the popup');
 const denied=await invoke('post','/interactions',{body:{targetUserId:7788,action:'like'},userId:'not-owner'});
 assert.equal(denied.error?.status,403);
});
test('Simple automated QA chat replies hi to hi, scoped to match',async()=>{
 assert.ok(matchId);
 const res=await invoke('post','/matches/:id/messages',{params:{id:matchId},body:{text:'hi'}});
 assert.equal(res.error,null);
 assert.match(res.data?.autoReply?.text||'',/^Hi!/);
 assert.match(res.data?.autoReply?.text||'',/automated/i);
 assert.equal(messages.length,2);
 assert.equal(messages[1].sender,target);
});
test('Pass and block work for owner QA fixtures',async()=>{
 const pass=await invoke('post','/interactions',{body:{targetUserId:7788,action:'pass'}});
 assert.equal(pass.error,null);
 const block=await invoke('post','/blocks',{body:{targetUserId:7788}});
 assert.equal(block.error,null);
 assert.equal(block.data?.success,true);
 assert.equal(blocks.length,1);
});

