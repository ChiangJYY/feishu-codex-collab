'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {Readable} = require('node:stream');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const {Host,createRelay} = require('./host.cjs');

const names=['成员甲','成员乙'];
const config={db:':memory:',groupId:'oc_group',groupName:'试点群',organizers:['ou_host','ou_other_host'],
  workers:names.map(alias=>({alias}))};
function channel() {
  const m={cards:[],roots:[],replies:[],notices:[]};
  return Object.assign(m,{
    review:async (owner,draft,uuid)=>{const id='card-'+(m.cards.length+1);m.cards.push({owner,draft,id,uuid});return id;},
    post:async (group,body,uuid)=>{const id='root-'+(m.roots.length+1);m.roots.push({group,body,id,uuid});return id;},
    dm:async (owner,body)=>{m.notices.push({owner,body});return 'notice';},
    reply:async (root,body,uuid)=>{m.replies.push({root,body,uuid});return 'reply-'+m.replies.length;}
  });
}
const message=(id,text,type='group')=>({id,text,chatType:type,chat:type==='group'?config.groupId:'oc_owner_chat',senderType:'user',user:'ou_host'});
const act=(h,c,action,override={})=>h.onAction({id:c.draft.id,version:c.draft.version,message:c.id,action,chat:'oc_owner_chat',user:'ou_host',...override});

test('private origin and each draft require separate current confirmations; edits invalidate old cards',async t=>{
  const ch=channel(), h=new Host(config,ch);
  t.after(()=>h.db.close());
  const original=message('start','/讨论 成员甲,成员乙 初版问题','p2p');
  await h.onMessage(original);await h.onMessage(original);
  assert.equal(ch.cards.length,1);assert.equal(ch.roots.length,0);assert.equal(h.list(names[0]).length,0);
  const c1=ch.cards[0];
  for(const identity of [{user:'ou_other_host'},{chat:config.groupId},{message:'wrong-card'},{version:4}]) await act(h,c1,'send',identity);
  assert.equal(ch.roots.length,0);
  await act(h,c1,'edit');
  assert.equal(ch.notices.length,1);
  const edit=message('edit',`/改问题 ${c1.draft.id} 修改后的问题`,'p2p');
  await h.onMessage(edit);await h.onMessage(edit);
  assert.deepEqual(ch.cards.map(c=>c.draft.version),[1,2]);
  const c2=ch.cards[1];
  await act(h,c1,'send');assert.equal(ch.roots.length,0);
  await act(h,c2,'send');await act(h,c2,'send');
  assert.deepEqual(ch.roots.map(r=>[r.group,r.body]),[[config.groupId,'征询 成员甲、成员乙\n修改后的问题']]);
  const [li]=h.list(names[0]), [wang]=h.list(names[1]);
  assert.notEqual(li.id,wang.id);assert.equal(li.question,c2.draft.body);
  h.decide(names[0],li.id,'approve',{version:3,body:'已确认的意见'});
  await h.flush();
  assert.equal(ch.replies.length,1);assert.equal(ch.replies[0].body,'成员甲已确认\n已确认的意见');
  assert.equal(ch.replies[0].root,ch.roots[0].id);
  assert.deepEqual(h.list(names[1]),[wang]); // second review is still private
  h.decide(names[1],wang.id,'discard',{});await h.flush();
  assert.equal(ch.replies.length,1);
});

async function testRelay(t,server) {
  try {
    const address=await new Promise((resolve,reject)=>{
      server.once('error',reject);server.listen(0,'127.0.0.1',()=>resolve(server.address()));
    });
    t.after(()=>new Promise(resolve=>server.close(resolve)));
    t.diagnostic('transport: real HTTP on loopback');
    return async (token,route,payload)=>{
      const response=await fetch('http://127.0.0.1:'+address.port+route,{method:payload?'POST':'GET',
        headers:{authorization:'Bearer '+token},body:payload?JSON.stringify(payload):undefined});
      return {status:response.status,data:await response.json()};
    };
  } catch(err) {
    if (!['EACCES','EPERM'].includes(err.code) || process.env.COLLAB_REQUIRE_LOOPBACK==='1') throw err;
    t.diagnostic('transport: in-process HTTP request listener, loopback binding denied');
    return (token,route,payload)=>new Promise(resolve=>{
      const req=Readable.from(payload?[Buffer.from(JSON.stringify(payload))]:[]);
      Object.assign(req,{method:payload?'POST':'GET',url:route,headers:{authorization:'Bearer '+token}});
      let status;
      server.emit('request',req,{writeHead(s){status=s;},end(data){resolve({status,data:JSON.parse(data)});}});
    });
  }
}
test('relay token limits listing and decisions to each reviewer, including guessed peer job IDs',async t=>{
  const ch=channel(), h=new Host(config,ch);
  const tokenA='test-token-A', tokenB='test-token-B';
  const server=createRelay(h,[{alias:names[0],token:tokenA},{alias:names[1],token:tokenB}]);
  try{
    const request=await testRelay(t,server);
    await h.onMessage(message('thread','/讨论 成员甲,成员乙 双人问题？'));
    assert.equal((await request('wrong','/v1/jobs')).status,401);
    const a=await request(tokenA,'/v1/jobs'), b=await request(tokenB,'/v1/jobs');
    assert.equal(a.status,200);assert.equal(b.status,200);
    assert.equal(a.data.jobs.length,1);assert.equal(b.data.jobs.length,1);
    const idA=a.data.jobs[0].id,idB=b.data.jobs[0].id;
    assert.notEqual(idA,idB);
    const route=(id,decision)=>'/v1/jobs/'+id+'/'+decision;
    const body={version:1,body:'本人已经确认的正文'};
    assert.equal((await request(tokenA,route(idB,'approve'),body)).status,404);
    assert.equal((await request(tokenB,route(idA,'discard'),{})).status,404);
    assert.equal((await request(tokenA,route(idA,'approve'),body)).status,200);
    assert.equal((await request(tokenA,route(idA,'approve'),body)).status,200);
    assert.equal((await request(tokenA,route(idA,'approve'),{...body,body:'替换'})).status,409);
    assert.equal((await request(tokenB,route(idB,'discard'),{})).status,200);
    assert.equal((await request(tokenA,'/v1/jobs')).data.jobs.length,0);
    assert.equal((await request(tokenB,'/v1/jobs')).data.jobs.length,0);
    await h.flush();
    assert.equal(ch.replies.length,1);
    assert.equal(ch.replies[0].root,'thread');assert.equal(ch.replies[0].body,'成员甲已确认\n'+body.body);
  } finally {while(h.busy.size) await new Promise(r=>setImmediate(r));h.db.close();}
});

test('a lost receipt reuses the UUID after restart, conflicts never replace a published body',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'feishu-host-test-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const c={...config,db:path.join(dir,'host.sqlite')}, ch=channel(), deliveries=new Map(), attempts=[];
  ch.reply=async(root,body,uuid)=>{
    attempts.push(uuid);
    if(!deliveries.has(uuid)){ deliveries.set(uuid,body);throw Error('accepted; reply lost'); }
    return 'receipt-after-retry';
  };
  let h=new Host(c,ch,()=>1000);
  await h.onMessage(message('thread','/讨论 成员甲 同一个问题'));
  const id=h.list(names[0])[0].id, payload={version:1,body:'核定正文'};
  h.decide(names[0],id,'approve',payload);await h.flush();h.db.close();
  h=new Host(c,ch,()=>1001);
  try{
    await Promise.all([h.flush(),h.flush()]);
    assert.deepEqual(h.decide(names[0],id,'approve',payload),{status:'published'});
    assert.throws(()=>h.decide(names[0],id,'approve',{...payload,body:'其他内容'}));
    await h.flush();
    assert.equal(deliveries.size,1);assert.equal(attempts.length,2);assert.equal(attempts[0],attempts[1]);
    const row=h.db.prepare('SELECT sent FROM jobs WHERE id=?').get(id);
    assert.equal(row.sent,'receipt-after-retry');
  } finally {h.db.close();}
});

test('after expiry an ambiguous private question delivery or approved reply stays on hold',async t=>{
  let now=100;
  const ch=channel(),h=new Host(config,ch,()=>now);
  t.after(()=>h.db.close());
  let rootAttempts=0,replies=0;
  ch.post=async()=>{rootAttempts++;throw Error('unknown');};ch.reply=async()=>{replies++;throw Error('unknown');};
  await h.onMessage(message('private','/讨论 成员甲 尚未公开的问题','p2p'));
  await act(h,ch.cards[0],'send');
  await h.onMessage(message('public','/讨论 成员乙 已公开的问题'));
  const id=h.list(names[1])[0].id;
  h.decide(names[1],id,'approve',{version:1,body:'核定答复'});
  await h.flush();
  const previous=rootAttempts;
  now+=50*60*1000;
  await h.flush();await h.flush();
  assert.equal(rootAttempts,previous);assert.equal(replies,1);assert.equal(h.list(names[0]).length,0);
  assert.equal(h.topic(ch.cards[0].draft.id).status,'check_delivery');
  assert.equal(h.db.prepare('SELECT state FROM jobs WHERE id=?').get(id).state,'check_delivery');
});
