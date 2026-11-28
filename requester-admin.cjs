'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {DatabaseSync} = require('node:sqlite');
const {createHash,randomBytes} = require('node:crypto');
const {setTimeout: delay} = require('node:timers/promises');
const {validateRequesterAccess} = require('./requester-policy.cjs');

const adminProblem = (status,message) => Object.assign(Error(message),{status});
const labelOK = value => typeof value==='string' && value.length<=60 && !/[\x00-\x1f\x7f<>\u202a-\u202e\u2066-\u2069]/u.test(value);
function openRequesterAdmin(config,file,ownerTenant,{importStatic=false}={}) {
  validateRequesterAccess(config);
  const app = config.feishu.appId, group = config.groupId;
  const configuredRoots=(config.projectRoots || []).map(root=>typeof root==='string'?{name:path.basename(root),path:root}:root);
  const projectRoots=()=>config.projectDiscoveryRoots
    ? require('./project-discovery.cjs').discoverProjectRoots({...config,projectRoots:configuredRoots}) : configuredRoots;
  const db = new DatabaseSync(file);
  try {
    if(file!==':memory:') fs.chmodSync(file,0o600);
    db.exec(`PRAGMA busy_timeout=2500; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS meta (id INTEGER PRIMARY KEY CHECK(id=1), binding TEXT NOT NULL,revision INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS people (id TEXT PRIMARY KEY, open_id TEXT NOT NULL, tenant TEXT NOT NULL, label TEXT NOT NULL DEFAULT '',
        projects TEXT NOT NULL DEFAULT '[]', noted INTEGER NOT NULL DEFAULT 0, epoch INTEGER NOT NULL DEFAULT 0, UNIQUE(open_id,tenant));`);
    const binding=JSON.stringify([app,group,config.ownerOpenId]);
    db.exec('BEGIN IMMEDIATE');
    try {
      const fresh=db.prepare('INSERT OR IGNORE INTO meta VALUES(1,?,0)').run(binding).changes===1;
      if(db.prepare('SELECT binding FROM meta WHERE id=1').get().binding!==binding)throw Error('权限库与当前机器人、群或审核人不匹配');
      if(!db.prepare('PRAGMA table_info(people)').all().some(f=>f.name==='seen_in_group')){
        db.exec('ALTER TABLE people ADD COLUMN seen_in_group INTEGER NOT NULL DEFAULT 0');
        // In the preceding schema, only the owner was created at startup.
        // All other rows originated from a real mention in the bound group.
        db.prepare('UPDATE people SET seen_in_group=1 WHERE open_id!=?').run(config.ownerOpenId);
      }
      if(config.projectDiscoveryRoots && !db.prepare('PRAGMA table_info(people)').all().some(f=>f.name==='project_bindings')){
        db.exec("ALTER TABLE people ADD COLUMN project_bindings TEXT NOT NULL DEFAULT '{}'");
      }
      if(fresh && importStatic){
        for(const grant of config.requesterAccess?.grants || []){
          const projects=configuredRoots.map(r=>r.name).filter(p=>grant.projects.includes(p));
          db.prepare('INSERT INTO people(id,open_id,tenant,projects) VALUES(?,?,?,?)')
            .run(newID(),grant.openId,grant.tenant,JSON.stringify(projects));
        }
      }
      db.exec('COMMIT');
    }catch(e){db.exec('ROLLBACK');throw e;}
  } catch(e) {db.close();throw e;}
  db.exec('CREATE TABLE IF NOT EXISTS project_aliases(binding TEXT PRIMARY KEY,display TEXT NOT NULL)');
  const rootKey=r=>JSON.stringify([r.name,path.resolve(r.path),r.identity ?? 'fixed']);
  const aliasRow=db.prepare('SELECT display FROM project_aliases WHERE binding=?');
  function displayName(r, roots) {
    const alias=aliasRow.get(rootKey(r))?.display;
    if(!alias)return r.name;
    const label=r.name+'（'+alias+'）';
    // A newly discovered real directory may take this label. Its canonical name wins.
    return (Array.isArray(roots)?roots:projectRoots()).some(other=>other.name===label) ? r.name : label;
  }
  function setAlias(name,label){
    if(typeof label!=='string'||label.length>40||!labelOK(label)||/[|（）]/u.test(label)) throw Error('显示名最多 40 字，不能含分隔符');
    return transaction(()=>{
      const roots=projectRoots(), r=roots.find(r=>r.name===name);if(!r)throw Error('项目不存在');
      if(label && roots.some(other=>other.name!==name && displayName(other)===name+'（'+label+'）')) throw Error('显示名冲突');
      if(label)db.prepare('INSERT OR REPLACE INTO project_aliases VALUES(?,?)').run(rootKey(r),label);
      else db.prepare('DELETE FROM project_aliases WHERE binding=?').run(rootKey(r));
      bump();
    });
  }
  const getPerson=db.prepare('SELECT * FROM people WHERE open_id=? AND tenant=?');
  const bump=()=>db.prepare('UPDATE meta SET revision=revision+1 WHERE id=1').run();
  function transaction(fn){db.exec('BEGIN IMMEDIATE');try{const out=fn();db.exec('COMMIT');return out;}catch(e){db.exec('ROLLBACK');throw e;}}
  function newID(){
    let id;do{id=randomBytes(16).toString('hex');}while(db.prepare('SELECT 1 FROM people WHERE substr(id,1,8)=?').get(id.slice(0,8)));
    return id;
  }
  const hint=id=>id.slice(0,4).toUpperCase()+'-'+id.slice(4,8).toUpperCase();
  function observe(person,displayName='',seenInGroup=true) {
    if(!/^ou_[\w-]{1,147}$/u.test(person?.openId||'') || typeof person?.tenant!=='string' || !person.tenant || person.tenant==='pair-in-dm' || person.tenant.length>256 || /[\s\x00-\x1f\x7f]/u.test(person.tenant))throw Error('提问人身份不完整');
    const label=labelOK(displayName)?displayName.trim():'';
    const current=getPerson.get(person.openId,person.tenant);
    if(current && (!seenInGroup || current.seen_in_group) && (!label || current.noted || current.label===label))return;
    transaction(()=>{
      const row=getPerson.get(person.openId,person.tenant);
      if(row){
        if(seenInGroup && !row.seen_in_group)db.prepare('UPDATE people SET seen_in_group=1 WHERE id=?').run(row.id);
        if(label && !row.noted && row.label!==label){db.prepare('UPDATE people SET label=? WHERE id=?').run(label,row.id);bump();}
        return;
      }
      db.prepare('INSERT INTO people(id,open_id,tenant,label,seen_in_group) VALUES(?,?,?,?,?)').run(newID(),person.openId,person.tenant,label,Number(seenInGroup));bump();
    });
  }
  const actualTenant=()=>config.ownerTenant==='pair-in-dm'?ownerTenant():config.ownerTenant;
  const isOwner=(r,t)=>r.open_id===config.ownerOpenId && r.tenant===t;
  function revision(roots){
    const keys=roots.map(r=>r.identity?[r.name,r.path,r.identity]:r.name);
    return createHash('sha256').update(JSON.stringify([app,group,keys,db.prepare('SELECT revision FROM meta WHERE id=1').get().revision])).digest('hex');
  }
  function granted(row,roots){
    const names=new Set(JSON.parse(row.projects));
    const bindings=JSON.parse(row.project_bindings || '{}');
    return roots.filter(root=>names.has(root.name) && (root.identity
      ? Object.hasOwn(bindings,root.name) && bindings[root.name]===root.identity
      : !Object.hasOwn(bindings,root.name))).map(root=>root.name);
  }
  function policy(roots=projectRoots()){
    return {default:'none',owner:'all',grants:db.prepare("SELECT * FROM people WHERE projects!='[]'").all().map(r=>({openId:r.open_id,tenant:r.tenant,projects:granted(r,roots)}))};
  }
  function catalog(){
    const roots=projectRoots();
    return {projectRoots:roots,requesterAccess:policy(roots)};
  }
  function view(roots=projectRoots()){
    const tenant=actualTenant(),names=roots.map(r=>displayName(r,roots)),labels=new Map(roots.map(r=>[r.name,displayName(r,roots)]));
    return {revision:revision(roots),default:'none',projects:names,requesters:db.prepare('SELECT * FROM people ORDER BY rowid').all().map(r=>({id:r.id,label:r.label,hint:hint(r.id),projects:isOwner(r,tenant)?names:granted(r,roots).map(name=>labels.get(name)),owner:isOwner(r,tenant)}))};
  }
  function apply(body){
    if(!body || typeof body.requesterId!=='string' || typeof body.revision!=='string' || !Array.isArray(body.projects) || new Set(body.projects).size!==body.projects.length || (body.label!==undefined && !labelOK(body.label)))throw adminProblem(400,'项目或提问人参数无效');
    const tenant=actualTenant();if(!tenant)throw adminProblem(503,'机器人审核人尚未绑定');
    return transaction(()=>{
      const roots=projectRoots();
      if(revision(roots)!==body.revision)throw adminProblem(409,'列表已经变化，请刷新后重选');
      const selected=roots.filter(root=>body.projects.includes(displayName(root,roots)));
      if(selected.length!==body.projects.length)throw adminProblem(400,'项目或提问人参数无效');
      const row=db.prepare('SELECT * FROM people WHERE id=?').get(body.requesterId);
      if(!row)throw adminProblem(404,'提问人不存在');if(isOwner(row,tenant))throw adminProblem(403,'本人资料范围由机器人本机设置');
      const encoded=JSON.stringify(selected.map(root=>root.name));
      const bindings=JSON.stringify(Object.fromEntries(selected.filter(root=>root.identity).map(root=>[root.name,root.identity])));
      const bindingsChanged=bindings!==(row.project_bindings || '{}');
      db.prepare('UPDATE people SET projects=?,label=?,noted=?,epoch=epoch+? WHERE id=?').run(encoded,body.label?.trim()??row.label,body.label===undefined?row.noted:1,Number(encoded!==row.projects || bindingsChanged),row.id);
      if(Object.hasOwn(row,'project_bindings') && bindingsChanged){
        db.prepare('UPDATE people SET project_bindings=? WHERE id=?').run(bindings,row.id);
      }
      bump();return view(roots);
    });
  }
  const tenant=actualTenant();if(tenant)observe({openId:config.ownerOpenId,tenant},'',false);
  const selfHint=p=>{const r=getPerson.get(p.openId,p.tenant);return r?.seen_in_group?hint(r.id):'';};
  function resolveHint(code) {
    if (!/^[0-9a-f]{4}-[0-9a-f]{4}$/iu.test(code)) return;
    const short=code.replace('-','').toLowerCase();
    const row=db.prepare('SELECT * FROM people WHERE substr(id,1,8)=? AND seen_in_group=1').get(short);
    if(row)return {openId:row.open_id,tenant:row.tenant,id:row.id};
  }
  function addGrant(code,name) {
    const member=resolveHint(code);
    if(!member)throw Error('未找到这个核验码');
    const roots=projectRoots(),root=roots.find(r=>r.name===name),snapshot=view(roots);
    if(!root)throw Error('未找到项目，请按项目列表的目录名填写');
    const row=snapshot.requesters.find(r=>r.id===member.id);
    const projects=[...new Set([...row.projects,displayName(root)])];
    apply({requesterId:row.id,projects,revision:snapshot.revision});
    return displayName(root);
  }
  return {observe,policy,catalog,view,apply,selfHint,resolveHint,addGrant,setAlias,displayName,epoch:p=>getPerson.get(p.openId,p.tenant)?.epoch??0,hint:p=>{const r=getPerson.get(p.openId,p.tenant);return r?hint(r.id):'';},close:()=>db.close()};
}
function openProfileRequesterAdmin(config,stateDir,options) {
  const ownerTenant=()=>{
    const file=config.db+'.owner-pair.sqlite';if(!fs.existsSync(file))return null;
    const db=new DatabaseSync(file,{readOnly:true});try{return db.prepare('SELECT tenant FROM owner_pair WHERE app=? AND owner=?').get(config.feishu.appId,config.ownerOpenId)?.tenant;}finally{db.close();}
  };
  return openRequesterAdmin(config,path.join(stateDir,'requester-access.sqlite'),ownerTenant,options);
}
function localPermissionsMode(config,stateDir){
  if(config.requesterAdmin)return config.requesterAdmin.mode==='local' && !config.requesterAdmin.relayUrl;
  if(config.requesterAccess!==undefined && !fs.existsSync(path.join(stateDir,'requester-access.sqlite')))return false;
  return true;
}
function attachRequesterAdmin(config,stateDir) {
  const local=localPermissionsMode(config,stateDir);
  if(!local && !config.requesterAdmin)return; // An explicitly configured static policy remains authoritative until migrated.
  let url,secret;
  if(!local){
    url=new URL(config.requesterAdmin.relayUrl);
    if(url.protocol!=='https:' || url.username||url.password||url.hash||url.search)throw Error('需要有效的私有中转 HTTPS 地址');
    secret=fs.readFileSync(path.join(stateDir,'requester-bridge.key'),'utf8').trim();
    if(!/^[a-f0-9]{64}$/.test(secret))throw Error('权限管理通道未配对');
  }
  const store=openProfileRequesterAdmin(config,stateDir,{importStatic:local});
  config.currentRequesterAccess=store.policy;config.observeRequester=store.observe;config.requesterHint=store.hint;config.requesterEpoch=store.epoch;
  if(config.projectDiscoveryRoots)config.currentProjectCatalog=store.catalog;
  config.requesterSelfHint=store.selfHint;
  config.resolveMember=store.resolveHint;config.addProjectGrant=store.addGrant;
  config.setProjectAlias=store.setAlias;config.projectDisplayName=store.displayName;
  if(local)return {start(){},stop(){store.close();}};
  const abort=new AbortController();let running;
  async function call(route,body){
    const res=await fetch(new URL(route,url),{method:'POST',headers:{'Content-Type':'application/json','X-Feishu-Bridge':secret},body:JSON.stringify(body),redirect:'error',signal:AbortSignal.any([abort.signal,AbortSignal.timeout(27000)])});
    if(!res.ok)throw Error('通道暂时不可用');return res.json();
  }
  async function poll(){
    while(!abort.signal.aborted){try{
      const op=await call('pull',{});if(!op.id)continue;
      if(!/^[a-f0-9]{32}$/.test(op.id)||!Number.isSafeInteger(op.expires)||Date.now()>=op.expires)continue;
      let status=200,result;
      try{if(op.method==='GET')result=store.view();else if(op.method==='PUT')result=store.apply(op.body);else throw adminProblem(400,'不支持的操作');}
      catch(e){status=e.status||503;result={error:e.status?e.message:'机器人权限库暂时不可用'};}
      await call('result',{id:op.id,status,result});
    }catch{await delay(2500,null,{signal:abort.signal}).catch(()=>{});}}
  }
  return {start(){running=poll();},async stop(){abort.abort();await running;store.close();}};
}
module.exports={openRequesterAdmin,openProfileRequesterAdmin,localPermissionsMode,attachRequesterAdmin};
