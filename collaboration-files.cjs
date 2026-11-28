'use strict';
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {createHash}=require('node:crypto');
const {Transform}=require('node:stream');
const {pipeline}=require('node:stream/promises');
const {execFile}=require('node:child_process');
const {promisify}=require('node:util');
const {allowedPart}=require('./project-search.cjs');
const run=promisify(execFile);
const maxSize=48*1024*1024;
const shortKey=key=>createHash('sha256').update(key).digest('hex').slice(0,24);

function createFileInbox(config,db,chat,settings){
  db.exec(`CREATE TABLE IF NOT EXISTS attachment_plans(person TEXT,tenant TEXT,chat TEXT,project TEXT,stamp TEXT,expires INTEGER,
      PRIMARY KEY(person,tenant));
    CREATE TABLE IF NOT EXISTS attachment_receipts(message TEXT PRIMARY KEY,person TEXT,tenant TEXT,project TEXT,relative TEXT,
      bytes INTEGER,created INTEGER);`);
  const active=new Set();
  function plan(e,name){
    const p={openId:e.user,tenant:e.tenant}, scope=settings.scope(p);
    const root=scope.config.projectRoots.find(r=>r.name===name);
    if(!root || !settings.canUpload(root))return '该项目尚未为你开放收件。请核对「我的项目」并请负责人开启收件。';
    db.prepare('INSERT OR REPLACE INTO attachment_plans VALUES(?,?,?,?,?,?)').run(e.user,e.tenant,e.chat,name,scope.fingerprint,Date.now()+15*60000);
    return '接下来 15 分钟内，请在这个私聊发送一个 PDF、DOCX、XLSX、TXT、MD 或 CSV 附件（最多 48 MiB）。文件会保存到 '+name+' 的「协作收件」，该项目的其他授权成员也可以检索。';
  }
  const pkey=e=>JSON.stringify([e.tenant,e.user]);
  async function receive(e){
    const key=pkey(e);
    if(active.has(key))return '上一份附件正在收件，请在收到回执后再交下一份。';
    active.add(key);
    let temp;
    try {
      const scope=()=>settings.scope({openId:e.user,tenant:e.tenant});
      const existing=db.prepare('SELECT * FROM attachment_receipts WHERE message=? AND person=? AND tenant=?').get(e.id,e.user,e.tenant);
      if(existing)return scope().projectNames.includes(existing.project)?'已收件：'+existing.project+' | '+existing.relative:'项目权限已变更。';
      const intent=db.prepare('SELECT * FROM attachment_plans WHERE person=? AND tenant=? AND chat=?').get(e.user,e.tenant,e.chat);
      if(!intent || intent.expires<Date.now())return '请先私聊「交文件 项目目录名」，再发附件。';
      const current=scope(), root=current.config.projectRoots.find(r=>r.name===intent.project);
      const name=e.attachment.name.normalize('NFC');
      if(!root || !settings.canUpload(root) || current.fingerprint!==intent.stamp)return '项目授权已变化，请重新选择收件项目。';
      if(!allowedPart(name) || /[\\/:|<>\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(name) ||
         Buffer.byteLength(name)>140 || !/\.(pdf|docx|xlsx|txt|md|csv)$/i.test(name))return '请使用短文件名，支持 PDF、DOCX、XLSX、TXT、MD 和 CSV。';
      const usage=db.prepare('SELECT count(*) AS n, COALESCE(sum(bytes),0) AS total FROM attachment_receipts WHERE tenant=? AND person=? AND created>?').get(e.tenant,e.user,Date.now()-86400000);
      const limit=Math.min(maxSize,256*1024*1024-usage.total);
      if(usage.n>=16 || limit<=0)return '已到本账号近 24 小时收件上限。';
      temp=await fs.promises.mkdtemp(path.join(os.tmpdir(),'collaboration-file-'));
      const tempFile=path.join(temp,'payload');
      const stream=await chat.fileStream(e.id,e.attachment.key);
      let size=0;
      const bounded=new Transform({transform(buf,enc,cb){
        size+=buf.length;cb(size>limit?Error('附件超过收件限额'):null,buf);
      }});
      await pipeline(stream,bounded,fs.createWriteStream(tempFile,{flags:'wx',mode:0o600}),{signal:AbortSignal.timeout(90000)});
      if(!size)return '附件为空。';
      const fresh=scope(), latest=db.prepare('SELECT * FROM attachment_plans WHERE person=? AND tenant=?').get(e.user,e.tenant);
      if(fresh.fingerprint!==intent.stamp || !settings.canUpload(root) || latest?.project!==root.name ||
        latest.chat!==e.chat || latest.expires!==intent.expires || latest.expires<Date.now())return '收件授权或目标已变化，请重新选择项目。';
      const base=shortKey(e.id)+'-'+name;
      const realRoot=await fs.promises.realpath(root.path);
      const target=path.join(realRoot,'协作收件',base);
      for(const denied of [...(fresh.config.deniedSubroots||[]),...(fresh.config.deniedFiles||[])]){
        const real=await fs.promises.realpath(denied).catch(err=>{if(err.code!=='ENOENT')throw err;return path.resolve(denied);});
        const within=path.relative(real,target);
        if(!path.isAbsolute(within) && within!=='..' && !within.startsWith('..'+path.sep))return '该收件位置超出授权范围。';
      }
      // The helper anchors all writes to open directory descriptors and never replaces a user file.
      const rootStat=await fs.promises.stat(realRoot,{bigint:true});
      if(root.identity && root.identity!==require('./project-discovery.cjs').directoryIdentity(rootStat))return '项目目录已更换，请重新授权。';
      await run(config.projectPython || 'python3',[path.join(__dirname,'collaboration-inbox.py'),realRoot,String(rootStat.dev),
        String(rootStat.ino),base,tempFile],{timeout:20000,maxBuffer:4096});
      const relative='协作收件/'+base;
      db.prepare('INSERT OR IGNORE INTO attachment_receipts VALUES(?,?,?,?,?,?,?)').run(e.id,e.user,e.tenant,root.name,relative,size,Date.now());
      db.prepare('DELETE FROM attachment_plans WHERE person=? AND tenant=? AND expires=?').run(e.user,e.tenant,intent.expires);
      return '已收件：'+root.name+' | '+relative+'\n复制相对路径即可用于 /科研 复审 或 /科研 核稿。';
    }catch{return '收件未取得回执。请核对附件权限、格式和大小，再在当前私聊重试。';}
    finally{active.delete(key);if(temp)await fs.promises.rm(temp,{recursive:true,force:true});}
  }
  return {plan,receive};
}
module.exports={createFileInbox};
