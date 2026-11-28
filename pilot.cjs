'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { parseEnv } = require('node:util');
const { spawnSync } = require('node:child_process');
const { Host,createRelay } = require('./host.cjs');
const {connect,loadSdk} = require('./feishu.cjs');
process.umask(0o077);

function init(role,dir) {
  if (!['host','worker','teacher'].includes(role)) throw Error('请选择 host、worker 或 teacher');
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  const file = n=>path.join(dir,n);
  if (['local.env','config.json'].some(n=>fs.existsSync(file(n)))) throw Error('此目录已有配置');
  const feishu = {appId:'填写新应用的 App ID',appSecretEnv:'FEISHU_APP_SECRET'};
  let cfg = {role,feishu,db:'pilot.sqlite'};
  let env='FEISHU_APP_SECRET=\n';
  if (role==='worker' || role==='teacher') Object.assign(cfg,{ownerOpenId:'填写本人在本应用的 open_id',ownerTenant:'填写本人租户标识',codexBin:'codex',contextFile:'',projectRoots:[]});
  if (role==='teacher' || role==='host') Object.assign(cfg,{groupId:'填写指定群 oc_ 开头的会话 ID',groupName:'填写主群名称'});
  if (role==='teacher') Object.assign(cfg,{workerDb:'teacher-private.sqlite'});
  if (role==='host') {
    Object.assign(cfg,{port:18647,organizers:['填写主持人在本应用的 open_id'],workers:[{alias:'成员甲',tokenEnv:'WORKER_LI'},{alias:'成员乙',tokenEnv:'WORKER_WANG'}]});
    for (const w of cfg.workers) env+=w.tokenEnv+'='+crypto.randomBytes(32).toString('hex')+'\n';
  }
  if (role==='worker') {
    Object.assign(cfg,{hubUrl:'http://127.0.0.1:18647',tokenEnv:'COLLAB_WORKER_TOKEN'});
    env+='COLLAB_WORKER_TOKEN=\n';
  }
  fs.writeFileSync(file('config.json'),JSON.stringify(cfg,null,2)+'\n',{flag:'wx',mode:0o600});
  fs.writeFileSync(file('local.env'),env,{flag:'wx',mode:0o600});
}
function read(dir) {
  const cfg=JSON.parse(fs.readFileSync(path.join(dir,'config.json'),'utf8'));
  const env=parseEnv(fs.readFileSync(path.join(dir,'local.env'),'utf8'));
  for (const [k,v] of Object.entries(env)) process.env[k]=v;
  for (const k of ['db','workerDb','contextFile']) if (cfg[k]) cfg[k]=path.resolve(dir,cfg[k]);
  if (!process.env.LARK_SDK_ROOT) {
    try {loadSdk();} catch {
      const bin = spawnSync('/usr/bin/which',['lark-channel-bridge'],{encoding:'utf8'}).stdout?.trim();
      if (bin) {
        const installed=path.resolve(path.dirname(fs.realpathSync(bin)),'../node_modules/@larksuiteoapi/node-sdk');
        if (fs.existsSync(installed)) process.env.LARK_SDK_ROOT=installed;
      }
    }
  }
  if (cfg.council?.db) cfg.council.db=path.resolve(dir,cfg.council.db);
  return cfg;
}
function validate(c,discover=false) {
  const problems=[];
  try {loadSdk(c.feishu?.sdkRoot);} catch {problems.push('SDK 1.76.0（npm install --omit=dev）');}
  const check=(ok,k)=>{if (!ok) problems.push(k);};
  check(/^cli_[a-f\d]{16}$/i.test(c.feishu?.appId),'feishu.appId');
  check(Boolean(process.env[c.feishu?.appSecretEnv]),'local.env 中的应用凭据');
  if (discover) return problems;
  check(['host','worker','teacher'].includes(c.role),'role');
  if (['host','teacher'].includes(c.role)) {
    check(/^oc_[a-zA-Z0-9]+$/.test(c.groupId),'groupId');
    check(c.groupName && !c.groupName.startsWith('填写'),'groupName');
  }
  if (['teacher','worker'].includes(c.role)) {
    check(/^ou_[a-zA-Z0-9]+$/.test(c.ownerOpenId),'ownerOpenId');
    check(c.ownerTenant && !c.ownerTenant.startsWith('填写'),'ownerTenant');
    if (c.projectRoots !== undefined) {
      const validRoot = (root) => {
        const folder = typeof root === 'string' ? root : root?.path;
        if (typeof folder !== 'string' || !path.isAbsolute(folder) || folder.includes('\0')) return false;
        return typeof root === 'string' || (typeof root.name === 'string' && root.name.trim().length > 0 && root.name.length <= 200);
      };
      check(Array.isArray(c.projectRoots) && c.projectRoots.every(validRoot),'projectRoots（绝对目录或含 name、path 的条目）');
    }
    if (c.projectPython !== undefined) {
      check(typeof c.projectPython === 'string' && path.isAbsolute(c.projectPython),'projectPython');
    }
    check(spawnSync(c.codexBin||'codex',['--version'],{stdio:'ignore',timeout:8000}).status===0,'codexBin');
  }
  if (c.role==='host') {
    check(Number.isInteger(c.port) && c.port>0 && c.port<65536,'port');
    check(c.organizers?.length && c.organizers.every(x=>/^ou_[a-zA-Z0-9]+$/.test(x)),'organizers');
    const a=c.workers||[];
    check(a.length && a.every(w=>/^[\p{L}\d_-]{1,40}$/u.test(w.alias)) && new Set(a.map(w=>w.alias)).size===a.length,'workers.alias');
    const tokens=a.map(w=>process.env[w.tokenEnv]||'');
    check(tokens.every(x=>x.length>=32) && new Set(tokens).size===a.length,'每位合作者的独立令牌');
  }
  if (c.role==='worker') {
    try {require('./worker.cjs').hubClient(c);} catch {problems.push('hubUrl 或本人的配对令牌');}
  }
  return problems;
}
function configureCouncil(dir,aliases) {
  const cfgFile=path.join(dir,'config.json'),envFile=path.join(dir,'local.env');
  const cfg=JSON.parse(fs.readFileSync(cfgFile,'utf8'));
  if (cfg.role!=='teacher' || cfg.council) throw Error('请选择尚未配置多人讨论的 teacher 目录');
  if (!aliases.length || new Set(aliases).size!==aliases.length || aliases.some(a=>!/^\p{L}[\p{L}\d_-]{0,39}$/u.test(a))) throw Error('需要互不重复的合作者名字');
  const env=fs.readFileSync(envFile,'utf8'), parsed=parseEnv(env);
  const workers=aliases.map((alias,i)=>({alias,tokenEnv:'COUNCIL_WORKER_'+(i+1)}));
  // Prepare secrets first. If interrupted, a rerun reuses the saved valid values.
  const added=[];
  for (const w of workers) {
    if (!Object.hasOwn(parsed,w.tokenEnv)) added.push(w.tokenEnv+'='+crypto.randomBytes(32).toString('hex'));
    else if (!/^[a-f0-9]{64}$/.test(parsed[w.tokenEnv])) throw Error('环境变量名被现有配置占用');
  }
  if (added.length) atomicWrite(envFile,env.trimEnd()+'\n'+added.join('\n')+'\n');
  cfg.council={db:'council.sqlite',port:18647,workers};
  atomicWrite(cfgFile,JSON.stringify(cfg,null,2)+'\n');
}
function atomicWrite(file,data) {
  const temp=file+'.'+crypto.randomUUID()+'.tmp';
  fs.writeFileSync(temp,data,{mode:0o600,flag:'wx'});
  fs.renameSync(temp,file);
}
function exportWorker(dir,alias,dest) {
  const host=read(dir), entry=(host.council?.workers||host.workers||[]).find(w=>w.alias===alias);
  if (!entry || !process.env[entry.tokenEnv] || process.env[entry.tokenEnv].length<32) throw Error('未配置此合作者');
  init('worker',dest);
  const env=path.join(dest,'local.env');
  atomicWrite(env,fs.readFileSync(env,'utf8').replace('COLLAB_WORKER_TOKEN=\n','COLLAB_WORKER_TOKEN='+process.env[entry.tokenEnv]+'\n'));
}
async function startHost(c) {
  let channel;
  const h = new Host(c,{});
  const relay = createRelay(h,c.workers.map(w=>({alias:w.alias,token:process.env[w.tokenEnv]})));
  try {
    await new Promise((ok,err)=>{relay.once('error',err);relay.listen(c.port,'127.0.0.1',ok);});
    channel=await connect(c.feishu,{onMessage:m=>h.onMessage(m),onAction:a=>h.onAction(a)});
    h.channel=channel;
  } catch(e) {relay.close();h.db.close();throw e;}
  const tick=()=>h.flush().catch(()=>console.error('群消息待重试'));
  await tick();
  const timer=setInterval(tick,5000);
  return {async stop(){clearInterval(timer);channel.close();await new Promise(r=>relay.close(r));while(h.busy.size) await new Promise(r=>setTimeout(r,30));h.db.close();}};
}
async function main() {
  const [cmd,p1,p2]=process.argv.slice(2);
  if (cmd==='init' && p2) {init(p1,path.resolve(p2));console.log('已生成 config.json 和 local.env');return;}
  if (cmd==='add-council' && p1) {configureCouncil(path.resolve(p1),process.argv.slice(4));console.log('已生成独立配对设置，重启本试点进程后生效。');return;}
  if (cmd==='export-worker' && p1 && p2 && process.argv[5]) {exportWorker(path.resolve(p1),p2,path.resolve(process.argv[5]));console.log('已建立个人配置，请只交给对应合作者。');return;}
  if (!['check','identify','start'].includes(cmd)||!p1) throw Error('用法：node pilot.cjs init host|worker|teacher 目录，或 node pilot.cjs check|identify|start 目录');
  const c=read(path.resolve(p1));
  const missing=validate(c,cmd==='identify');
  if (missing.length) throw Error('尚需配置：'+missing.join('、'));
  if (cmd==='check') {console.log('本地设置检查通过（凭据在线有效性在启动时检验）');return;}
  let service;
  if (cmd==='identify') {
    const client=await connect(c.feishu,{onMessage:m=>{if(m.text.trim()==='/协作识别') console.log(JSON.stringify({chatType:m.chatType,chat:m.chat,user:m.user,tenant:m.tenant}));}});
    console.log('请私聊或在指定群 @ 本应用发送 /协作识别。完成后 Ctrl+C。'); service={stop:()=>client.close()};
  } else if (c.role==='teacher') {
    const admin=require('./requester-admin.cjs').attachRequesterAdmin(c,path.resolve(p1));
    try {
      const teacher=await require('./teacher.cjs').startTeacher(c);
      admin?.start();
      service={async stop(){try{await teacher.stop();}finally{await admin?.stop();}}};
    } catch(error){await admin?.stop();throw error;}
  }
  else if (c.role==='worker') service=await require('./worker.cjs').startWorker(c);
  else service=await startHost(c);
  if (cmd==='start') console.log('已启动',c.role);
  let stopping=false;
  const stop=async()=>{if(stopping)return;stopping=true;await service.stop();process.exit(0);};
  process.once('SIGINT',stop);process.once('SIGTERM',stop);
}
module.exports={init,read,validate,startHost,configureCouncil,exportWorker};
if(require.main===module) main().catch(e=>{console.error(e.message);process.exitCode=1;});
