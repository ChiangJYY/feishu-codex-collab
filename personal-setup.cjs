'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {spawnSync} = require('node:child_process');
const {Writable} = require('node:stream');
const {createInterface} = require('node:readline/promises');
const {parseEnv} = require('node:util');
const {connect,loadSdk} = require('./feishu.cjs');
const {validReviewerName} = require('./teacher.cjs');
const {codexArgs} = require('./worker.cjs');
const {localPermissionsMode,openProfileRequesterAdmin}=require('./requester-admin.cjs');
const {validateRequesterAccess}=require('./requester-policy.cjs');

const auth = 'FEISHU_APP_SECRET';
const usage = 'node personal-setup.cjs setup ./my-bot --name "你的署名" --group-name "协作群名" [--project "/绝对项目路径"] [--codex "/绝对路径/codex"] [--python "/绝对路径/python3"]\nnode personal-setup.cjs check ./my-bot\nnode personal-setup.cjs permissions ./my-bot';
function options(argv) {
  const [cmd,folder,...args]=argv;
  if (!['setup','check','permissions'].includes(cmd) || !folder || folder.startsWith('--')) throw Error(usage);
  const opts={cmd,dir:path.resolve(folder),projects:[]};
  const allowed=new Set(['--name','--group-name','--project','--codex','--python','--app-id']);
  for(let i=0;i<args.length;i+=2){
    const k=args[i],v=args[i+1];
    if(cmd!=='setup'||!allowed.has(k)||!v||v.startsWith('--'))throw Error(usage);
    if(k==='--project')opts.projects.push(v);
    else {const key=k.slice(2);if(Object.hasOwn(opts,key))throw Error('选项重复：'+k);opts[key]=v;}
  }
  return opts;
}

function reviewConfig(opts) {
  if (!validReviewerName(opts.name))throw Error('请填写自己的署名，最多 40 个字符，可使用字母、汉字、数字、空格、点号「·」、下划线和连字符。');
  const group=opts['group-name'];
  if(!group || group!==group.trim() || group.length>160 || /[\r\n\x00-\x1f]/.test(group))throw Error('请填写手机飞书里可辨认的协作群名称。');
  const roots=[],seen=new Set();
  for(const input of opts.projects){
    if(!path.isAbsolute(input)||input.includes('\0'))throw Error('--project 需要本机绝对目录。');
    const root=path.resolve(input);
    let stat;
    try{stat=fs.lstatSync(root);}catch{throw Error('找不到指定项目目录：'+root);}
    if(!stat.isDirectory()||stat.isSymbolicLink()||root===path.parse(root).root)throw Error('请选择真实项目目录：'+root);
    const actual=fs.realpathSync(root);
    if(!seen.has(actual)){roots.push(actual);seen.add(actual);}
  }
  if(opts.python&&!path.isAbsolute(opts.python))throw Error('--python 需要解释器的绝对路径。');
  const cfg={role:'teacher',reviewerName:opts.name,groupName:group,feishu:{appId:opts['app-id']||'',appSecretEnv:auth},
    db:'discussion.sqlite',workerDb:'private-drafts.sqlite',codexBin:opts.codex||'codex',contextFile:'',projectRoots:roots,requesterAdmin:{mode:'local'}};
  if(opts.python)cfg.projectPython=opts.python;
  validateRequesterAccess(cfg);
  return cfg;
}

function nativeEnv() {
  const env={};
  for(const k of ['PATH','HOME','CODEX_HOME','TMPDIR','LANG','SystemRoot','USERPROFILE','LOCALAPPDATA','APPDATA']){
    if(process.env[k])env[k]=process.env[k];
  }
  return env;
}
function inspectLocal(cfg,{run=spawnSync,sdk=loadSdk}={}) {
  const errors=[],notes=[];
  if(Number(process.versions.node.split('.')[0])<24)errors.push('请使用 Node.js 24 或更新版本。');
  try{sdk(cfg.feishu?.sdkRoot);}catch{errors.push('缺少指定版本的飞书 SDK。请在程序目录运行 npm install --omit=dev。');}
  const bin=cfg.codexBin||'codex';
  const opts={encoding:'utf8',timeout:10000,maxBuffer:768*1024,env:nativeEnv(),windowsHide:true};
  const probe=args=>run(bin,args,opts);
  const version=probe(['--version']);
  if(version.status!==0){
    errors.push('当前终端找不到可执行的 Codex CLI。安装并登录，或通过 --codex 指定可执行文件。');
  }else{
    const ver=/\bcodex(?:-cli)?\s+(\d+[\w.+-]*(?:\.[\w.+-]+)*)/i.exec(version.stdout||'');
    if(ver)notes.push('Codex CLI '+ver[1]);
    const flags=codexArgs(), head=probe(['--help']), execHelp=probe(['exec','--help']), features=probe(['features','list']);
    const top=head.stdout||'',exec=execHelp.stdout||'';
    const requiredHead=['--no-daemon','--ask-for-approval'];
    const requiredExec=['--ignore-user-config','--ignore-rules','--ephemeral','--skip-git-repo-check'];
    const missing=[...requiredHead.filter(x=>!top.includes(x)),...requiredExec.filter(x=>!exec.includes(x))];
    if(head.status!==0||execHelp.status!==0||missing.length)errors.push('当前 Codex CLI 缺少试点所用的隔离选项，请选用兼容的 CLI。'+(missing.length?' 缺少 '+missing.join('、'):''));
    const known=new Set((features.stdout||'').split(/\r?\n/).map(l=>l.trim().split(/\s+/)[0]));
    const named=flags.filter((_,i)=>i>0 && ['--disable','--enable'].includes(flags[i-1]));
    if(features.status!==0 || named.some(x=>!known.has(x)))errors.push('当前 Codex CLI 的功能开关与程序不兼容，请使用配套 CLI 版本。');
    if(probe(['login','status']).status!==0)errors.push('该 Codex CLI 尚未确认本机登录状态。请用同一可执行文件运行 login，然后重试。');
  }
  if(cfg.projectRoots?.length){
    for(const root of cfg.projectRoots){
      const folder=typeof root==='string'?root:root?.path;
      try{if(!fs.lstatSync(folder).isDirectory())throw Error();fs.accessSync(folder,fs.constants.R_OK|fs.constants.X_OK);}
      catch{errors.push('项目目录不可读或不是实际目录：'+(folder||''));}
    }
    const python=cfg.projectPython||(process.platform==='darwin'?'/usr/bin/python3':'python3');
    const probe=run(python,['-c','import zipfile,xml.parsers.expat'],opts);
    if(probe.status!==0)notes.push('未检测到可用的 Python 3，当前项目检索仅按文本和源码准备；需要 Office/PDF 请安装 Python 3。');
  }
  return {errors,notes};
}

function pairingFlow(cfg,announce,botIdFor,now=Date.now,timeoutMs=15*60*1000) {
  const code=()=>crypto.randomBytes(7).toString('hex');
  const privateCommand='/协作配对 '+code(), groupCommand='/协作绑群 '+code();
  let owner,finished=false,botId,resolve,reject;
  const until=now()+timeoutMs;
  const result=new Promise((r,j)=>{resolve=r;reject=j;});
  result.catch(()=>{}); // setup may be awaiting connection while the timeout fires
  const timer=setTimeout(()=>stop('配对已超时。原命令可重新运行，届时使用新配对码。'),timeoutMs);
  function stop(reason){if(!finished){finished=true;clearTimeout(timer);reject(Error(reason));}}
  return {
    result,stop,
    begin(){announce('已连接飞书。请先用本人手机私聊自己的机器人，发送以下整行：\n'+privateCommand+'\n如尚未发布，可保持本窗口连接，在开放平台保存事件与回调、提交发布并将机器人加入目标群。两步合计 15 分钟。');},
    async onMessage(m){
      if(finished||now()>=until||m.senderType!=='user'||!/^ou_[A-Za-z0-9]+$/.test(m.user||'')||!m.tenant||!m.id||!m.chat)return;
      const text=(m.text||'').trim();
      if(!owner){
        if(m.chatType!=='p2p'||text!==privateCommand)return;
        owner={id:m.user,tenant:m.tenant};
        announce('本人的私聊已识别。请在「'+cfg.groupName+'」里从飞书 @ 菜单选中自己的机器人，再发送以下整行：\n'+groupCommand);
        return;
      }
      if(m.user!==owner.id||m.tenant!==owner.tenant||m.chatType!=='group'||text!==groupCommand||!/^oc_[A-Za-z0-9]+$/.test(m.chat))return;
      // The server sees application-signed event metadata, not a typed display name.
      if(!botId){
        try{botId=await botIdFor();}catch{announce('暂时无法核对机器人的身份。应用发布后，请在原群重新 @ 并发送刚才的绑群口令。');return;}
      }
      if(!botId||finished||now()>=until)return;
      const mentioned=(m.mentions||[]).some(x=>x.id===botId && /^@_user_\d+$/.test(x.key) &&
        (m.rawText||'').match(/@_user_\d+/g)?.includes(x.key));
      if(!mentioned)return;
      finished=true;clearTimeout(timer);
      resolve({ownerOpenId:owner.id,ownerTenant:owner.tenant,groupId:m.chat,botOpenId:botId});
    }
  };
}

async function promptValue(label,secret=false) {
  if(!process.stdin.isTTY||!process.stdout.isTTY)throw Error('请打开交互终端运行设置向导。应用密钥仅在隐藏输入框输入。');
  const muted=new Writable({write(chunk,enc,cb){cb();}});
  const rl=createInterface({input:process.stdin,output:secret?muted:process.stdout,terminal:true});
  const ac=new AbortController();
  const cancel=()=>ac.abort();
  rl.once('SIGINT',cancel);
  if(secret)process.stdout.write(label);
  try{return (await rl.question(secret?'':label,{signal:ac.signal})).trim();}
  finally{rl.close();if(secret)process.stdout.write('\n');muted.end();}
}
function writeProfile(dir,cfg,secret){
  // Assemble a complete private directory first; the final rename cannot expose
  // half a profile to a running process. Refuse to overwrite prior user files.
  if(fs.existsSync(dir))throw Error('该配置目录已存在，请运行 check，或为新的个人机器人选择尚不存在的目录。');
  if(!secret||/[\r\n\0']/.test(secret))throw Error('App Secret 格式无效。');
  const parent=path.dirname(dir);fs.mkdirSync(parent,{recursive:true,mode:0o700});
  const tmp=fs.mkdtempSync(path.join(parent,'.personal-setup-'));
  try{
    fs.writeFileSync(path.join(tmp,'local.env'),auth+"='"+secret+"'\n",{flag:'wx',mode:0o600});
    fs.writeFileSync(path.join(tmp,'config.json'),JSON.stringify(cfg,null,2)+'\n',{flag:'wx',mode:0o600});
    if(fs.existsSync(dir))throw Error('目标配置目录已存在，已保留原配置。');
    fs.renameSync(tmp,dir);
  }finally{if(fs.existsSync(tmp))fs.rmSync(tmp,{recursive:true,force:true});}
}
async function setup(opts,{announce=console.log,ask=promptValue,preflight=inspectLocal,connectApp=connect,save=writeProfile,signal}={}) {
  if(fs.existsSync(opts.dir))throw Error('该配置目录已存在。请运行 check，或为新机器人指定尚不存在的目录。');
  const cfg=reviewConfig(opts);
  const status=preflight(cfg);
  status.notes.forEach(announce);
  if(status.errors.length)throw Error(status.errors.join('\n'));
  cfg.feishu.appId=cfg.feishu.appId || await ask('本人的飞书应用 App ID：');
  if(!/^cli_[a-f\d]{16}$/i.test(cfg.feishu.appId))throw Error('App ID 格式无效。');
  const secret=await ask('本人的飞书应用 App Secret（输入隐藏）：',true);
  if(!secret||/[\r\n\0']/.test(secret))throw Error('App Secret 格式无效。');
  let app;
  const flow=pairingFlow(cfg,announce,()=>app.getBotOpenId());
  const abort=()=>flow.stop('设置已中止，可重新运行。');
  signal?.addEventListener('abort',abort,{once:true});
  try{
    if(signal?.aborted)throw Error('设置已中止。');
    app=await connectApp({...cfg.feishu,appSecret:secret},{onMessage:flow.onMessage});
    if(signal?.aborted)throw Error('设置已中止。');
    flow.begin();
    const ids=await flow.result;
    save(opts.dir,{...cfg,...ids},secret);
  }finally{
    flow.stop('配对连接已结束。');signal?.removeEventListener('abort',abort);await app?.close();
  }
  const quoted="'"+opts.dir.replaceAll("'",process.platform==='win32'?"''":"'\\''")+"'";
  announce('配对完成。请先检查，再启动：\nnode personal-setup.cjs check '+quoted+'\nnode pilot.cjs start '+quoted);
}

function check(dir,preflight=inspectLocal) {
  const cfg=JSON.parse(fs.readFileSync(path.join(dir,'config.json'),'utf8'));
  const env=parseEnv(fs.readFileSync(path.join(dir,'local.env'),'utf8'));
  const {errors,notes}=preflight(cfg);
  try{validateRequesterAccess(cfg);}catch(e){errors.push(e.message);}
  if(cfg.role!=='teacher'||!validReviewerName(cfg.reviewerName))errors.push('个人配置缺少有效的本人署名。');
  if(!/^cli_[a-f\d]{16}$/i.test(cfg.feishu?.appId)||!env[cfg.feishu?.appSecretEnv])errors.push('缺少个人应用凭据。');
  if(!/^ou_[a-zA-Z0-9]+$/.test(cfg.ownerOpenId)||!cfg.ownerTenant||cfg.ownerTenant==='pair-in-dm'||!/^oc_[a-zA-Z0-9]+$/.test(cfg.groupId))errors.push('个人和协作群配对信息不完整。');
  return {errors,notes};
}
async function managePermissions(dir,{ask=promptValue,announce=console.log}={}) {
  const cfg=JSON.parse(fs.readFileSync(path.join(dir,'config.json'),'utf8'));
  if(cfg.role!=='teacher' || !/^oc_[a-zA-Z0-9]+$/.test(cfg.groupId) || !/^ou_[a-zA-Z0-9]+$/.test(cfg.ownerOpenId) ||
    !cfg.ownerTenant || cfg.ownerTenant==='pair-in-dm')throw Error('请选择已完成本人和群配对的个人机器人目录。');
  if(cfg.requesterAdmin && !localPermissionsMode(cfg,dir))throw Error('此机器人由已配对的远程权限管理端管理，请在该端选择项目。');
  validateRequesterAccess(cfg);
  if(!localPermissionsMode(cfg,dir)){
    announce('此机器人使用配置文件里的静态授权。迁移会将现有授权完整复制到本机权限库，之后在这里管理；请先停止原机器人，再用新版启动。');
    if(await ask('输入「迁移」继续，其他输入取消：')!=='迁移'){announce('已取消。');return;}
  }
  const store=openProfileRequesterAdmin(cfg,dir,{importStatic:true});
  try{
    const snapshot=store.view(),people=snapshot.requesters.filter(p=>!p.owner);
    if(!people.length){announce('还没有其他提问人。请先启动新版机器人，让对方在绑定的群里从 @ 列表选中它，发送「登记 自己的称呼」，然后重运行本命令。');return;}
    announce('提问人（请核对本人账号对应的核验码）');
    people.forEach((p,i)=>announce((i+1)+'　'+(p.label || '未备注的提问人')+'　'+p.hint));
    const choice=await ask('提问人编号（回车取消）：');
    if(!choice){announce('已取消。');return;}
    const person=people[Number(choice)-1];
    if(!/^[1-9]\d*$/u.test(choice)||!person)throw Error('提问人编号无效。未保存权限。');
    announce('当前可用项目：'+(person.projects.join('、') || '无'));
    snapshot.projects.forEach((name,i)=>announce((i+1)+'　'+name));
    const input=await ask('输入允许使用的全部项目编号（如 1,3）；输入 0 清空，回车取消：');
    if(!input){announce('已取消。');return;}
    const numbers=input.split(/[,，]/u).map(s=>s.trim());
    if(input!=='0' && (new Set(numbers).size!==numbers.length || numbers.some(n=>!/^[1-9]\d*$/u.test(n) || Number(n)>snapshot.projects.length))){
      throw Error('项目编号无效或重复。未保存权限。');
    }
    const projects=input==='0'?[]:numbers.map(n=>snapshot.projects[Number(n)-1]);
    announce('请核对：'+(person.label||'未备注的提问人')+'　'+person.hint+'；保存后可用项目：'+(projects.join('、') || '无'));
    if(await ask('输入「保存」应用，其他输入取消：')!=='保存'){announce('已取消。');return;}
    const after=store.apply({revision:snapshot.revision,requesterId:person.id,projects});
    const saved=after.requesters.find(p=>p.id===person.id);
    announce('已保存。'+(saved.label||'未备注的提问人')+'　'+saved.hint+'　可用项目：'+(saved.projects.join('、') || '无'));
  }finally{store.close();}
}
async function main(){
  if(process.argv[2]==='--help'){console.log(usage);return;}
  const opts=options(process.argv.slice(2));
  if(opts.cmd==='permissions'){await managePermissions(opts.dir);return;}
  if(opts.cmd==='check'){
    const {errors,notes}=check(opts.dir);notes.forEach(x=>console.log(x));
    if(errors.length)throw Error(errors.join('\n'));
    console.log('个人配置、本机 CLI 和 SDK 检查通过。');return;
  }
  process.umask(0o077);
  const ac=new AbortController();const abort=()=>ac.abort();
  process.once('SIGINT',abort);process.once('SIGTERM',abort);
  try{await setup(opts,{signal:ac.signal});}
  finally{process.removeListener('SIGINT',abort);process.removeListener('SIGTERM',abort);}
}
module.exports={options,reviewConfig,inspectLocal,pairingFlow,setup,writeProfile,check,managePermissions};
if(require.main===module)main().catch(e=>{console.error(e.message);process.exitCode=1;});
