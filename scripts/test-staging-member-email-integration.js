// Uses isolated staging PostgREST, but simulates Clerk lookup and email transport.
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { randomBytes, randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { createClient } = require('@supabase/supabase-js');
const { parse } = require('dotenv');
const express = require('express');
const { Webhook } = require('standardwebhooks');
const { isBillingTestDatabaseConfigured } = require('../config/env');
const { createBillingEmailWebhook } = require('../routes/billingEmailWebhook.routes');
const { createWorkspaceMemberEmailWorker, MEMBER_EMAIL_SUBJECT, MEMBER_EMAIL_EVENT_TAG } =
  require('../services/workspaceMemberEmail.service');
const { ALERT_FROM } = require('../services/walletAlertEmail.service');
const { checkStagingEmailDelivery } = require('./check-staging-email-delivery');

const env = parse(readFileSync(join(__dirname, '../.env.staging')));
if (!isBillingTestDatabaseConfigured(env)
    || new URL(env.SUPABASE_URL).origin !== 'https://eqhuiejxacgjmgrbubgw.supabase.co') {
  throw new Error('Staging identity guard failed');
}
const ref = new URL(env.ISOLATED_TEST_SUPABASE_URL).hostname.split('.')[0];
const db = new URL(env.DATABASE_URL);
const username = decodeURIComponent(db.username);
const direct = db.hostname === `db.${ref}.supabase.co`;
const pooler = db.hostname.endsWith('.pooler.supabase.com') && username.endsWith(`.${ref}`);
if (!['postgres:', 'postgresql:'].includes(db.protocol) || (!direct && !pooler)) {
  throw new Error('Database URL does not match staging project');
}

const brand = 'qa-member-email-'+randomUUID();
const userId = 'user_'+randomUUID().replaceAll('-','');
const audit = randomUUID();
const provider = randomUUID();
const expiredInvitation = randomUUID();
const expiredTransfer = randomUUID();
const capacitySubscription = randomUUID();
const transferCounterparty = 'user_'+randomUUID().replaceAll('-','');
const webhookId = 'msg_'+randomUUID();
const lostSend = randomUUID();
const conflictingSend = randomUUID();
const recipient = 'delivered+member-qa@resend.dev';
const webhookSecret = 'whsec_'+randomBytes(32).toString('base64');
const caller = createClient(env.SUPABASE_URL,env.SUPABASE_SERVICE_ROLE_KEY,{
  global:{ fetch:(url,options)=>fetch(url,{...options,signal:AbortSignal.timeout(8000)}) }
});
const app = express();
app.use('/email', createBillingEmailWebhook({env:{...env,NODE_ENV:'staging',BILLING_TEST_ENABLED:'true',
  WORKSPACE_MEMBER_EMAIL_STAGING_TO:'bounced+rotated-member@resend.dev',
  BILLING_ALERT_RESEND_WEBHOOK_SECRET:webhookSecret},getDb:()=>caller}));
const signer = new Webhook(webhookSecret);
let seeded = false;

function sql(statement) {
  const result=spawnSync('psql',['-X','-w','-qAt','-v','ON_ERROR_STOP=1'],{
    input:"begin; set local statement_timeout='12s';\n"+statement+"\ncommit;",
    env:{...process.env,PGHOST:db.hostname,PGPORT:db.port||'5432',PGUSER:decodeURIComponent(db.username),
      PGPASSWORD:decodeURIComponent(db.password),PGDATABASE:db.pathname.slice(1),PGSSLMODE:'require',PGCONNECT_TIMEOUT:'10'},
    encoding:'utf8',timeout:30000
  });
  if(result.status!==0) throw Error((result.stderr||'SQL did not complete').replaceAll(decodeURIComponent(db.password),'[redacted]').split('\n')[0]);
  return result.stdout.trim();
}

async function rpc(name,args) {
  const {data,error}=await caller.rpc(name,args);
  if(error) throw Error(name+' failed: '+error.code);
  return data;
}

async function main() {
  const server=app.listen(0,'127.0.0.1');
  await once(server,'listening');
  async function callback(type, { id = webhookId, eventId = audit, to = recipient, providerId = provider } = {}) {
    const date=new Date();
    const body=JSON.stringify({type,created_at:date.toISOString(),data:{
      email_id:providerId,from:ALERT_FROM,to:[to],subject:MEMBER_EMAIL_SUBJECT,tags:{[MEMBER_EMAIL_EVENT_TAG]:eventId}
    }});
    const response=await fetch('http://127.0.0.1:'+server.address().port+'/email',{
      method:'POST',body,signal:AbortSignal.timeout(10000),headers:{'content-type':'application/json',
        'svix-id':id,'svix-timestamp':String(Math.floor(date.getTime()/1000)),'svix-signature':signer.sign(id,date,body)}
    });
    return {status:response.status,date,body};
  }
  async function repeat({date,body}) {
    return (await fetch('http://127.0.0.1:'+server.address().port+'/email',{
      method:'POST',body,signal:AbortSignal.timeout(10000),headers:{'content-type':'application/json',
        'svix-id':webhookId,'svix-timestamp':String(Math.floor(date.getTime()/1000)),
        'svix-signature':signer.sign(webhookId,date,body)}
    })).status;
  }
  const args={p_brand:brand,p_event:audit};
  const events=[];
  let serviceError;
  const options={
    db:{rpc:async (name, params)=>{
      const result=await caller.rpc(name,params);
      if(result.error) serviceError=new Error(name+' failed: '+result.error.code);
      return result;
    }},config:{brand,recipient,userId,key:'mock-only'},
    clerk:{users:{getUser:async id=>({id,primaryEmailAddressId:'qa',
      emailAddresses:[{id:'qa',emailAddress:recipient,verification:{status:'verified'}}]})}},
    report:message=>{throw serviceError || Error(message);}
  };
  const fixtureWorker = send => createWorkspaceMemberEmailWorker({
    ...options,
    async send(message) {
      try { return await send(message); }
      catch (error) { serviceError=error; throw error; }
    }
  });
  try {
    sql(`
      insert into public.brands(id,brand_name,brand_category,support_language,is_active)
      values ('${brand}','QA Member Email Pipeline','fashion','English',true);
      insert into public.workspace_team_member_audit
        (id,brand_id,actor_user_id,member_user_id,previous_status,new_status,occurred_at)
      values ('${audit}','${brand}','system:billing_seat_reconciliation','${userId}','active','suspended',now());
    `);
    seeded=true;
    const first=fixtureWorker(async message=>{
      events.push(message.idempotencyKey);
      assert.deepEqual(message.body.to,[recipient]);
      assert.deepEqual(message.body.tags,[{name:MEMBER_EMAIL_EVENT_TAG,value:audit}]);
      assert.match(message.body.text,/suspended after the plan changed/);
      const contender=await rpc('claim_workspace_member_email',{p_brand:brand,p_recipient:userId,p_lease:randomUUID()});
      assert.equal(contender,null);
      return {status:'queued'};
    });
    await first.drain();
    assert.deepEqual(await rpc('workspace_member_email_delivery_review',args),{
      eventId:audit,state:'queued',attempts:1,deliveryStatus:null,deliveryAt:null
    });
    sql(`update public.workspace_member_email_outbox set next_attempt_at=now()-interval '1 second' where event_id='${audit}';`);
    const second=fixtureWorker(async message=>{
      events.push(message.idempotencyKey);
      const badRecipient='bounced+wrong-member@resend.dev';
      const incorrectRecipient=await callback('email.bounced',{id:'msg_'+randomUUID(),to:badRecipient});
      const incorrectEvent=await callback('email.bounced',{id:'msg_'+randomUUID(),eventId:randomUUID()});
      assert.equal(incorrectRecipient.status,200);
      assert.equal(incorrectEvent.status,200);
      assert.equal(sql(`select count(*) from public.workspace_member_email_delivery_events where provider_email_id='${provider}';`),'0');
      const evidence=await callback('email.delivered');
      assert.equal(evidence.status,200);
      assert.equal(await repeat(evidence),200);
      assert.equal(await (await callback('email.bounced')).status,409);
      assert.equal(await rpc('claim_workspace_member_email',{p_brand:brand,p_recipient:userId,p_lease:randomUUID()}),null);
      assert.equal((await rpc('workspace_member_email_delivery_review',args)).state,'queued');
      assert.equal((await rpc('workspace_member_email_delivery_review',args)).deliveryStatus,null);
      return {status:'accepted',providerId:provider};
    });
    await second.drain();
    const review=await rpc('workspace_member_email_delivery_review',args);
    assert.equal(review.state,'accepted');
    assert.equal(review.attempts,2);
    assert.equal(review.deliveryStatus,'delivered');
    assert.deepEqual(await checkStagingEmailDelivery({env,kind:'member',brandId:brand,eventId:audit,expected:'delivered'}),
      {kind:'member',...review});
    assert.equal(await rpc('workspace_member_email_delivery_review',{p_brand:brand+'-foreign',p_event:audit}),null);
    assert.equal(await rpc('claim_workspace_member_email',{p_brand:brand,p_recipient:userId,p_lease:randomUUID()}),null);
    assert.deepEqual(events,Array(2).fill('teviq-staging-team-activity/'+audit));
    console.log('PASS real isolated PostgREST: fenced claims, uncertain retry, identical idempotency key, signed early webhook after recipient rotation, replay and exact scoped delivery evidence.');

    sql(`insert into public.workspace_team_member_audit
      (id,brand_id,actor_user_id,member_user_id,previous_status,new_status,occurred_at)
      values ('${lostSend}','${brand}','${userId}','${userId}','active','suspended',now()),
        ('${conflictingSend}','${brand}','${userId}','${userId}','active','suspended',now());`);
    const unknownAcceptance = fixtureWorker(async message => {
      const eventId = message.body.tags[0].value;
      assert.ok([lostSend,conflictingSend].includes(eventId));
      if (eventId === conflictingSend) {
        assert.equal((await callback('email.bounced',{id:'msg_'+randomUUID(),eventId,providerId:randomUUID()})).status,200);
        assert.equal((await callback('email.delivered',{id:'msg_'+randomUUID(),eventId,providerId:randomUUID()})).status,200);
      }
      return {status:'queued'};
    });
    await unknownAcceptance.drain();
    const lostSendArgs={p_brand:brand,p_event:lostSend};
    const conflictArgs={p_brand:brand,p_event:conflictingSend};
    assert.equal((await rpc('workspace_member_email_delivery_review',lostSendArgs)).state,'queued');
    const recoveredProvider = randomUUID();
    assert.equal((await callback('email.delivery_delayed',{id:'msg_'+randomUUID(),eventId:lostSend,providerId:recoveredProvider})).status,200);
    assert.equal((await callback('email.bounced',{id:'msg_'+randomUUID(),eventId:lostSend,providerId:recoveredProvider})).status,200);
    assert.equal(await rpc('claim_workspace_member_email',{p_brand:brand+'-foreign',p_recipient:userId,p_lease:randomUUID()}),null);
    assert.equal((await rpc('workspace_member_email_delivery_review',lostSendArgs)).state,'queued');
    let resumedSends=0;
    const resumed=fixtureWorker(async ()=>{resumedSends++;throw Error('A provider receipt must prevent resending.');});
    await resumed.drain();
    const recovered=await rpc('workspace_member_email_delivery_review',lostSendArgs);
    assert.equal(recovered.state,'accepted');
    assert.equal(recovered.attempts,1);
    assert.equal(recovered.deliveryStatus,'bounced');
    assert.deepEqual(await checkStagingEmailDelivery({env,kind:'member',brandId:brand,eventId:lostSend,expected:'bounced'}),
      {kind:'member',...recovered});
    const conflict=await rpc('workspace_member_email_delivery_review',conflictArgs);
    assert.equal(conflict.state,'needs_review');
    assert.equal(conflict.attempts,1);
    assert.equal(conflict.deliveryStatus,null);
    await resumed.drain();
    assert.equal(resumedSends,0);
    console.log('PASS isolated signed delivery recovers a lost acceptance, quarantines conflicting receipts and never resends.');

    sql(`
      insert into public.workspace_team_invitations
        (id,brand_id,inviter_user_id,email,role,token_hash,created_at,expires_at)
      values ('${expiredInvitation}','${brand}','${userId}','expiry-target@example.invalid','agent',
        '${randomBytes(32).toString('hex')}',now()-interval '49 hours',now()-interval '1 hour');
      insert into public.workspace_ownership_transfer_requests
        (id,brand_id,owner_user_id,recipient_user_id,created_at,expires_at)
      values ('${expiredTransfer}','${brand}','${transferCounterparty}','${userId}',
        now()-interval '25 hours',now()-interval '1 hour');
    `);
    const expiryNotices = [];
    const expiryWorker = fixtureWorker(async message=>{
      assert.deepEqual(message.body.to,[recipient]);
      assert.ok(!message.body.text.includes('expiry-target@example.invalid'));
      expiryNotices.push(message.body.text.split('\n')[0]);
      return {status:'accepted',providerId:randomUUID()};
    });
    await expiryWorker.drain();
    await expiryWorker.drain();
    assert.deepEqual(expiryNotices.sort(),[
      'A workspace ownership transfer involving you expired.',
      'One of your Teviq workspace invitations expired.'
    ]);
    assert.equal(sql(`
      select count(*) from public.workspace_member_email_outbox where brand_id='${brand}' and state='accepted'
        and recipient_user_id='${userId}'
        and (invitation_id='${expiredInvitation}' or transfer_id='${expiredTransfer}');
    `),'2');
    console.log('PASS real isolated PostgREST: expiry discovery, participant-only delivery, terminal copy and worker replay.');

    sql(`
      insert into public.client_workspace_owners(owner_user_id,brand_id,provisioned_by_user_id)
      values ('${userId}','${brand}','${brand}-provisioner');
      insert into public.billing_subscriptions(id,brand_id,owner_user_id,plan_version,provider_plan_id,amount_paise,
        currency,features,max_calls_per_day,max_tokens_per_day,consent_version,paid_until,access_started_at)
      values ('${capacitySubscription}','${brand}','${userId}','starter-test-v1','fixture',99900,
        'INR','["widget"]',30,30000,'fixture',now()+interval '1 day',now()-interval '40 days');
      insert into public.ai_usage_cycles(id,brand_id,subscription_id,period_start,period_end,cycle_kind,included_allowance)
      select gen_random_uuid(),brand_id,id,now()-interval '29 days',paid_until,'paid',1000000
      from public.billing_subscriptions where id='${capacitySubscription}';
    `);
    const reservations = await Promise.all([1,2,3].map(index => caller.rpc('reserve_workspace_team_invitation', {
      p_brand_id:brand,p_actor:userId,p_email:'capacity-'+index+'@example.invalid',p_role:'agent',
      p_token_hash:randomBytes(32).toString('hex')
    })));
    assert.equal(reservations.filter(result=>result.data && !result.error).length,2);
    assert.deepEqual(reservations.filter(result=>result.error).map(result=>result.error.message),['team_seat_limit_reached']);
    const capacity = sql(`select id from public.workspace_team_capacity_notices where brand_id='${brand}';`);
    assert.match(capacity,/^[a-f0-9-]{36}$/);
    const capacityProvider = randomUUID();
    const notices = [];
    const capacityWorker = fixtureWorker(async message=>{
      assert.deepEqual(message.body.to,[recipient]);
      assert.match(message.body.text,/All team seats in your workspace are occupied or reserved/);
      notices.push(message.idempotencyKey);
      return {status:'accepted',providerId:capacityProvider};
    });
    await capacityWorker.drain();
    await capacityWorker.drain();
    assert.deepEqual(notices,['teviq-staging-team-activity/'+capacity]);
    const capacityReview = await rpc('workspace_member_email_delivery_review',{p_brand:brand,p_event:capacity});
    assert.equal(capacityReview.state,'accepted');
    assert.equal(capacityReview.deliveryStatus,null);
    assert.equal(await rpc('workspace_member_email_delivery_review',{p_brand:brand+'-foreign',p_event:capacity}),null);
    console.log('PASS real isolated PostgREST: competing seat claims, one owner capacity notice and one fenced mocked transport acceptance.');

  } finally {
    try {
      if(seeded){
        const remaining=sql(`
          delete from public.workspace_member_email_delivery_events where webhook_id='${webhookId}' and provider_email_id='${provider}';
          delete from public.workspace_team_member_audit where id in ('${audit}','${lostSend}','${conflictingSend}') and brand_id='${brand}';
          delete from public.workspace_team_invitations where brand_id='${brand}';
          delete from public.workspace_ownership_transfer_requests where id='${expiredTransfer}' and brand_id='${brand}';
          delete from public.ai_usage_cycles where brand_id='${brand}' and subscription_id='${capacitySubscription}';
          delete from public.billing_subscriptions where id='${capacitySubscription}' and brand_id='${brand}';
          delete from public.client_workspace_owners where brand_id='${brand}' and owner_user_id='${userId}';
          delete from public.brands where id='${brand}';
          select
            (select count(*) from public.workspace_member_email_outbox where brand_id='${brand}')
            + (select count(*) from public.workspace_member_email_delivery_events
               where webhook_id='${webhookId}' or outbox_event_id in ('${audit}','${lostSend}','${conflictingSend}'))
            + (select count(*) from public.brands where id='${brand}');
        `);
        assert.equal(remaining,'0');
        console.log('Removed synthetic staging fixture and webhook evidence.');
      }
    } finally {
      server.closeAllConnections();
      await new Promise(resolve=>server.close(resolve));
    }
  }
}
main().catch(error=>{console.error(error.message);process.exitCode=1;});
