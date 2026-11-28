'use strict';
const {documentFor,evidenceOf,stableKey,recordEvidence}=require('./worker-review.cjs');

// The target, body and confirmation are immutable for each reviewed version.
function documentRecords(db, config, adapters, get, scopeOf, current) {
  db.exec(`CREATE TABLE IF NOT EXISTS project_records (
    job TEXT NOT NULL, version INTEGER NOT NULL, project TEXT NOT NULL, target TEXT NOT NULL,
    text TEXT NOT NULL, token TEXT NOT NULL, stage TEXT NOT NULL, card TEXT NOT NULL DEFAULT '',
    chat TEXT NOT NULL DEFAULT '', block TEXT NOT NULL DEFAULT '', notice INTEGER NOT NULL DEFAULT 0,
    attempted INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(job,version));
  CREATE TABLE IF NOT EXISTS external_project_records (
    id TEXT NOT NULL, version INTEGER NOT NULL, project TEXT NOT NULL, originalId TEXT NOT NULL,
    requesterOpenId TEXT NOT NULL, requesterTenant TEXT NOT NULL, body TEXT NOT NULL,
    accessStamp TEXT NOT NULL, evidence TEXT NOT NULL, PRIMARY KEY(id,version))`);
  const columns=db.prepare('PRAGMA table_info(project_records)').all().map(r=>r.name);
  for(const name of ['failures','nextAttempt'])if(!columns.includes(name)){
    db.exec('ALTER TABLE project_records ADD COLUMN '+name+' INTEGER NOT NULL DEFAULT 0');
  }
  const select=(id,version)=>db.prepare('SELECT * FROM project_records WHERE job=? AND version=?').get(id,version);
  function documentUrl(entry){
    const supplied=config.currentProjectDocumentUrl?.(entry.project,entry.target);
    return typeof supplied==='string' && supplied.startsWith('https://') ? supplied.split('#')[0] : 'https://www.feishu.cn/docx/'+entry.target;
  }
  function original(id,version) {
    const draft=get(id);
    if (draft) return draft;
    const row=db.prepare('SELECT * FROM external_project_records WHERE id=? AND version=? AND version=(SELECT MAX(version) FROM external_project_records WHERE id=?)').get(id,version,id);
    return row && {...row,status:'review',question:'归档已验收记录 '+row.originalId};
  }
  const usable=row=>row && ['review','approved','submitted'].includes(row.status);
  function binding(row) {
    if (!usable(row)) return;
    const scope=scopeOf(row), proof=evidenceOf(row);
    if (!current(row,scope) || !proof || proof.privateContext || proof.projects.length!==1) return;
    const project=proof.projects[0];
    if (!scope.projectNames.includes(project)) return;
    const target=documentFor(config,project);
    if (target) return {project,target};
  }
  function request(row) {
    const bound=binding(row);
    if (!bound) return '请检查项目授权和文档绑定。每次只能归档单个项目的答复。';
    const token=stableKey('doc-record',config.feishu.appId,row.id,row.version,bound.target);
    const text='项目：'+bound.project+'\n问题：'+row.question+'\n\n'+row.body+'\n\n审稿编号 '+row.id+' · 版本 '+row.version;
    const receipt=select(row.id,row.version);
    if(receipt?.stage==='done') return '已写入并核对过这条项目记录。';
    if(receipt?.stage==='uncertain')return '该版本已有写入尝试，请先核对目标文档中的审稿编号。';
    if(receipt?.stage==='invalid')return '旧预览已停止，请重新生成版本并核对绑定。';
    if(receipt && receipt.target!==bound.target) return '项目文档已换绑，请重新检索生成新审稿版本。';
    db.prepare("INSERT OR IGNORE INTO project_records(job,version,project,target,text,token,stage) VALUES (?,?,?,?,?,?,'requested')")
      .run(row.id,row.version,bound.project,bound.target,text,token);
    return '已请求私聊预览，请核对目标文档和全文。';
  }
  function queueRecord({id,project,text,principal,eventId,revision=1}) {
    if (typeof id!=='string' || !/^[A-Za-z0-9_-]{1,100}$/.test(id) || !Number.isSafeInteger(revision) || revision<1 ||
        typeof text!=='string' || !text.trim() || text.length>5000 || typeof eventId!=='string' || !eventId ||
        !principal?.openId || !principal.tenant) throw Error('项目归档的编号、版本或内容无效。');
    const row={id:'record-'+stableKey('research',id),version:revision,requesterOpenId:principal.openId,requesterTenant:principal.tenant};
    const scope=scopeOf(row);
    if(!scope.projectNames.includes(project) || !documentFor(config,project))throw Error('对应项目未授权或未绑定文档。');
    db.exec('BEGIN IMMEDIATE');
    try {
      const evidence=recordEvidence(null,scope,{extraProjects:[project]});
      db.prepare('INSERT OR IGNORE INTO external_project_records VALUES(?,?,?,?,?,?,?,?,?)')
        .run(row.id,revision,project,id,principal.openId,principal.tenant,text,scope.fingerprint,JSON.stringify(evidence));
      const saved=original(row.id,revision);
      if(!saved || saved.project!==project || saved.requesterOpenId!==principal.openId || saved.requesterTenant!==principal.tenant ||
        saved.body!==text || saved.accessStamp!==scope.fingerprint)throw Error('归档记录版本或授权已变化，请核对最新版。');
      const result=request(saved);db.exec('COMMIT');return result;
    }catch(error){db.exec('ROLLBACK');throw error;}
  }
  function confirm(e) {
    const entry=select(e.id,e.version);
    if (!entry || entry.card!==e.message || entry.chat!==e.chat || entry.stage!=='preview') return '此文档预览已处理或失效。';
    const row=original(e.id,e.version);
    if (binding(row)?.target!==entry.target || row.version!==e.version) return '文档、草稿或授权已变化，请重新预览。';
    db.prepare("UPDATE project_records SET stage='confirmed' WHERE job=? AND version=? AND stage='preview'").run(e.id,e.version);
    return '已确认写入项目文档。';
  }
  async function flush(closed) {
    const rows=db.prepare("SELECT * FROM project_records WHERE (stage IN ('requested','confirmed','writing','written') OR notice=1) AND nextAttempt<=? ORDER BY rowid").all(Date.now());
    for(const entry of rows){
      if(closed()) return;
      try {
      const row=original(entry.job,entry.version);
      const set=(stage, notice=0)=>db.prepare('UPDATE project_records SET stage=?,notice=? WHERE job=? AND version=?').run(stage,notice,entry.job,entry.version);
      if (entry.notice){
        const msg=entry.stage==='done'?'已写入并回读核对　'+entry.project+'\n'+documentUrl(entry)+'#'+entry.block:
          entry.stage==='invalid'?'草稿、授权或目标文档已变化，文档操作已停止。':'文档写入结果待核对，请用审稿编号在目标文档中核对记录。';
        await adapters.chat.dm(config.ownerOpenId,msg,stableKey('doc-notice',entry.token,entry.stage));
        set(entry.stage,0);continue;
      }
      if (row?.version!==entry.version || binding(row)?.target!==entry.target){set('invalid',1);continue;}
      if(entry.stage==='requested'){
        const card=await adapters.chat.reviewPrivate(config.ownerOpenId,{
          id:row.id,version:row.version,group:entry.project,question:row.question,
          title:'确认写入项目文档',authorization:'目标文档：'+documentUrl(entry),
          body:entry.text,actions:[{action:'doc_confirm',label:'确认写入这篇文档'}]},stableKey('doc-preview',entry.token));
        if (!card?.id || !card.chat) throw Error('文档确认卡缺少回执');
        db.prepare("UPDATE project_records SET stage='preview',card=?,chat=? WHERE job=? AND version=? AND stage='requested'").run(card.id,card.chat,entry.job,entry.version);
        continue;
      }
      if(entry.stage!=='written'){
        // A timeout may follow a successful write. Only retry within the API's short
        // deduplication window, with the same stable client token and payload.
        const now=Date.now();
        if(entry.attempted && now-entry.attempted>=5*60*1000){set('uncertain',1);continue;}
        db.prepare("UPDATE project_records SET stage='writing',attempted=CASE WHEN attempted=0 THEN ? ELSE attempted END WHERE job=? AND version=?").run(now,entry.job,entry.version);
        const result=await adapters.chat.appendProjectRecord({documentId:entry.target,text:entry.text,token:entry.token});
        if(!/^[a-zA-Z0-9_-]{1,160}$/.test(result?.blockId || '')) throw Error('文档写入缺少块回执');
        entry.block=result.blockId;
        db.prepare("UPDATE project_records SET stage='written',block=? WHERE job=? AND version=?").run(entry.block,entry.job,entry.version);
      }
      const found=await adapters.chat.readProjectRecord({documentId:entry.target,blockId:entry.block});
      if ((typeof found==='string'?found:found?.text)!==entry.text){set('uncertain',1);continue;}
      set('done',1);
      } catch {
        // A failure in one optional document cannot stop group deliveries or other records.
        const failures=entry.failures+1;
        if(failures>=5 && !entry.notice){
          db.prepare("UPDATE project_records SET stage='uncertain',notice=1,failures=0,nextAttempt=0 WHERE job=? AND version=?").run(entry.job,entry.version);
        }else{
          db.prepare('UPDATE project_records SET failures=?,nextAttempt=? WHERE job=? AND version=?')
            .run(failures,Date.now()+Math.min(60000,1000*2**Math.min(failures,6)),entry.job,entry.version);
        }
      }
    }
  }
  return {request,confirm,flush,binding,queueRecord};
}
module.exports={documentRecords};
