const assert = require('node:assert/strict');
const express = require('express');
const { once } = require('node:events');
const { createQaTrialDelegationRouter } = require('../routes/qaTrialDelegation.routes');

async function main() {
  const origin = 'https://teviq-support-ai-dashboard-git-staging-teviq-ai.vercel.app';
  const env = {
    NODE_ENV:'staging', QA_TRIAL_DELEGATION_STAGING_ENABLED:'true', PLATFORM_TEAM_STAGING_ENABLED:'true',
    SUPABASE_URL:'https://eqhuiejxacgjmgrbubgw.supabase.co',
    PRODUCTION_SUPABASE_URL:'https://production-fixture.supabase.co', ISOLATED_TEST_SUPABASE_URL:'https://eqhuiejxacgjmgrbubgw.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY:'synthetic', CLERK_SECRET_KEY:'sk_test_synthetic', ISOLATED_TEST_DASHBOARD_URL:origin
  };
  const scope = 'c02cbdf4-62bd-4255-a223-a77fa377712e';
  const actions = [];
  const identity = id => id.slice(5);
  const app = express();
  app.use(express.json(), (req,_res,next) => {
    const userId = req.get('x-test-subject') || 'user_Delegate';
    const sessionId = 'sess_' + identity(userId);
    req.auth = { userId, sessionId, sessionType:'clerk', claims: {
      sub:userId, sid:sessionId, azp:req.get('x-test-origin') || origin,
      fva:[0,req.get('x-test-stale') ? 15 : 0], iat:Math.floor(Date.now()/1000)
    } };
    next();
  });
  app.use(createQaTrialDelegationRouter({
    env,
    loadSession: async id => ({id,status:'active',userId:'user_'+identity(id)}),
    connect: () => ({ rpc: async (name,params) => {
      if (name==='platform_team_role') return { data:params.p_user_id==='user_Admin' ? 'platform_owner' : null };
      actions.push({name,params});
      return { data:name==='issue_qa_trial_delegation' ? scope : { status:'ok' } };
    } })
  }));
  const server = app.listen(0,'127.0.0.1');
  await once(server,'listening');
  const send = (path,body,headers={}) => fetch('http://127.0.0.1:'+server.address().port+path,{
    method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify(body)
  });
  const act = '/' + scope + '/actions';
  try {
    assert.equal((await send('/grants',{delegateId:'user_Delegate',reviewReference:'Founder evidence'})).status,403);
    assert.equal((await send('/grants',{delegateId:'user_Delegate',reviewReference:'Founder evidence'},{'x-test-subject':'user_Admin','x-test-stale':'1'})).status,403);
    assert.equal((await send(act,{action:'read'},{'x-test-stale':'1'})).status,403);
    assert.equal((await send(act,{action:'read'},{'x-test-origin':'https://unrelated.invalid'})).status,403);
    assert.equal(actions.length,0);
    assert.equal((await send('/grants',{delegateId:'user_Delegate',reviewReference:'Founder evidence'},{'x-test-subject':'user_Admin'})).status,201);
    assert.equal((await send(act,{action:'read'})).status,200);
    assert.equal(actions[1].name,'apply_qa_trial_delegation');
    assert.equal(actions[1].params.p_delegate,'user_Delegate');
    assert.equal(actions[1].params.p_scope,scope);
    assert.equal((await send(act,{action:'arbitrary_admin_write'})).status,400);
    env.QA_TRIAL_DELEGATION_STAGING_ENABLED='false';
    assert.equal((await send(act,{action:'read'})).status,404);
    assert.equal(actions.length,2);
    console.log('PASS staging trial delegation routes require the verified origin, fresh MFA and distinct API permissions.');
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

main().catch(error => { console.error(error); process.exitCode=1; });
