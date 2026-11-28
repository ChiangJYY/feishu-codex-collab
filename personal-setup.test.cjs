'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {parseEnv}=require('node:util');
const {options,reviewConfig,inspectLocal,pairingFlow,setup,check,managePermissions}=require('./personal-setup.cjs');
const {attachRequesterAdmin}=require('./requester-admin.cjs');
const {scopeForRequester}=require('./requester-policy.cjs');
const {codexArgs}=require('./worker.cjs');
const {createTeacher}=require('./teacher.cjs');

async function temp(t){
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'personal-feishu-test-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));return dir;
}
const sampleId='cli_1234567812345678',sampleBot='ou_abc1';
const privateEvent=(text,more={})=>({senderType:'user',chatType:'p2p',user:'ou_person',tenant:'tenant_own',id:'om_1',chat:'oc_private',text,rawText:text,mentions:[],...more});
const groupEvent=(text,more={})=>privateEvent(text,{chatType:'group',chat:'oc_joint',id:'om_2',rawText:'@_user_1 '+text,mentions:[{key:'@_user_1',id:sampleBot}],...more});
const command=(line,verb)=>line.match(new RegExp('/'+verb+' [0-9a-f]{14}'))?.[0];
const good=()=>({errors:[],notes:[]});

test('self setup binds only owner-private challenge plus own genuine group mention and time-limits pending binding',async()=>{
  const logs=[];
  const flow=pairingFlow({groupName:'协作测试群'},s=>logs.push(s),async()=>sampleBot);
  flow.begin();
  const a=command(logs[0],'协作配对');
  for(const bad of [privateEvent(a,{senderType:'app'}),groupEvent(a),privateEvent('/无效'),privateEvent(a,{tenant:''})])await flow.onMessage(bad);
  assert.equal(logs.length,1);await flow.onMessage(privateEvent(a));
  const b=command(logs[1],'协作绑群');assert.ok(b);
  for(const bad of [groupEvent(b,{mentions:[]}),groupEvent(b,{mentions:[{key:'@_user_1',id:'ou_other'}]}),
    groupEvent(b,{user:'ou_other'}),groupEvent(b,{tenant:'other'}),privateEvent(b),groupEvent(b,{rawText:'@某机器人 '+b})])await flow.onMessage(bad);
  await flow.onMessage(groupEvent(b));
  assert.deepEqual(await flow.result,{ownerOpenId:'ou_person',ownerTenant:'tenant_own',groupId:'oc_joint',botOpenId:sampleBot});
  const expiry=pairingFlow({groupName:'协作测试群'},()=>{},async()=>sampleBot,Date.now,5);
  await assert.rejects(expiry.result,/超时/);
});

test('fresh personal setup records only local application credentials and exact group; resulting teacher uses chosen name end-to-end',async t=>{
  const root=await temp(t),project=path.join(root,'合成研究'),dir=path.join(root,'my-bot');
  await fs.mkdir(project);
  const opt=options(['setup',dir,'--name','合作者 A','--group-name','协作测试群','--project',project,'--app-id',sampleId]);
  const secret='synthetic-private-value';const logs=[];let callbacks,closes=0;
  await setup(opt,{preflight:good,ask:async(label,masked)=>{assert.ok(masked);return secret;},
    connectApp:async(c,h)=>{assert.equal(c.appSecret,secret);callbacks=h;return {getBotOpenId:async()=>sampleBot,close:async()=>{closes++;}};},
    announce:s=>{
      logs.push(s);
      const a=command(s,'协作配对'),b=command(s,'协作绑群');
      if(a)queueMicrotask(()=>callbacks.onMessage(privateEvent(a)));
      if(b)queueMicrotask(()=>callbacks.onMessage(groupEvent(b)));
    }
  });
  const cfg=JSON.parse(await fs.readFile(path.join(dir,'config.json'),'utf8'));
  assert.equal(cfg.role,'teacher');assert.equal(cfg.reviewerName,'合作者 A');assert.equal(cfg.groupId,'oc_joint');
  assert.deepEqual(cfg.projectRoots,[await fs.realpath(project)]);assert.equal(cfg.hubUrl,undefined);
  assert.equal(closes,1);assert.ok(!logs.join('').includes(secret));assert.ok(!JSON.stringify(cfg).includes(secret));
  const env=parseEnv(await fs.readFile(path.join(dir,'local.env'),'utf8'));
  assert.deepEqual(Object.keys(env),['FEISHU_APP_SECRET']);assert.equal(env.FEISHU_APP_SECRET,secret);
  assert.deepEqual(check(dir,good).errors,[]);
  await assert.rejects(setup(opt,{preflight:()=>{throw Error('unexpected second setup');}}),/已存在/);
  if(process.platform!=='win32')assert.equal((await fs.stat(path.join(dir,'local.env'))).mode&0o777,0o600);

  const cards=[],posts=[];
  const live=createTeacher({...cfg,db:':memory:',workerDb:':memory:'},{
    reviewPrivate:async(user,card)=>{assert.equal(user,cfg.ownerOpenId);cards.push(card);return {id:'om_review',chat:'oc_private'};},
    reply:async(id,body)=>{posts.push({id,body});return 'om_done';},
  },sampleBot,async()=> '已核对这份合成资料。');
  try{
    await live.onMessage(groupEvent('请核对样例',{user:'ou_member'}));
    await live.poll();assert.equal(cards.length,1);assert.equal(posts.length,0);
    const action={user:cfg.ownerOpenId,tenant:cfg.ownerTenant,chat:'oc_private',message:'om_review',action:'send',id:cards[0].id,version:1};
    live.onAction({...action,user:'ou_member'});await live.poll();assert.equal(posts.length,0);
    live.onAction(action);await live.poll();assert.equal(posts.length,1);
    assert.match(posts[0].body,/^合作者 A已确认\n/);
  }finally{await live.stop();}
});

test('preflight catches incompatible CLI even with a version, keeps probe output and auth out of messages/CLI environment',async t=>{
  const dir=await temp(t);
  const opt=options(['setup',path.join(dir,'cfg'),'--name','合作者 A','--group-name','群','--project',dir]);
  const cfg=reviewConfig(opt),calls=[];
  const canary='synthetic-local-secret';process.env.PERSONAL_SETUP_TEST_KEY=canary;
  t.after(()=>delete process.env.PERSONAL_SETUP_TEST_KEY);
  const expected=codexArgs().filter((v,i,a)=>i>0&&['--enable','--disable'].includes(a[i-1]));
  const runner=(bin,args,opts)=>{
    assert.equal(opts.env.PERSONAL_SETUP_TEST_KEY,undefined);calls.push(args.join(' '));
    const words={'--version':'codex-cli 9.9','--help':'--no-daemon --ask-for-approval','exec --help':'--ignore-user-config --ignore-rules --ephemeral --skip-git-repo-check',
      'features list':expected.map(x=>x+' stable false').join('\n'),'login status':canary};
    return {status:0,stdout:words[args.join(' ')]||''};
  };
  let r=inspectLocal(cfg,{run:runner,sdk:()=>{}});assert.deepEqual(r.errors,[]);
  assert.ok(!JSON.stringify(r).includes(canary));assert.ok(calls.includes('features list'));
  r=inspectLocal(cfg,{run:(bin,args,o)=>args.join(' ')==='features list'?{status:0,stdout:'shell_tool stable true'}:runner(bin,args,o),sdk:()=>{}});
  assert.match(r.errors.join(' '),/功能开关/);
  assert.throws(()=>reviewConfig({...opt,name:'越界\n署名'}),/署名/);
  assert.throws(()=>reviewConfig({...opt,projects:['relative']}),/绝对/);
});

test('abort before registration leaves no profile or secrets and releases the connection',async t=>{
  const root=await temp(t),dir=path.join(root,'new'),ac=new AbortController();let closed=false;
  const opt=options(['setup',dir,'--name','本人','--group-name','协作群','--app-id',sampleId]);
  const p=setup(opt,{preflight:good,ask:async()=> 'synthetic-private-value',signal:ac.signal,
    connectApp:async()=>({close:async()=>{closed=true;}}),announce:()=>ac.abort()});
  await assert.rejects(p,/中止/);assert.equal(closed,true);await assert.rejects(fs.stat(dir),{code:'ENOENT'});
});

test('standalone permissions serve the real asker, confirmed scopes, and safe defaults for fresh and older personal profiles',async t=>{
  for(const legacy of [false,true]){
    const dir=await temp(t);
    const roots=await Promise.all(['项目甲','项目乙','项目丙'].map(async name=>{const folder=path.join(dir,name);await fs.mkdir(folder);return folder;}));
    const config={...reviewConfig({name:'合作者',projects:roots,'group-name':'群组','app-id':sampleId}),groupId:'oc_joint',ownerOpenId:'ou_person',ownerTenant:'tenant_own'};
    if(legacy)delete config.requesterAdmin;
    await fs.writeFile(path.join(dir,'config.json'),JSON.stringify(config));
    const liveConfig={...config,db:':memory:',workerDb:':memory:'};
    const admin=attachRequesterAdmin(liveConfig,dir);
    const chat={dm:async()=>'om_registered',reviewPrivate:async()=>({chat:'oc_private',id:'om_draft'})};
    const teacher=createTeacher(liveConfig,chat,sampleBot,async()=> '合成正文');
    try{
      const p={openId:'ou_other',tenant:'org2'};
      const request=(choice)=>{
        const logs=[],responses=[...choice];
        return managePermissions(dir,{ask:async()=>{assert.ok(responses.length);return responses.shift();},announce:l=>logs.push(l)}).then(()=>logs.join('\n'));
      };
      const allowed=principal=>scopeForRequester({...liveConfig,requesterAccess:liveConfig.currentRequesterAccess()},principal).projectNames;
      assert.match(await request([]),/还没有其他提问人/);
      await teacher.onMessage(groupEvent('登记 审核员',{user:p.openId,tenant:p.tenant}));
      const hint=liveConfig.requesterSelfHint(p);assert.match(hint,/^[0-9A-F]{4}-[0-9A-F]{4}$/);
      assert.deepEqual(allowed(p),[]);
      for(const inputs of [[''],['1',''],['1','1,3','取消']])assert.match(await request(inputs),/已取消/);
      for(const inputs of [['2'],['1','1,1'],['1','0,1'],['1','-1'],['1','1,4']])await assert.rejects(request(inputs),/未保存/);
      assert.deepEqual(allowed(p),[]);
      const result=await request(['1','1，3','保存']);
      assert.ok(result.includes(hint));assert.match(result,/已保存.*项目甲、项目丙/);assert.ok(!result.includes(p.openId));
      assert.deepEqual(allowed(p),['项目甲','项目丙']);
      assert.deepEqual(allowed({...p,tenant:'org3'}),[]);
      const epoch=liveConfig.requesterEpoch(p);
      await request(['1','0','保存']);
      assert.ok(liveConfig.requesterEpoch(p)>epoch);assert.deepEqual(allowed(p),[]);
    }finally{await teacher.stop();await admin.stop();}
  }
});

test('a pre-existing static policy is consulted until explicitly migrated; revoked grants stay revoked across restarts',async t=>{
  const dir=await temp(t),p={openId:'ou_member',tenant:'org'};
  const cfg={role:'teacher',feishu:{appId:sampleId},ownerOpenId:'ou_person',ownerTenant:'tenant_own',groupId:'oc_joint',
    projectRoots:[{name:'甲',path:'/demo/a'},{name:'乙',path:'/demo/b'}],
    requesterAccess:{default:'none',owner:'all',grants:[{...p,projects:['乙']}]}};
  const file=path.join(dir,'config.json');
  await fs.writeFile(file,JSON.stringify(cfg));
  assert.equal(attachRequesterAdmin({...cfg},dir),undefined);
  assert.deepEqual(scopeForRequester(cfg,p).projectNames,['乙']);
  const logs=[];
  const wizard=answers=>managePermissions(dir,{ask:async()=>answers.shift(),announce:s=>logs.push(s)});
  await wizard(['取消']);assert.match(logs.at(-1),/取消/);
  assert.equal(attachRequesterAdmin({...cfg},dir),undefined);
  await wizard(['迁移','']); // Preserve each original grant before making any edits.
  let c={...cfg},live=attachRequesterAdmin(c,dir);
  try{
    assert.deepEqual(c.currentRequesterAccess(),cfg.requesterAccess);
    assert.equal(c.requesterSelfHint(p),'');
    await wizard(['1','0','保存']);assert.deepEqual(c.currentRequesterAccess().grants,[]);
  }finally{await live.stop();}
  c={...cfg};live=attachRequesterAdmin(c,dir);
  try{assert.deepEqual(c.currentRequesterAccess().grants,[]);}finally{await live.stop();}
  await fs.writeFile(file,JSON.stringify({...cfg,requesterAdmin:{relayUrl:'https://example.invalid/'}}));
  await assert.rejects(wizard([]),/远程权限管理端/);
});
