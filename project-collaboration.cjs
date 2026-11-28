'use strict';
const path=require('node:path');
const {createHash}=require('node:crypto');
const {scopeForRequester}=require('./requester-policy.cjs');

function projectCollaboration(config,db) {
  db.exec(`CREATE TABLE IF NOT EXISTS project_preferences(binding TEXT PRIMARY KEY, shared INTEGER, document TEXT, uploads INTEGER);
    CREATE TABLE IF NOT EXISTS collaboration_members(person TEXT, tenant TEXT, hint TEXT UNIQUE, PRIMARY KEY(person,tenant));
    CREATE TABLE IF NOT EXISTS collaboration_commands(event TEXT PRIMARY KEY, response TEXT);`);
  if(!db.prepare('PRAGMA table_info(project_preferences)').all().some(f=>f.name==='document_url')){
    db.exec('ALTER TABLE project_preferences ADD COLUMN document_url TEXT');
  }
  const owner=p=>p.openId===config.ownerOpenId && p.tenant===config.ownerTenant;
  function scope(p) {
    const catalog=config.currentProjectCatalog?.();
    const access=catalog ? catalog.requesterAccess : config.currentRequesterAccess ? config.currentRequesterAccess() : config.requesterAccess;
    if(config.currentRequesterAccess && !access)throw Error('成员权限暂时无法读取');
    const result=scopeForRequester({...config,...catalog,requesterAccess:access},p);
    if(config.requesterEpoch)result.fingerprint+='.'+config.requesterEpoch(p);
    return result;
  }
  const all=()=>scope({openId:config.ownerOpenId,tenant:config.ownerTenant}).config.projectRoots;
  const key=r=>JSON.stringify([r.name,path.resolve(r.path),r.identity || 'fixed']);
  const get=r=>db.prepare('SELECT * FROM project_preferences WHERE binding=?').get(key(r)) || {};
  function sharing() {
    const roots=all();
    return roots.filter(r=>get(r).shared ?? config.groupShareProjects?.includes(r.name) ?? false).map(r=>r.name);
  }
  function document(name) {
    const r=all().find(x=>x.name===name);
    if(r)return get(r).document ?? (Object.hasOwn(config.projectDocuments || {},name)?config.projectDocuments[name]:undefined);
  }
  function documentUrl(name,token){
    const root=all().find(r=>r.name===name), pref=root && get(root);
    if(pref?.document===token && pref.document_url)return pref.document_url;
  }
  function canUpload(r) {return Boolean(get(r).uploads ?? config.uploadProjects?.includes(r.name));}
  function configure(field,r,value) {
    if(!['shared','document','uploads'].includes(field))throw Error('未知设置');
    db.prepare('INSERT INTO project_preferences(binding,'+field+') VALUES(?,?) ON CONFLICT(binding) DO UPDATE SET '+field+'=excluded.'+field).run(key(r),value);
  }
  function hint(p){
    if(config.requesterSelfHint)return config.requesterSelfHint(p);
    return db.prepare('SELECT hint FROM collaboration_members WHERE person=? AND tenant=?').get(p.openId,p.tenant)?.hint;
  }
  function register(p,label) {
    if(config.observeRequester)config.observeRequester(p,label);
    if(!config.requesterSelfHint){
      const v=createHash('sha256').update(JSON.stringify([config.feishu.appId,p.tenant,p.openId])).digest('hex').slice(0,8).toUpperCase();
      db.prepare('INSERT OR IGNORE INTO collaboration_members VALUES(?,?,?)').run(p.openId,p.tenant,v.slice(0,4)+'-'+v.slice(4));
    }
  }
  const display=r=>config.projectDisplayName?.(r) ?? r.name;
  function memberInfo(p) {
    const code=hint(p);
    if(!code && !owner(p))return '请先在绑定群中 @ 机器人，发送「登记 你的称呼」。';
    const names=scope(p).config.projectRoots.map(display);
    return [code?'已登记 · 核验码 '+code:'本人审核账号',names.length?'可用项目（目录名在前）\n'+names.join('\n'):'等待分配项目。请把核验码私下交给项目负责人。',
      '随时私聊「我的项目」查看最新授权，发送「帮助」查看用法，发送「使用手册」领取 PDF。'].join('\n');
  }
  const help='项目协作 · 私聊「我的项目」看授权。群里 @ 机器人提问，在同一帖 @ 追问。\n交材料：私聊「交文件 项目目录名」，按提示发送附件。\n完整说明：私聊「使用手册」领取 PDF。\n工作菜单：/科研\n审核人：我的待办、/管理';
  const adminHelp='项目管理（仅限本人私聊）\n/管理 项目列表\n/管理 别名 项目 | 显示名\n/管理 追加授权 核验码 | 项目 | 确认\n/管理 允许发群 项目 | 确认\n/管理 禁止发群 项目 | 确认\n/管理 开启收件 项目 | 确认\n/管理 关闭收件 项目 | 确认\n/管理 绑定文档 项目 | 已有飞书 docx 链接或文档 token | 确认\n/管理 解绑文档 项目 | 确认\n取消成员授权请在项目选择器保存其完整项目列表。';
  function manage(text) {
    const cmd=text.replace(/^\/管理\s*/u,'');
    if(!cmd)return adminHelp;
    const roots=all();
    if(cmd==='项目列表')return roots.map(r=>{
      const pref=get(r), shared=pref.shared ?? config.groupShareProjects?.includes(r.name);
      const doc=pref.document ?? config.projectDocuments?.[r.name];
      return display(r)+'　'+(shared?'可发群':'仅私聊')+'　'+(canUpload(r)?'收件开':'收件关')+'　'+(doc?'有项目文档':'未绑文档');
    }).join('\n') || '还没有可选项目。';
    const word=cmd.match(/^(别名|追加授权|允许发群|禁止发群|开启收件|关闭收件|绑定文档|解绑文档)\s+([\s\S]+)$/u);
    if(!word)throw Error(adminHelp);
    const op=word[1], args=word[2].split(/[|｜]/u).map(v=>v.trim());
    if(op!=='别名' && args.pop()!=='确认')throw Error('请核对后在命令末尾加「 | 确认」。');
    if(op==='追加授权'){
      if(!config.addProjectGrant || args.length!==2)throw Error('请在权限管理端按核验码授权，或使用 /管理 中的完整命令。');
      return '已追加授权 '+config.addProjectGrant(args[0],args[1])+'。原审稿卡可点「重新查证」。';
    }
    const r=roots.find(r=>r.name===args[0]);
    if(!r)throw Error('项目不存在，请用「/管理 项目列表」核对目录名。');
    if(op==='别名'){
      if(args.length!==2 || !config.setProjectAlias)throw Error('请启用成员权限管理并提供目录名与显示名。');
      config.setProjectAlias(r.name,args[1]);return '已保存显示名：'+display(r);
    }
    if(op==='绑定文档'){
      let token=args[1], originalUrl='';
      if(token?.startsWith('https://')){
        const url=new URL(token);
        if(url.username || url.password || url.port || !/(^|\.)(feishu\.cn|larksuite\.com)$/i.test(url.hostname))throw Error('请提供飞书云文档链接。');
        token=/^\/docx\/([a-zA-Z0-9]+)\/?$/.exec(url.pathname)?.[1];originalUrl=url.origin+url.pathname.replace(/\/$/,'');
      }
      if(args.length!==2 || !/^[a-zA-Z0-9]{8,100}$/.test(token||''))throw Error('请提供已有 docx 文档链接或 token。');
      db.prepare('INSERT INTO project_preferences(binding,document,document_url) VALUES(?,?,?) ON CONFLICT(binding) DO UPDATE SET document=excluded.document,document_url=excluded.document_url').run(key(r),token,originalUrl);return '已绑定项目文档。首次写入请核对文档可见范围，并授予机器人编辑权限。';
    }
    if(args.length!==1)throw Error(adminHelp);
    if(op==='解绑文档')configure('document',r,'');
    else if(op.endsWith('发群'))configure('shared',r,Number(op==='允许发群'));
    else configure('uploads',r,Number(op==='开启收件'));
    return '已保存：'+r.name+' · '+op;
  }
  function resolveMember(code){
    return config.resolveMember?.(code) ?? db.prepare('SELECT person AS openId,tenant FROM collaboration_members WHERE hint=?').get(code.toUpperCase());
  }
  return {scope,register,hint,memberInfo,help,adminHelp,manage,owner,canUpload,sharing,document,documentUrl,resolveMember};
}
module.exports={projectCollaboration};
