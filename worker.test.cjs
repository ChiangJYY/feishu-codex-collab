'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {workerStore, hubClient, writeDraft} = require('./worker.cjs');

const config = {db:':memory:',ownerOpenId:'owner',ownerTenant:'own-tenant',feishu:{appId:'own-bot'},hubUrl:'http://127.0.0.1:3764'};
const job = {id:'job-1',group:'试点群',question:'比较实验设置？'};
function setup(c=config, generate=async row => row.instruction ? '仅逐字发布的改稿。' : '私有草稿。') {
  const cards=[], notices=[], posts=[];
  let jobs=[job];
  let failApproval=false;
  const store = workerStore(c, {generate, hub:async (route,payload) => {
    if (!payload) return {jobs};
    posts.push({route,payload});
    if (failApproval) throw Error('network error');
    jobs=[];
  }, chat:{
    reviewPrivate: async (user, draft) => {
      assert.equal(user,c.ownerOpenId);
      cards.push(draft);
      return {id:'card-'+cards.length, chat:'private'};
    },
    dm: async (user,text) => {assert.equal(user,c.ownerOpenId); notices.push(text);return 'notice';}
  }});
  const action = (action, version, index, changes={}) => store.onAction({user:'owner', tenant:'own-tenant', chat:'private',
    message:'card-'+index, action, id:job.id,version, ...changes});
  const text = (id,text,changes={}) => store.onMessage({id,text,user:'owner',tenant:'own-tenant',chatType:'p2p',chat:'private',senderType:'user',...changes});
  return {store,action,text,cards,notices,posts,setFail(v){failApproval=v;}};
}

test('only owner private current card releases identical edited text, once', async t => {
  const w=setup(); t.after(()=>w.store.stop());
  await w.store.poll();
  assert.deepEqual(w.cards.map(c=>c.body),['私有草稿。']);
  assert.equal(w.posts.length,0);
  for (const bad of [{user:'other'},{tenant:'other'},{chat:'main'},{message:'other-card'},{version:2}]) w.action('send',1,1,bad);
  await w.store.poll();assert.equal(w.posts.length,0);
  w.action('edit',1,1);
  w.action('send',1,1);
  await w.store.poll();
  assert.match(w.notices[0],/改稿 job-1/);
  w.text('e0','替换 job-1 泄露',{chatType:'group'});
  w.text('e1','替换 job-1 泄露',{user:'another-user'});
  w.text('e2','替换 job-1 泄露',{senderType:'app'});
  await w.store.poll();assert.equal(w.cards.length,1);
  w.text('e3','改稿 job-1 精简一点');
  await w.store.poll();assert.deepEqual(w.cards.map(c=>c.version),[1,2]);
  w.action('send',1,1);
  await w.store.poll();
  assert.equal(w.posts.length,0);
  w.action('send',2,2);
  w.action('discard',2,2);w.action('send',2,2);
  await w.store.poll();await w.store.poll();
  assert.deepEqual(w.posts,[{route:'/v1/jobs/job-1/approve',payload:{version:2,body:w.cards[1].body}}]);
});

test('manual recovery from generation failure needs new preview and confirmation', async t=>{
  const w=setup(config,async()=>{throw Error('CLI offline');}); t.after(()=>w.store.stop());
  await w.store.poll(); assert.equal(w.cards.length,0);assert.match(w.notices[0],/替换 job-1/);
  w.text('bad','替换 job-1 <at user_id="all">所有人</at>');
  await w.store.poll();assert.equal(w.cards.length,0);
  w.text('author','替换 job-1 第一段\n\n第二段 **字面内容**');
  await w.store.poll();assert.equal(w.posts.length,0);
  assert.equal(w.cards[0].body,'第一段\n\n第二段 **字面内容**');
  w.action('edit',1,1);w.text('author','替换 job-1 第三版'); // replay of old message ID
  await w.store.poll();assert.equal(w.cards.length,1);
  w.text('end','放弃 job-1');await w.store.poll();
  assert.deepEqual(w.posts,[{route:'/v1/jobs/job-1/discard',payload:{}}]);
});

test('restart retries the persisted approved snapshot and rejects identity changes', async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'collab-db-test-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const c={...config,db:path.join(dir,'w.sqlite')};
  const w=setup(c);await w.store.poll();w.action('send',1,1);
  w.setFail(true);await assert.rejects(w.store.poll());
  await w.store.stop();
  assert.throws(()=>setup({...c,ownerOpenId:'different'}),/绑定/);
  const restored=setup(c);t.after(()=>restored.store.stop());
  await restored.store.poll();
  assert.equal(restored.cards.length,0);
  assert.deepEqual(restored.posts,w.posts);
  assert.equal((await fs.stat(c.db)).mode & 0o777,0o600);
});

test('private callbacks cannot submit after discard or while stopped', async()=>{
  const w=setup();
  await w.store.poll();w.action('discard',1,1);w.action('send',1,1);
  await w.store.poll();
  assert.deepEqual(w.posts,[{route:'/v1/jobs/job-1/discard',payload:{}}]);
  await w.store.stop();
  assert.match(w.action('send',1,1),/仅限/);
});

test('worker tokens stay on HTTPS or loopback and cross-host redirects are rejected',async()=>{
  const opt={tokenEnv:'WORKER_SECRET'}, env={WORKER_SECRET:'test-only'};
  for (const hubUrl of ['http://192.0.2.1','file:///tmp/','http://user:pass@localhost','https://host.example/x']) {
    assert.throws(()=>hubClient({...opt,hubUrl},env));
  }
  let calls=0;
  const hub=hubClient({...opt,hubUrl:'https://host.example'},env,async (url,arg)=>{
    assert.equal(url.origin,'https://host.example');assert.equal(arg.headers.Authorization,'Bearer test-only');
    assert.equal(arg.redirect,'error');calls++;
    return {ok:true,json:async()=>({jobs:[]})};
  });
  assert.deepEqual(await hub('/v1/jobs'),{jobs:[]});assert.equal(calls,1);
});

test('draft CLI receives only curated text, read-only options and no bot secret',async t=>{
  if (process.platform==='win32') {t.skip();return;}
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'collab-cli-test-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const fake=path.join(dir,'codex-fake');
  const ctx=path.join(dir,'project.txt');
  await fs.writeFile(ctx,'小样实验基线');
  await fs.writeFile(fake,`#!/usr/bin/env node
    const fs=require('node:fs');
    const args=process.argv.slice(2);
    const expected=['--ephemeral','--ignore-user-config','read-only','never','shell_tool','apps','hooks','plugins','web_search="disabled"'];
    if (!expected.every(x=>args.includes(x)) || process.env.COLLAB_TEST_SECRET || fs.readdirSync('.').length) process.exit(9);
    const input=fs.readFileSync(0,'utf8'); if (!input.includes('小样实验基线')) process.exit(8); console.log('测试正文');
  `,{mode:0o700});
  process.env.COLLAB_TEST_SECRET='simulated-secret';
  t.after(()=>delete process.env.COLLAB_TEST_SECRET);
  const cfg={contextFile:ctx,codexBin:fake};
  assert.equal(await writeDraft(cfg,{question:'实验？'}),'测试正文');
  await fs.writeFile(ctx,Buffer.alloc(32769,65));await assert.rejects(writeDraft(cfg,{question:'?'}));
});

test('existing stored preview stays unchanged across update until owner edits and confirms a new version',async t=>{
  const {DatabaseSync}=require('node:sqlite');
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'legacy-review-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const c={...config,db:path.join(dir,'worker.sqlite')};
  const old='合成正文\n\n本轮检索到的相关资料（供核对）\n[P1] 合成项目 / 合成文件.md';
  const original=setup(c,async()=>old);
  await original.store.poll();assert.equal(original.cards[0].body,old);await original.store.stop();
  const reopened=setup(c,async()=>{throw Error('unexpected implicit redraft');});
  try{
    await reopened.store.poll();assert.equal(reopened.cards.length,0);assert.equal(reopened.posts.length,0);
    const inspect=new DatabaseSync(c.db,{readOnly:true});
    try{const row=inspect.prepare('SELECT body,version,status FROM drafts WHERE id=?').get(job.id);
      assert.equal(row.body,old);assert.equal(row.version,1);assert.equal(row.status,'review');
    }finally{inspect.close();}
    reopened.action('edit',1,1);reopened.text('explicit-replacement','替换 job-1 合成正文');
    await reopened.store.poll();assert.equal(reopened.cards[0].body,'合成正文');assert.equal(reopened.cards[0].version,2);
    reopened.action('send',1,1);await reopened.store.poll();assert.equal(reopened.posts.length,0);
    reopened.action('send',2,1);await reopened.store.poll();
    assert.deepEqual(reopened.posts,[{route:'/v1/jobs/job-1/approve',payload:{version:2,body:'合成正文'}}]);
  }finally{await reopened.store.stop();}
});

test('a scoped write passes only the original asker\'s materials, and a supplied literal passes no materials',async t=>{
  if(process.platform==='win32'){t.skip();return;}
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'scoped-codex-prompt-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const one=path.join(dir,'allowed'),two=path.join(dir,'forbidden'),fixed=path.join(dir,'owner-note'),bin=path.join(dir,'local-codex');
  await fs.mkdir(one);await fs.mkdir(two);
  await fs.writeFile(path.join(one,'Qubit-Data.md'),'Qubit-Data project ALLOWED_SENTINEL');
  await fs.writeFile(path.join(two,'Qubit-Data.md'),'Qubit-Data project FORBIDDEN_SENTINEL');
  await fs.writeFile(fixed,'OWNER_EXCERPT_SENTINEL');
  await fs.writeFile(bin,`#!/usr/bin/env node
    const fs=require('node:fs'),raw=fs.readFileSync(0,'utf8'),input=JSON.parse(raw.slice(raw.indexOf('\\n')+1));
    const present=x=>raw.includes(x);
    if (present('OLD_DRAFT_SENTINEL')) process.exit(6);
    if (input.question.includes('只回复')) {
      if(Object.keys(input).join(',')!=='question') process.exit(7);
      console.log('收到');
    } else console.log(JSON.stringify(['ALLOWED_SENTINEL','FORBIDDEN_SENTINEL','OWNER_EXCERPT_SENTINEL'].map(present)));
  `,{mode:0o700});
  const owner={requesterOpenId:'ou_owner',requesterTenant:'owner-tenant'},guest={requesterOpenId:'ou_g',requesterTenant:'external'};
  const cfg={role:'teacher',feishu:{appId:'test'},ownerOpenId:owner.requesterOpenId,ownerTenant:owner.requesterTenant,
    codexBin:bin,contextFile:fixed,projectRoots:[one,two],requesterAccess:{default:'none',owner:'all',
      grants:[{openId:guest.requesterOpenId,tenant:guest.requesterTenant,projects:['allowed']}]}};
  const job={question:'请对比 Qubit-Data 资料',body:'OLD_DRAFT_SENTINEL'};
  assert.equal(await writeDraft(cfg,{...job,...owner}),'[true,true,true]');
  assert.equal(await writeDraft(cfg,{...job,...guest}),'[true,false,false]');
  assert.equal(await writeDraft(cfg,{...job,...guest,requesterTenant:'different'}),'[false,false,false]');
  assert.equal(await writeDraft(cfg,job),'[false,false,false]');
  assert.equal(await writeDraft(cfg,{...job,...owner,question:'请只回复：收到'}),'收到');
});
