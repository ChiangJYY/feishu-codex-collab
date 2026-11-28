'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {scopeForRequester,validateRequesterAccess}=require('./requester-policy.cjs');
const path=require('node:path'),os=require('node:os');
const base=path.join(os.tmpdir(),'policy-fixture');
const roots=['Alpha','Beta','Nested'].map((name,i)=>({name,path:path.join(base,...(i===2?['Alpha','Nested']:[name]))}));
const config={feishu:{appId:'app_test'},ownerOpenId:'ou_owner',ownerTenant:'t1',projectRoots:roots,contextFile:path.join(base,'Alpha','excerpt.md')};
const ask={openId:'ou_user',tenant:'t2'};
function grant(projects){return {...config,requesterAccess:{default:'none',owner:'all',grants:[{...ask,projects}]}};}

test('exact application-local owner and tenant required; defaults, malformed identities and unpaired tenant have no materials',()=>{
  for(const principal of [null,{},ask,{openId:'ou_owner'},{openId:'ou_owner',tenant:'another'},{openId:'ou_owner',tenant:' t1'}]){
    const s=scopeForRequester(config,principal);
    assert.equal(s.restricted,true);assert.equal(s.canSearch,false);assert.deepEqual(s.projectNames,[]);
    assert.deepEqual(s.config.projectRoots,[]);assert.equal(s.config.contextFile,'');
  }
  const owner=scopeForRequester(config,{openId:'ou_owner',tenant:'t1'});
  assert.equal(owner.restricted,false);assert.equal(owner.config.contextFile,config.contextFile);assert.equal(owner.projectNames.length,3);
  const unpaired=scopeForRequester({...config,ownerTenant:'pair-in-dm'},{openId:'ou_owner',tenant:'pair-in-dm'});
  assert.equal(unpaired.restricted,true);
});
test('grants match exact identity and registered names and carry subroot and excerpt boundaries; equivalent scope hash stable',()=>{
  const c=grant(['Alpha']), s=scopeForRequester(c,ask);
  assert.equal(s.restricted,true);assert.equal(s.canSearch,true);assert.deepEqual(s.projectNames,['Alpha']);
  assert.deepEqual(s.config.deniedSubroots,roots.slice(1).map(r=>r.path));
  assert.deepEqual(s.config.deniedFiles,[config.contextFile]);assert.equal(s.config.contextFile,'');
  assert.equal(s.config.requesterAccess,undefined);assert.equal(c.projectRoots.length,3);
  assert.deepEqual(scopeForRequester(c,{...ask,tenant:'t3'}).projectNames,[]);
  assert.deepEqual(scopeForRequester(c,{openId:'ou_user_other',tenant:ask.tenant}).projectNames,[]);
  assert.equal(s.fingerprint,scopeForRequester({...c,projectRoots:[...roots].reverse()},ask).fingerprint);
  assert.notEqual(s.fingerprint,scopeForRequester(grant(['Alpha','Nested']),ask).fingerprint);
  assert.notEqual(s.fingerprint,scopeForRequester({...c,contextFile:path.join(base,'other.md')},ask).fingerprint);
  assert.notEqual(s.fingerprint,scopeForRequester({...c,feishu:{appId:'other'}},ask).fingerprint);
});
test('invalid policy or ambiguous project names cannot broaden access',()=>{
  for(const c of [{...config,requesterAccess:null},{...grant([]),requesterAccess:{default:'all',owner:'all',grants:[]}},
    grant(['*']),grant(['Alpha','Alpha']),grant(['alpha']),{...config,projectRoots:[roots[0],roots[0]]},
    {...config,requesterAccess:{default:'none',owner:'all',grants:[{...ask,projects:['Alpha']},{...ask,projects:['Beta']}]}},
    {...config,requesterAccess:{default:'none',owner:'all',grants:[{openId:ask.openId,projects:['Alpha']}]}}
  ]){assert.throws(()=>validateRequesterAccess(c));assert.throws(()=>scopeForRequester(c,ask));}
  for(const c of [config,grant(['Alpha','Beta']),{...config,projectRoots:[path.join(base,'Single')],requesterAccess:undefined}])assert.doesNotThrow(()=>validateRequesterAccess(c));
});
