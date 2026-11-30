'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createHash } = require('node:crypto');
const {Host,createRelay} = require('./host.cjs');
const {workerStore} = require('./worker.cjs');
const {projectCollaboration}=require('./project-collaboration.cjs');
const {createFileInbox}=require('./collaboration-files.cjs');
const {createResearch}=require('./research.cjs');

function validReviewerName(name) {
  return typeof name === 'string' && name.trim() === name &&
    /^[\p{L}\p{N}][\p{L}\p{M}\p{N} _·-]{0,39}$/u.test(name);
}

function groupQuestion(m, botId) {
  // Trust only the Feishu mentions array and its embedded placeholder in the
  // original text. Typing the bot's display name is not an actual mention.
  const mentions = new Map();
  for (const mention of m.mentions || []) {
    if (/^@_user_\d+$/.test(mention.key) && mention.id) mentions.set(mention.key, mention);
  }
  let invoked = false;
  if (typeof m.rawText !== 'string') return;
  const question = m.rawText.replace(/@_user_\d+/g, key => {
    const mention = mentions.get(key);
    if (mention?.id === botId) { invoked = true; return ''; }
    return mention?.name ? '@' + mention.name : key;
  }).trim();
  if (invoked && question && question.length <= 1800 && !question.includes('\0')) return question;
}

function createTeacher(config, chat, botId, generate) {
  if (!botId || !config.groupId || !config.groupName || !config.db || !config.workerDb) throw Error('请填写群和状态数据库配置');
  if (config.reviewerName !== undefined && !validReviewerName(config.reviewerName)) {
    throw Error('请将 reviewerName 填为本人的姓名或代号（最多 40 个字符）');
  }
  if (config.db !== ':memory:' && config.workerDb !== ':memory:' && path.resolve(config.db) === path.resolve(config.workerDb)) {
    throw Error('请为讨论与私人审稿分别指定状态数据库');
  }
  if (config.db !== ':memory:') {
    fs.mkdirSync(path.dirname(config.db), {recursive:true,mode:0o700});
    fs.closeSync(fs.openSync(config.db,'a',0o600));
    fs.chmodSync(config.db,0o600);
  }
  const host = new Host({...config, organizers:[config.ownerOpenId],workers:[]}, chat);
  let worker, reviewer, research, settings, inbox, tasks;
  const pending=new Set();
  function track(operation){
    if (!operation || typeof operation.then!=='function')return operation;
    pending.add(operation);operation.then(()=>pending.delete(operation),()=>pending.delete(operation));return operation;
  }
  try {
    host.db.exec('CREATE TABLE IF NOT EXISTS teacher_binding(id INTEGER PRIMARY KEY CHECK(id=1),identity TEXT NOT NULL)');
    host.db.exec('CREATE TABLE IF NOT EXISTS private_code_requests(event TEXT PRIMARY KEY)');
    const binding = JSON.stringify([config.feishu.appId, config.ownerOpenId, config.ownerTenant, config.groupId]);
    host.db.prepare('INSERT OR IGNORE INTO teacher_binding VALUES(1,?)').run(binding);
    if (host.db.prepare('SELECT identity FROM teacher_binding WHERE id=1').get().identity !== binding) {
      throw Error('该讨论数据库已绑定其他群或账号');
    }
    if (config.ownerExecutionProjects?.length) tasks=require('./owner-tasks.cjs').ownerTasks(config,host.db,chat);
    reviewer = config.reviewerName ??
      host.db.prepare('SELECT alias FROM jobs ORDER BY rowid DESC LIMIT 1').get()?.alias ?? '本人';
    host.c.workers = [{alias:reviewer}];
    // This database serves only this bound reviewer. A name edit applies to
    // new questions; outstanding jobs keep the signature they started with.
    const previousNames = host.db.prepare("SELECT DISTINCT alias FROM jobs WHERE state='open' AND alias!=?").all(reviewer);
    const names = [reviewer, ...previousNames.map(row => row.alias)];
    settings=projectCollaboration(config,host.db);
    inbox=createFileInbox(config,host.db,chat,settings);
    worker = workerStore({...config,
      currentGroupShareProjects:settings.sharing,currentProjectDocument:settings.document,currentProjectDocumentUrl:settings.documentUrl, db:config.workerDb, hubUrl:'teacher:' + config.groupId}, {
      chat, generate, localRequester:true,
      deliveryStatus:id=>host.jobInfo(id),
      correctionContext:id=>{
        const previous=host.jobInfo(id)?.corrects;
        if(!previous)return;
        const original=host.published(previous);
        if(!original || !worker.canCorrect(original))return null;
        const draft=worker.draftContext(previous);
        return {id:original.id,version:original.version,question:original.question,body:original.body,
          destination:original.destination,projects:draft.projects,privateContext:!!draft.privateContext};
      },
      threadContext:id=>host.threadContext(id,(job,principal)=>worker.canRecall(job,principal)),
      hub:async (url, payload) => {
        if (url==='/v1/jobs' && payload===undefined) return {jobs:names.flatMap(name => host.listLocal(name))};
        const match = /^\/v1\/jobs\/([\da-f-]{36})\/(approve|discard)$/.exec(url);
        if (!match || !payload) throw Error('未知的本地审稿操作');
        const original = host.db.prepare('SELECT alias FROM jobs WHERE id=?').get(match[1]);
        return host.decide(original?.alias ?? reviewer,match[1],match[2],payload,true);
      }
    });
    host.publicationRoute=job=>worker.publicationRoute(job);
    research=createResearch(config,{db:host.db,chat,scope:settings.scope,resolveMember:settings.resolveMember,
      published:id=>{const job=host.published(id);return job && worker.canCorrect(job)?job:undefined;},
      beginCorrection:spec=>{if(!worker.canCorrect(host.published(spec.jobId)))throw Error('原答复授权已变化，请重新核对依据。');
        return host.beginCorrection(spec,reviewer);},
      queueRecord:spec=>worker.queueRecord(spec),
      discussionHistory:(m,project)=>host.discussionHistory(m,(job,p)=>{
        if(!worker.canRecall(job,p))return;
        const names=worker.draftContext(job.id)?.projects;
        return names?.length===1 ? names[0] : undefined;
      },project),
      draftContext:id=>worker.draftContext(id),evidenceReceived:input=>worker.evidenceReceived(input)});
  } catch (error) {host.db.close();throw error;}
  let stopped=false, sync;
  async function poll() {
    if (!stopped && tasks) void tasks.poll()?.catch(()=>console.error('本人项目任务的回执将在下轮重试。'));
    if (stopped || sync) return sync;
    sync=(async()=>{
      await worker.poll();
      if (!stopped) await host.flush();
      if (!stopped) await research.poll();
    })();
    try {await sync;} finally {sync=undefined;}
  }
  function sendOnce(m,kind,body,deliver=uuid=>chat.dm(m.user,body,uuid)) {
    const uuid=createHash('sha256').update(JSON.stringify([kind,config.feishu.appId,m.tenant,m.user,m.id])).digest('hex').slice(0,40);
    if(host.db.prepare('SELECT 1 FROM private_code_requests WHERE event=?').get(uuid))return;
    // Persist intent before the network call; a known failure may be retried with the same UUID.
    host.db.prepare('INSERT INTO private_code_requests(event) VALUES(?)').run(uuid);
    return Promise.resolve().then(()=>deliver(uuid)).catch(error=>{
      host.db.prepare('DELETE FROM private_code_requests WHERE event=?').run(uuid);
      throw error;
    });
  }
  function handleMessage(m) {
    if (stopped || m.senderType !== 'user' || !m.user || m.user === botId || !m.id) return;
    const principal={openId:m.user,tenant:m.tenant};
    const group=m.chatType==='group' && m.chat===config.groupId;
    if (!group && m.chatType!=='p2p')return;
    const question=group?groupQuestion(m,botId):m.text?.trim();
    if (group){
      if(!question || question==='核验码')return;
      if(tasks?.enqueue(m,question))return;
      if(/^\/管理(?:\s|$)/u.test(question))return sendOnce(m,'private-admin','项目管理请在审核人本人与机器人的私聊中操作。');
      const registration=/^登记(?:\s+(.+))?$/u.exec(question);
      const label=registration?.[1]?.trim();
      if(m.tenant)settings.register(principal,validReviewerName(label)?label:undefined);
      if(registration)return m.tenant && sendOnce(m,'registration',settings.memberInfo(principal));
    } else {
      if (!m.chat || !m.tenant)return;
      if (m.attachment)return inbox.receive(m).then(body=>sendOnce(m,'file',body));
      if(question==='核验码'){
        const hint=settings.hint(principal);
        return sendOnce(m,'self-code',hint?'你的核验码是 '+hint:'请先在目标群中 @ 本机器人并发送「登记 你的称呼」，再回到这里发送「核验码」。');
      }
      const locate=/^原帖\s+([a-zA-Z0-9_-]+)$/u.exec(question);
      if(locate && settings.owner(principal)){
        const info=host.jobInfo(locate[1]);
        if(!info?.root)return sendOnce(m,'locate','找不到这条群提问，请从「我的待办」复制编号。');
        return Promise.resolve().then(()=>chat.messageLocation(info.root)).catch(()=>undefined).then(link=>
          sendOnce(m,'locate',(link || 'https://applink.feishu.cn/client/chat/open?openChatId='+encodeURIComponent(info.groupId))+'\n原问题：'+info.question.slice(0,750)));
      }
      if(question==='我的项目' || question==='登记状态')return sendOnce(m,'status',settings.memberInfo(principal));
      if(question?.startsWith('交文件 '))return sendOnce(m,'plan',inbox.plan(m,question.slice(4).trim()));
      if(/^\/管理(?:\s|$)/u.test(question)){
        if(!settings.owner(principal))return sendOnce(m,'admin-denied','只有绑定的审核人可以管理项目。');
        let result=host.db.prepare('SELECT response FROM collaboration_commands WHERE event=?').get(m.id);
        if(!result){
          host.db.prepare('INSERT INTO collaboration_commands(event) VALUES(?)').run(m.id);
          let response;
          try{response=settings.manage(question);}catch(error){response=error.message;}
          host.db.prepare('UPDATE collaboration_commands SET response=? WHERE event=?').run(response,m.id);
          result={response};
        }
        return sendOnce(m,'admin',result.response || '此操作已受理，请查看项目列表核对。');
      }
    }
    const manual=/^(?:手册|使用手册|使用指南)(?:\s+(\d{1,2}))?$/u.exec(question || '');
    if(manual && (manual[1] || question==='手册')){
      return sendOnce(m,'manual',require('./participant-guide.cjs').guidePage(Number(manual[1])));
    }
    if(manual){
      return sendOnce(m,'guide','',async uuid=>{
        try{return await chat.sendGuide(m.user,uuid);}catch{
          return chat.dm(m.user,'PDF 暂时无法发送，可以直接读文字版。\n\n'+require('./participant-guide.cjs').guidePage(),'fallback-'+uuid);
        }
      });
    }
    if(question==='帮助' || question==='/帮助')return sendOnce(m,'help',settings.help);
    if(m.tenant && (research.isCommand(question || '') || (!group && question?.startsWith('退回原因 '))))return research.onMessage(m,question);
    if(!group)return worker.onMessage(m);
    if(question)host.openGroupQuestion(m,[reviewer],question);
  }
  return {
    onMessage(m){return track(handleMessage(m));},
    ownerTenant() { return config.ownerTenant; },
    onAction(e) { return stopped ? '服务已暂停' : track(e.scope==='research'?research.onAction(e):worker.onAction(e)); },
    poll,
    async stop() {
      if (stopped) return;
      stopped=true; await Promise.allSettled([...pending]);
      await Promise.all([worker.stop(),tasks?.stop()]);
      try {await sync;} finally {host.db.close();}
    }
  };
}

function pairTeacher(config, chat, botId, activate = createTeacher) {
  const app = config.feishu.appId, owner = config.ownerOpenId;
  if (!app || !owner) throw Error('首次配对需要登记应用及扫码人 open_id');
  const file = config.db === ':memory:' ? config.db : config.db + '.owner-pair.sqlite';
  if (file !== ':memory:') {
    fs.mkdirSync(path.dirname(file), {recursive:true, mode:0o700});
    fs.closeSync(fs.openSync(file,'a',0o600));
    fs.chmodSync(file,0o600);
  }
  const store = new DatabaseSync(file);
  let active, closed=false;
  let binding;
  try {
    store.exec(`PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS owner_pair
      (id INTEGER PRIMARY KEY CHECK (id=1), app TEXT NOT NULL, owner TEXT NOT NULL, tenant TEXT NOT NULL);`);
    binding=store.prepare('SELECT * FROM owner_pair WHERE id=1').get();
    if (binding) {
      if (binding.app!==app || binding.owner!==owner) throw Error('此配对数据库已绑定其他应用或扫码人');
      active=activate({...config,ownerTenant:binding.tenant},chat,botId);
    }
  } catch(error) {store.close();throw error;}
  return {
    async onMessage(event) {
      if (closed) return;
      const isPair = event.senderType==='user' && event.chatType==='p2p' && event.user===owner &&
        typeof event.tenant==='string' && event.tenant.trim()===event.tenant && event.tenant.length>0 &&
        event.tenant.length<=256 && event.id && event.chat && event.text.trim()==='/绑定';
      if (!isPair) return active?.onMessage(event);
      if (binding && binding.tenant!==event.tenant) return;
      if (!active) {
        store.prepare('INSERT OR IGNORE INTO owner_pair(id,app,owner,tenant) VALUES(1,?,?,?)').run(app,owner,event.tenant);
        binding=store.prepare('SELECT * FROM owner_pair WHERE id=1').get();
        if (binding.app!==app || binding.owner!==owner || binding.tenant!==event.tenant) return;
        active=activate({...config,ownerTenant:binding.tenant},chat,botId);
      }
      const uuid=createHash('sha256').update(JSON.stringify(['pair',app,event.id])).digest('hex').slice(0,40);
      await chat.dm(owner,'本人审稿已绑定。请在已配置的测试群中 @ 我并提问，草稿会发到这个私聊。',uuid);
    },
    ownerTenant() {return active ? binding.tenant : undefined;},
    onAction(event) {return closed ? undefined : active?.onAction(event);},
    async poll() {if (!closed) await active?.poll();},
    async stop() {if (closed) return;closed=true;try {await active?.stop();} finally {store.close();}}
  };
}

function listenLocal(server, port) {
  return new Promise((resolve,reject)=>{
    server.once('error',reject);
    server.listen(port,'127.0.0.1',()=>{ server.removeListener('error',reject);resolve(); });
  });
}

// Extend the existing authenticated socket. Only the worker transport opens a
// listener, on loopback; group DMs, callbacks, and posts use the same app.
async function addCouncil(config, base, chat, botId, listen=listenLocal) {
  const {db,port,workers}=config.council;
  if (!Number.isInteger(port) || port<1 || port>65535 || !db || !Array.isArray(workers) || !workers.length) {
    throw Error('多人协作需要独立数据库、有效的回环端口和合作者名单');
  }
  const credentials=workers.map(({alias,tokenEnv})=>({alias,token:process.env[tokenEnv]}));
  if (credentials.some(w=>!/^[\p{L}\d_-]{1,40}$/u.test(w.alias) || !w.token || w.token.length<32 || /\s/.test(w.token)) ||
      new Set(credentials.map(w=>w.alias)).size!==workers.length || new Set(credentials.map(w=>w.token)).size!==workers.length) {
    throw Error('合作者名须唯一，每人使用独立的至少 32 字符配对令牌');
  }
  if (db!==':memory:') {
    const canonical=f=>fs.existsSync(f)?fs.realpathSync(f):path.resolve(f);
    if ([config.db,config.workerDb,config.db+'.owner-pair.sqlite'].some(f=>canonical(f)===canonical(db))) {
      throw Error('多人协调数据库必须与教师及私稿数据库分开');
    }
    fs.mkdirSync(path.dirname(db),{recursive:true,mode:0o700});
    fs.closeSync(fs.openSync(db,'a',0o600)); fs.chmodSync(db,0o600);
  }
  const host=new Host({...config,db,workers,organizers:[config.ownerOpenId]},chat);
  const identity=JSON.stringify([config.feishu.appId,config.ownerOpenId,config.groupId]);
  let relay, stopped=false, pairedTenant;
  const pending=new Set();
  function isBound() {
    const tenant=base.ownerTenant();
    if (!tenant) return false;
    if (pairedTenant===tenant) return true;
    host.db.prepare('UPDATE council_binding SET tenant=? WHERE id=1 AND tenant IS NULL').run(tenant);
    pairedTenant=host.db.prepare('SELECT tenant FROM council_binding WHERE id=1').get().tenant;
    if (pairedTenant!==tenant) throw Error('多人协调数据库已绑定其他租户');
    return true;
  }
  function tracked(fn) {
    if (stopped) return Promise.resolve();
    const op=Promise.resolve().then(fn);
    pending.add(op);
    return op.finally(()=>pending.delete(op));
  }
  function requireBound() {
    if (stopped || !isBound()) throw Object.assign(Error('主持人尚未完成配对'),{status:503});
  }
  const gated={
    list(alias) {requireBound();return host.list(alias);},
    decide(alias,id,action,payload) {requireBound();return host.decide(alias,id,action,payload);},
    flush:()=>tracked(()=>{if (isBound()) return host.flush();}),
  };
  try {
    host.db.exec(`CREATE TABLE IF NOT EXISTS council_binding(id INTEGER PRIMARY KEY CHECK(id=1), identity TEXT NOT NULL,tenant TEXT)`);
    const old=host.db.prepare('SELECT identity FROM council_binding WHERE id=1').get();
    if ((!old && host.db.prepare('SELECT 1 FROM topics LIMIT 1').get()) || (old && old.identity!==identity)) {
      throw Error('多人数据库已有其他应用、主持人或群的记录，请选择独立数据库');
    }
    if (!old) host.db.prepare('INSERT INTO council_binding(id,identity) VALUES(1,?)').run(identity);
    isBound();
    relay=createRelay(gated,credentials);
    await listen(relay,port);
  } catch(error) {
    if (relay?.listening) await new Promise(resolve=>relay.close(resolve));
    host.db.close();throw error;
  }
  const command=text=>typeof text==='string' && /^\/(?:讨论|改问题)(?:\s|$)/u.test(text.trim());
  const organizer=e=>e.user===config.ownerOpenId && isBound() && e.tenant===pairedTenant;
  return {
    onMessage(m) {
      if (stopped || m.senderType!=='user') return;
      const inGroup=m.chatType==='group' && m.chat===config.groupId;
      const question=inGroup ? groupQuestion(m,botId) : undefined;
      if (!command(m.text) && !command(question)) return base.onMessage(m);
      // Consume collaboration commands even when the sender lacks permission:
      // they must never turn into ordinary student questions.
      if (!organizer(m)) return;
      if (m.chatType==='p2p') return tracked(()=>host.onMessage(m));
      if (!inGroup || !question) return;
      const text=command(question)?question:m.text.trim();
      if (!/^\/讨论(?:\s|$)/u.test(text)) return;
      if (!host.split(text)) {
        return tracked(()=>chat.dm(config.ownerOpenId,'用法：/讨论 姓名1,姓名2 问题。可选：'+workers.map(w=>w.alias).join('、')));
      }
      return tracked(()=>host.onMessage({...m,text}));
    },
    onAction(e) {
      if (stopped) return;
      if (!/^[0-9a-f]{16}$/.test(e.id)) return base.onAction(e);
      if (!organizer(e)) return '此确认仅限主持人本人操作';
      return tracked(()=>host.onAction(e));
    },
    async poll() {if (!stopped) await Promise.all([base.poll(),gated.flush()]);},
    async stop() {
      if (stopped) return;
      stopped=true;
      try {
        const closing = relay.listening ? new Promise(resolve=>relay.close(resolve)) : Promise.resolve();
        await Promise.all([closing,base.stop()]);
      } finally {
        await Promise.allSettled([...pending]);host.db.close();
      }
    }
  };
}

async function startTeacher(config) {
  const {connect}=require('./feishu.cjs');
  let finish;
  const ready=new Promise(resolve=>{finish=resolve;});
  let runtime, chat;
  try {
    chat=await connect(config.feishu, {
      onMessage:async e=>(await ready)?.onMessage(e),
      onAction:async e=>(await ready)?.onAction(e),
    });
    const botId=await chat.getBotOpenId();
    if (!/^ou_[a-zA-Z0-9]+$/.test(botId) || (config.botOpenId && config.botOpenId!==botId)) {
      throw Error('机器人真实 open_id 与本机配置不符');
    }
    runtime=config.ownerTenant==='pair-in-dm' ? pairTeacher(config,chat,botId) : createTeacher(config,chat,botId);
    if (config.council) runtime=await addCouncil(config,runtime,chat,botId);
    finish(runtime);
  } catch (error) {
    finish(null);
    try {await runtime?.stop();} finally {await chat?.close();}
    throw error;
  }
  const tick=()=>runtime.poll().catch(()=>console.error('群问答暂未完成本轮处理，稍后重试。'));
  void tick();
  const interval=setInterval(tick,5000);
  return {async stop(){
    clearInterval(interval);
    try {await runtime.stop();} finally {await chat.close();}
  }};
}
module.exports={startTeacher,createTeacher,groupQuestion,pairTeacher,addCouncil,validReviewerName};
