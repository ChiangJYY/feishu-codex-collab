'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {workerStore,writeDraft}=require('./worker.cjs');

function fixture(t,{generate,chatMethods={}}={}){
  const p={openId:'ou_student',tenant:'tenant'}, owner={user:'ou_owner',tenant:'tenant',chat:'private'};
  const job={id:'job-one',group:'组',question:'哪份是终稿？',requesterOpenId:p.openId,requesterTenant:p.tenant};
  const cards=[],posts=[],notices=[],inputs=[],writes=[];
  const live={grant:['论文'],shared:[],document:'docxTEST',delivery:{},content:'',thread:[]};
  const chat={
    async reviewPrivate(who,card){assert.equal(who,owner.user);const saved={...card,receipt:'card'+(cards.length+1)};cards.push(saved);return {id:saved.receipt,chat:owner.chat};},
    async dm(who,txt){assert.equal(who,owner.user);notices.push(txt);return 'ok';},
    async appendProjectRecord(record){writes.push(record);live.content=record.text;return {blockId:'sample_block'};},
    async readProjectRecord({blockId}){assert.equal(blockId,'sample_block');return {text:live.content};},
    ...chatMethods
  };
  const cfg={db:':memory:',feishu:{appId:'sample_app'},hubUrl:'teacher:group',ownerOpenId:owner.user,ownerTenant:owner.tenant,
    projectRoots:[{name:'论文',path:'/sample/paper'},{name:'其他',path:'/sample/other'}],
    currentRequesterAccess:()=>({default:'none',owner:'all',grants:[{...p,projects:live.grant}]}),
    currentGroupShareProjects:()=>live.shared,currentProjectDocument:name=>name==='论文'?live.document:null};
  const store=workerStore(cfg,{localRequester:true,chat,threadContext:()=>live.thread,deliveryStatus:id=>live.deliveryById?.[id] || live.delivery,
    async generate(input){inputs.push(input);return generate?generate(input):{body:'依据本次结果 [P1]',retrieval:{sources:[{ref:'P1',project:'论文',path:'submission/final.pdf',locator:'PDF 属性',version:'v1'}],
      partial:true,diagnostics:{projects:['论文'],skipped:[{project:'论文',path:'large.pdf',reason:'过大'}]}}};},
    async hub(route,payload){if(!payload)return {jobs:[job]};posts.push({route,payload});}});
  t.after(()=>store.stop());
  function click(action,card=cards.at(-1),patch={}){
    return store.onAction({...owner,action,id:card.id,version:card.version,message:card.receipt,...patch});
  }
  function dm(text,id='msg'){return store.onMessage({...owner,text,id,chatType:'p2p',senderType:'user'});}
  return {store,job,p,cards,posts,notices,inputs,writes,live,click,dm};
}
test('group exposure is checked on the card and again on release; private sends stay bound to the asker',async t=>{
  const w=fixture(t);await w.store.poll();const c=w.cards[0];
  assert(!c.actions.some(a=>a.action==='send'));assert.match(w.click('send',c),/不能发往本群/);
  assert.match(w.click('private_send',c),/确认/);await w.store.poll();
  const submitted={...w.posts[0].payload,id:w.job.id};
  assert.equal(submitted.destination,'requester');
  assert.deepEqual(w.store.publicationRoute(submitted),{kind:'private',openId:'ou_student'});
  assert(!w.store.canRecall(submitted,w.p));assert(w.store.canCorrect(submitted));
  await w.dm('我的待办');assert.match(w.notices.at(-1),/等待发送回执/);
  w.live.delivery={state:'published',sent:'om_test',destination:'requester'};await w.dm('我的待办','state2');
  assert.match(w.notices.at(-1),/已送达（提问人私聊）/);
  w.live.grant=[];assert.equal(w.store.publicationRoute(submitted),null);assert(!w.store.canCorrect(submitted));
});
test('a revoked group whitelist after approval holds publication and an original card can redraft',async t=>{
  const w=fixture(t);w.live.shared=['论文'];await w.store.poll();const c=w.cards[0];
  w.click('send');await w.store.poll();const submitted={...w.posts[0].payload,id:w.job.id};
  assert(w.store.canRecall(submitted,w.p));assert(!w.store.canRecall(submitted,{openId:'ou_stranger',tenant:'tenant'}));
  w.live.shared=[];assert.equal(w.store.publicationRoute(submitted),null);assert.match(w.click('research',c),/重新检索/);
  await w.store.poll();assert.equal(w.cards.at(-1).version,2);
  assert(!w.cards.at(-1).actions.some(a=>a.action==='send'));assert.match(w.click('send',c),/失效/);
});
test('private file selection is version-bound and never accepts another project or a traversal',async t=>{
  const w=fixture(t);await w.store.poll();const c=w.cards[0];
  await w.click('supplement_request');assert.match(w.notices.at(-1),/补证 job-one \| 论文 \|/);
  await w.click('details');assert.match(w.notices.at(-1),/large.pdf · 过大/);
  await w.dm('选文件 job-one 1 其他 | final.pdf');await w.dm('选文件 job-one 1 论文 | ../bad');
  await w.store.poll();assert.equal(w.cards.length,1);
  await w.dm('选文件 job-one 1 1');await w.store.poll();
  assert.deepEqual(w.inputs[1].selectedSource,{project:'论文',path:'submission/final.pdf',version:'v1'});
  assert.equal(w.cards.at(-1).version,2);assert.match(w.click('send',c),/失效/);
  await w.dm('选文件 job-one 2 论文 | sub/第二稿.pdf');await w.store.poll();
  assert.deepEqual(w.inputs[2].selectedSource,{project:'论文',path:'sub/第二稿.pdf'});
});
test('a lost document write receipt retries with the same token, and one failed document never blocks group publication',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const stored=new Map(),attempts=[];
  const w=fixture(t,{chatMethods:{
    async appendProjectRecord({text,token}){
      attempts.push(token);stored.set(token,text);
      if(attempts.length===1)throw Error('unknown receipt');
      return {blockId:'blockA'};
    },
    async readProjectRecord(){return {text:[...stored.values()][0]};}
  }});
  w.live.shared=['论文'];await w.store.poll();const review=w.cards[0];
  w.click('doc_preview',review);await w.store.poll();w.click('doc_confirm',w.cards[1]);
  w.click('send',review);await w.store.poll();assert.equal(w.posts.length,1);assert.equal(attempts.length,1);
  now+=4000;await w.store.poll();await w.store.poll();assert.equal(attempts.length,2);assert.equal(stored.size,1);
  assert.equal(attempts[0],attempts[1]);assert.match(w.notices.at(-1),/回读核对/);
});
test('a failed document readback never appends a second block',async t=>{
  const w=fixture(t,{chatMethods:{async readProjectRecord(){return {text:'different'};}}});
  await w.store.poll();w.click('doc_preview');await w.store.poll();w.click('doc_confirm');await w.store.poll();await w.store.poll();await w.store.poll();
  assert.equal(w.writes.length,1);assert.match(w.notices.at(-1),/待核对/);
});
test('project record uses a separate preview, stable write and block readback; rebinding cancels confirmation',async t=>{
  const w=fixture(t);await w.store.poll();const review=w.cards[0];
  w.click('doc_preview',review);await w.store.poll();const preview=w.cards[1];assert.equal(w.writes.length,0);
  assert.match(preview.authorization,/docxTEST/);assert.match(w.click('doc_confirm',review),/失效/);
  assert.match(w.click('doc_confirm',preview),/已确认/);await w.store.poll();await w.store.poll();
  assert.equal(w.writes.length,1);assert.equal(w.writes[0].text,preview.body);
  assert.match(w.notices.at(-1),/sample_block/);assert.match(w.click('doc_preview',review),/已写入/);
  w.click('research',review);await w.store.poll();w.click('doc_preview');await w.store.poll();
  const stale=w.cards.at(-1);w.live.document='replacement';assert.match(w.click('doc_confirm',stale),/变化/);
  await w.store.poll();assert.equal(w.writes.length,1);
});
test('accepted research items deduplicate, check requester permissions on confirmation and block stale versions',async t=>{
  const w=fixture(t);const item={id:'exp1',project:'论文',text:'全部实验已核验',eventId:'ev1',principal:w.p};
  assert.throws(()=>w.store.queueRecord({...item,project:'其他'}),/未授权/);
  w.store.queueRecord(item);w.store.queueRecord({...item,eventId:'ev2'});await w.store.poll();
  const first=w.cards.at(-1);assert.match(first.body,/全部实验已核验/);
  w.store.queueRecord({...item,eventId:'ev3',text:'已记录更新',revision:2});
  assert.match(w.click('doc_confirm',first),/变化/);
  await w.store.poll();const next=w.cards.at(-1);assert.equal(next.version,2);
  w.click('doc_confirm',next);w.live.grant=[];await w.store.poll();assert.equal(w.writes.length,0);
});
test('one returned supplement generates one new version and historical context is rechecked before a new preview',async t=>{
  const w=fixture(t);await w.store.poll();
  const note={jobId:w.job.id,text:'以第二稿为准',eventId:'response1'};
  assert(w.store.evidenceReceived(note));assert(w.store.evidenceReceived(note));
  w.live.thread=[{question:'上一轮的问题',body:'上一轮已公开答案',projects:['论文']}];await w.store.poll();
  assert.equal(w.cards.length,2);assert.equal(w.inputs[1].supplement,note.text);assert.deepEqual(w.inputs[1].threadContext,w.live.thread);
  assert(w.store.evidenceReceived(note));await w.store.poll();assert.equal(w.cards.length,2);assert.equal(w.posts.length,0);
});
test('correction includes the actual authorized old answer and preserves its private-only audience',async t=>{
  const w=fixture(t);await w.store.poll();w.click('private_send');await w.store.poll();
  const old={id:w.job.id,...w.posts[0].payload,state:'published',sent:'om_old',question:w.job.question,
    requesterOpenId:w.p.openId,requesterTenant:w.p.tenant};
  w.live.deliveryById={[old.id]:old,'job-correction':{corrects:old.id}};
  w.live.shared=['论文'];w.job.id='job-correction';w.job.question='请更正上次页数。';
  await w.store.poll();assert.deepEqual(w.inputs.at(-1).correctionOrigin,{question:old.question,body:old.body});
  assert(!w.cards.at(-1).actions.some(a=>a.action==='send'));assert.match(w.click('send'),/不能发往本群/);
  w.click('private_send');await w.store.poll();assert.equal(w.posts.at(-1).payload.destination,'requester');
});
test('a factual page question quotes actual PDF properties and file versions without invoking a model',async t=>{
  const search=require('./project-search.cjs'),source={ref:'P3',project:'稿件',path:'投稿/first.pdf',locator:'PDF 文档属性',version:'v1-'+'9e'.repeat(32),facts:{pageCount:11}};
  const policy={ref:'P1',project:'稿件',path:'AGENTS.md',text:'其他期刊限制10页',facts:{pageCount:10}};
  let found=[source,policy];
  t.mock.method(search,'searchProjects',async()=>({sources:found,projects:['稿件'],partial:false}));
  const config={projectRoots:['/synthetic/paper'],codexBin:'/nonexistent/sample-codex',contextFile:'/nonexistent/owner-context'};
  const ask=()=>writeDraft(config,{question:'TIM投稿论文有多少页？'});
  const body=await ask();
  assert.match(body,/11 页 \[P3\]/);assert.match(body,/投稿\/first\.pdf · PDF 文档属性 · 版本 v1-9e9e9e9e9e9e(?:\s|$)/);
  assert.doesNotMatch(body,/10 页|AGENTS|\[P1\]|(?:9e){7}/);
  found=[...found,{...source,ref:'P5',path:'第二版.pdf',facts:{pageCount:13}}];
  const multi=await ask();assert.match(multi,/候选 PDF 1 共 11 页 \[P3\]/);assert.match(multi,/候选 PDF 2 共 13 页 \[P5\]/);assert.match(multi,/核对实际使用/);
  found=[policy];const missing=await ask();assert.match(missing,/未能从对应 PDF 原文件核实/);assert.doesNotMatch(missing,/\[P|10|11|AGENTS/);
});
test('policy, combined questions, supplementary notes, context, corrections and manual revisions keep normal drafting',async t=>{
  t.mock.method(require('./project-search.cjs'),'searchProjects',async()=>({sources:[],projects:[],partial:false}));
  const cfg={projectRoots:['/synthetic/paper'],codexBin:'/nonexistent/sample-codex'};
  const base={question:'TIM投稿论文有多少页'};
  for(const change of [
    {question:'TIM 投稿要求论文多少页？'},{question:'TIM论文多少页，是否已经提交？'},
    {question:'已经提交的 TIM 论文有多少页？'},{question:'TIM论文最多能有多少页？'},
    {instruction:'请把答复改简洁'},{supplement:'作者补交了回执'}, {correctionOrigin:{body:'原答复'}},
    {threadContext:[{question:'前面是哪一份？',body:'当时的稿件'}]},
  ])await assert.rejects(writeDraft(cfg,{...base,...change}),/未找到 Codex/);
});
