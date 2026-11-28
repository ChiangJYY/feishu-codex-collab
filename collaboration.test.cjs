'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {Readable}=require('node:stream');
const {DatabaseSync}=require('node:sqlite');
const {createTeacher}=require('./teacher.cjs');
const {attachRequesterAdmin,openProfileRequesterAdmin}=require('./requester-admin.cjs');
const {normalizeMessage,normalizeAction,transport}=require('./feishu.cjs');

async function fixture(t){
  const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'collab-flows-'));
  const project=path.join(tmp,'论文A');
  await fs.mkdir(project);
  const config={role:'teacher',feishu:{appId:'cli_0123456789abcdef'},groupName:'组会',ownerOpenId:'ou_owner',
    ownerTenant:'internal',groupId:'oc_group',db:path.join(tmp,'host.sqlite'),workerDb:path.join(tmp,'worker.sqlite'),
    projectRoots:[project]};
  const member='ou_writer', peer='ou_peer', bot='ou_bot';
  const admin=attachRequesterAdmin(config,tmp);
  const dms=[],cards=[],answers=[],inputs=[];
  const chat={
    dm:async(user,text)=>{dms.push({user,text});return 'om_dm'+dms.length;},
    reply:async(root,body)=>{answers.push({root,body});return 'om_reply'+answers.length;},
    reviewPrivate:async(user,card)=>{const id='om_card'+(cards.length+1);cards.push({...card,receipt:id});return {id,chat:'oc_owner'};},
    fileStream:async()=>Readable.from(['# 新稿\n结果表有所更新\n']),
    messageLocation:async()=> 'https://applink.feishu.cn/client/chat/open?openChatId=oc_group&position=7'
  };
  const teacher=createTeacher(config,chat,bot,async row=>{
    inputs.push(row);return '已查证结论 '+row.question;
  });
  t.after(async()=>{await teacher.stop();await admin.stop();await fs.rm(tmp,{recursive:true,force:true});});
  let seq=0;
  const actor=id=>({user:id,tenant:id===config.ownerOpenId?'internal':'external',senderType:'user'});
  const dm=(user,text,extra={})=>teacher.onMessage({id:'om_event'+(++seq),...actor(user),chat:'dm_'+user,chatType:'p2p',text,...extra});
  const manage=cmd=>dm(config.ownerOpenId,'/管理 '+cmd);
  const group=(user,text,extra={})=>teacher.onMessage({id:'om_event'+(++seq),...actor(user),chat:config.groupId,chatType:'group',
    rawText:'@_user_1 '+text,mentions:[{id:bot,key:'@_user_1'}],...extra});
  const click=(card,action)=>teacher.onAction({...actor(config.ownerOpenId),id:card.id,message:card.receipt,chat:'oc_owner',version:card.version,action});
  return {tmp,project,member,peer,config,teacher,dm,manage,group,click,dms,cards,inputs,answers};
}

test('registration confirms privately, annotated catalog round-trips old clients, and only the owner changes sharing',async t=>{
  const f=await fixture(t);
  await f.group(f.member,'登记 作者',{id:'om_reg'});await f.group(f.member,'登记 作者',{id:'om_reg'});
  assert.equal(f.dms.length,1);assert.match(f.dms[0].text,/等待分配项目/);
  const hint=f.config.requesterSelfHint({openId:f.member,tenant:'external'});
  await f.dm(f.peer,'/管理 追加授权 '+hint+' | 论文A | 确认');assert.match(f.dms.at(-1).text,/只有绑定/);
  await f.manage('别名 论文A | 投稿稿');
  await f.manage('追加授权 '+hint+' | 论文A | 确认');
  await f.dm(f.member,'我的项目');assert.match(f.dms.at(-1).text,/论文A（投稿稿）/);
  const store=openProfileRequesterAdmin(f.config,f.tmp);
  try{const v=store.view(),person=v.requesters.find(r=>r.hint===hint);
    assert.deepEqual(v.projects,['论文A（投稿稿）']);assert.deepEqual(person.projects,v.projects);
    store.apply({requesterId:person.id,projects:v.projects,revision:v.revision});
    assert.deepEqual(store.policy().grants[0].projects,['论文A']);
  }finally{store.close();}
  await f.group(f.member,'一共多少页',{id:'om_root'});await f.teacher.poll();
  const card=f.cards.at(-1);assert.ok(!card.actions.some(a=>a.action==='send'));assert.match(f.click(card,'send'),/不能/);
  f.click(card,'private_send');await f.teacher.poll();
  assert.equal(f.answers.length,0);assert.equal(f.dms.at(-1).user,f.member);
  await f.manage('允许发群 论文A | 确认');
  await f.group(f.member,'可公开的信息',{id:'om_public'});await f.teacher.poll();
  f.click(f.cards.at(-1),'send');await f.teacher.poll();assert.equal(f.answers[0].root,'om_public');
  await f.group(f.member,'那最新版呢',{id:'om_next',parentId:'om_reply1',rootId:'om_public'});await f.teacher.poll();
  assert.match(JSON.stringify(f.inputs.at(-1).threadContext),/可公开的信息/);
  await f.group(f.peer,'我也看看',{rootId:'om_public',parentId:'om_reply1'});await f.teacher.poll();
  assert.doesNotMatch(JSON.stringify(f.inputs.at(-1).threadContext || []),/可公开的信息/);
  await f.dm(f.config.ownerOpenId,'原帖 '+f.cards[1].id);assert.match(f.dms.at(-1).text,/position=7/);
});

test('attachment requires explicit project intake, checked identity, one private upload intent and real file receipt',async t=>{
  const f=await fixture(t);await f.group(f.member,'登记 作者');
  const hint=f.config.requesterSelfHint({openId:f.member,tenant:'external'});
  await f.manage('追加授权 '+hint+' | 论文A | 确认');
  await f.dm(f.member,'交文件 论文A');assert.match(f.dms.at(-1).text,/尚未/);
  await f.manage('开启收件 论文A | 确认');await f.dm(f.member,'交文件 论文A');assert.match(f.dms.at(-1).text,/15 分钟/);
  const event={id:'om_attachment',attachment:{key:'file_synthetic',name:'论文说明.md'}};
  await f.dm(f.peer,'',{...event,id:'om_wrong'});assert.match(f.dms.at(-1).text,/请先/);
  await f.dm(f.member,'',event);const ack=f.dms.at(-1).text;assert.match(ack,/已收件/);
  const files=await fs.readdir(path.join(f.project,'协作收件'));assert.equal(files.length,1);
  assert.equal(await fs.readFile(path.join(f.project,'协作收件',files[0]),'utf8'),'# 新稿\n结果表有所更新\n');
  await f.dm(f.member,'',event);assert.equal((await fs.readdir(path.join(f.project,'协作收件'))).length,1);
  await f.dm(f.member,'交文件 论文A');await f.manage('关闭收件 论文A | 确认');await f.dm(f.member,'',{...event,id:'om_late'});
  assert.match(f.dms.at(-1).text,/授权已变化/);
});

test('authenticated events preserve file and thread references; document append and readback use the bound document and token',async()=>{
  const base={message:{message_type:'file',message_id:'om_f',chat_type:'p2p',chat_id:'oc_p',root_id:'om_root',parent_id:'om_parent',
    content:JSON.stringify({file_name:'稿件.pdf',file_key:'file_1'})},sender:{sender_type:'user',sender_id:{open_id:'ou_writer'},tenant_key:'t'}};
  assert.deepEqual(normalizeMessage(base).attachment,{name:'稿件.pdf',key:'file_1'});
  assert.equal(normalizeMessage(base).parentId,'om_parent');assert.equal(normalizeMessage(base).rootId,'om_root');
  const action=normalizeAction({operator:{open_id:'ou_a'},context:{open_chat_id:'oc_p',open_message_id:'om_f'},action:{tag:'button',
    value:{scope:'research',action:'research_pass',id:'R1',version:2,item:1}}});assert.equal(action.item,1);assert.equal(action.scope,'research');
  const calls=[];
  const chat=transport({docx:{documentBlockChildren:{create:async req=>{calls.push(req);return {code:0,data:{children:[{block_id:'paragraph'}]}};}},
    documentBlock:{get:async req=>{calls.push(req);return {code:0,data:{block:{text:{elements:[{text_run:{content:'核定结论'}}]}}}};}}}});
  assert.deepEqual(await chat.appendProjectRecord({documentId:'docExample',text:'核定结论',token:'synthetic'}),{blockId:'paragraph'});
  assert.equal(calls[0].params.client_token,'synthetic');assert.equal(calls[0].path.document_id,'docExample');
  assert.deepEqual(await chat.readProjectRecord({documentId:'docExample',blockId:'paragraph'}),{text:'核定结论'});
});

test('guide is served from the bundled PDF and uses a cached file handle for subsequent member requests',async t=>{
  const recipients=[];let uploads=0;
  const chat=transport({im:{file:{create:async({data})=>{
    uploads++;const pieces=[];for await(const part of data.file)pieces.push(part);
    assert.equal(Buffer.concat(pieces).subarray(0,5).toString(),'%PDF-');
    return {file_key:'file_guide'};}},message:{create:async({data})=>{
    recipients.push([data.receive_id,data.msg_type,JSON.parse(data.content).file_key]);return {code:0,data:{message_id:'om_sent'}};}}}});
  await Promise.all([chat.sendGuide('ou_member','a'),chat.sendGuide('ou_peer','b')]);
  assert.equal(uploads,1);assert.deepEqual(recipients.map(r=>r.slice(1)),[['file','file_guide'],['file','file_guide']]);
});

test('a correction keeps its original requester and posts against the confirmed prior answer only after a new approval',async t=>{
  const f=await fixture(t);await f.group(f.member,'登记 作者');
  const hint=f.config.requesterSelfHint({openId:f.member,tenant:'external'});
  await f.manage('追加授权 '+hint+' | 论文A | 确认');await f.manage('允许发群 论文A | 确认');
  await f.group(f.member,'稿件页数',{id:'om_original'});await f.teacher.poll();
  const original=f.cards.at(-1);f.click(original,'send');await f.teacher.poll();
  await f.dm(f.config.ownerOpenId,'/科研 更正 '+original.id+' | 新版本是九页 | 更新了参考文献');
  await f.teacher.poll();
  const correction=f.cards.at(-1);
  assert.notEqual(correction.id,original.id);assert.equal(f.answers.length,1);
  assert.equal(f.inputs.at(-1).requesterOpenId,f.member);
  assert.ok(f.inputs.at(-1).correctionOrigin);
  f.click(correction,'send');await f.teacher.poll();
  assert.equal(f.answers.length,2);assert.equal(f.answers[1].root,'om_reply1');assert.match(f.answers[1].body,/更正先前答复/);
});

test('a member can read the same guide in Feishu when the app cannot send files',async t=>{
  const f=await fixture(t);
  await f.dm(f.member,'使用手册');assert.match(f.dms.at(-1).text,/手册 1/);
  await f.dm(f.member,'手册 2');assert.match(f.dms.at(-1).text,/复审/);
  const {guidePage}=require('./participant-guide.cjs');
  for(let i=1;i<=7;i++)assert.ok(Buffer.byteLength(guidePage(i))<16000);
});
