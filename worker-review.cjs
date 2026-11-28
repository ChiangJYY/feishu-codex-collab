'use strict';
const {createHash} = require('node:crypto');

function recordEvidence(retrieval, scope, options = {}) {
  const safePath = value => typeof value === 'string' && value.length <= 2048 && !/[\\\x00-\x1f]/.test(value) &&
    !value.startsWith('/') && !value.split('/').some(piece => !piece || piece === '.' || piece === '..');
  const allowed = new Set(scope.projectNames);
  const sources=(retrieval?.sources || []).filter(s=>allowed.has(s.project) && safePath(s.path));
  const diagnostics = retrieval?.diagnostics;
  const distinct=new Map();
  for(const file of [...sources,...(diagnostics?.pdfCandidates || [])]){
    if(!allowed.has(file.project) || !safePath(file.path))continue;
    const key=JSON.stringify([file.project,file.path]);
    if(!distinct.has(key))distinct.set(key,file);
  }
  const candidates = [...distinct.values()].slice(0,12)
    .map(s => ({project:s.project,path:s.path,version:String(s.version || '').slice(0,180),
      locator:String(s.locator || '').slice(0,180),ref:String(s.ref || '').slice(0,12)}));
  const skipped = (diagnostics?.skipped || []).filter(s => allowed.has(s.project) && safePath(s.path)).slice(0,12)
    .map(s => ({project:s.project,path:s.path,reason:String(s.reason || '').slice(0,180)}));
  const projects = [...new Set([...(options.unknown || retrieval?.overview ? allowed : []),
    ...sources.map(s => s.project), ...(options.extraProjects || [])])];
  return {schema:1,projects,privateContext:!!options.privateContext,candidates,skipped,
    partial:!!retrieval?.partial,unavailable:!!retrieval?.unavailable,
    budget:!!diagnostics?.candidateLimitReached,ambiguous:!!diagnostics?.ambiguous,
    searched:(diagnostics?.projects || []).filter(name=>allowed.has(name)),scanned:retrieval?.scanned || {}};
}
function evidenceOf(row) {
  try { const item=JSON.parse(row.evidence); return item.schema===1 && Array.isArray(item.projects) ? item : null; } catch {return null;}
}
function groupAllowed(config, row, scope) {
  // Remote workers do not receive the authenticated questioner's application identity.
  if (!config.localDelivery) return true;
  const evidence=evidenceOf(row);
  const projects=evidence?.projects ?? scope.projectNames;
  if (evidence?.privateContext ?? !!scope.config.contextFile) return false;
  if (!projects.length) return true;
  const group=config.currentGroupShareProjects ? config.currentGroupShareProjects() : config.groupShareProjects;
  return Array.isArray(group) && projects.every(name=>group.includes(name));
}
function documentFor(config, project) {
  const token=config.currentProjectDocument ? config.currentProjectDocument(project)
    : Object.hasOwn(config.projectDocuments || {},project) ? config.projectDocuments[project] : null;
  return typeof token==='string' && /^[a-zA-Z0-9_-]{1,160}$/.test(token) ? token : null;
}
function searchDetails(row, scope) {
  const evidence=evidenceOf(row);
  if (!evidence) return '此版本没有保存检索明细。点击「重新检索」可生成新版本。';
  return ['本次提问授权的项目：'+(scope.projectNames.join('、') || '无'),
    '实际检索项目：'+(evidence.searched?.join('、') || '未记录'),
    ...(evidence.ambiguous?['找到多个可能的 PDF，请核对提交版本后选文件。']:[]),
    '本次检索候选文件：', ...evidence.candidates.map((s,i)=>
      (i+1)+'. '+s.project+' / '+s.path+(s.locator?' · '+s.locator:'')+(s.version?' · 版本 '+s.version:'')),
    ...(!evidence.candidates.length ? ['没有命中候选文件。'] : []),
    ...evidence.skipped.map(s=>'跳过 '+s.project+' / '+s.path+' · '+s.reason),
    ...(evidence.unavailable ? ['搜索服务暂不可用。'] : evidence.partial ? ['只完成了部分检索。'] : []),
    ...(evidence.budget ? ['本次扫描达到预算上限。'] : [])].join('\n').slice(0,12000);
}
function stableKey(...parts) {
  const hex=createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0,32);
  return hex.slice(0,8)+'-'+hex.slice(8,12)+'-4'+hex.slice(13,16)+'-a'+hex.slice(17,20)+'-'+hex.slice(20);
}
const statusNames={queued:'等待起草',ready:'等待投递审稿卡',review:'待你审核',editing:'待你改稿',needs_text:'起草失败，待处理',
  access_changed:'授权变化，需重查',approved:'已确认，等待提交',submitted:'已提交，等待发送回执',discarded:'待关闭',closed:'已放弃',
  published:'已送达',check_delivery:'发送结果待核对'};
function inbox(db, deliveryStatus, offset) {
  const rows=db.prepare("SELECT id,status,question FROM drafts ORDER BY CASE WHEN status IN ('review','editing','needs_text','access_changed') THEN 0 WHEN status IN ('closed','submitted') THEN 2 ELSE 1 END,rowid DESC LIMIT 11 OFFSET ?").all(offset);
  const items=rows.slice(0,10).map(row=>{
    const receipt=row.status==='submitted' && deliveryStatus?.(row.id);
    const status=receipt && ['published','check_delivery'].includes(receipt.state) ? receipt.state : row.status;
    const where=status==='published' ? (receipt.destination==='requester' ? '（提问人私聊）':'（群里）') : '';
    return (statusNames[status] || status)+where+'　'+row.question.replace(/\s+/g,' ').slice(0,56)+'\n'+row.id;
  });
  return ['我的待办与发送记录',...items,...(!rows.length ? ['暂无记录。']:['打开原消息：原帖 编号']),
    ...(rows.length>10?['下一页：我的待办 '+(offset/10+2)]:[])].join('\n\n');
}
module.exports={recordEvidence,evidenceOf,groupAllowed,documentFor,searchDetails,stableKey,inbox};
