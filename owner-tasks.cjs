'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {createHash} = require('node:crypto');
const {execFile} = require('node:child_process');

const command = /^\/执行(?:\s|$)/u;
const timeout = 8 * 60 * 1000;

function fixedProjects(config) {
  const enabled = config.ownerExecutionProjects;
  if (!Array.isArray(enabled) || !enabled.length) throw Error('请指定本人可执行任务的固定项目');
  const projects = new Map();
  for (const entry of config.projectRoots || []) {
    const name = typeof entry === 'string' ? path.basename(entry) : entry.name;
    if (!enabled.includes(name)) continue;
    const dir = typeof entry === 'string' ? entry : entry.path;
    if (!path.isAbsolute(dir) || path.parse(dir).root === path.resolve(dir) ||
        path.resolve(dir) === os.homedir() || projects.has(name)) throw Error('执行项目目录或名称无效');
    projects.set(name, path.resolve(dir));
  }
  if (projects.size !== enabled.length) throw Error('执行项目必须逐一对应已配置的固定项目');
  return projects;
}

function rootIdentity(dir) {
  const real = fs.realpathSync.native(dir);
  if (path.relative(dir, real) !== '') throw Error('执行目录已被重定向');
  const stat = fs.statSync(dir, {bigint:true});
  if (!stat.isDirectory()) throw Error('执行项目目录不可用');
  return JSON.stringify([real, String(stat.dev), String(stat.ino), String(stat.birthtimeNs)]);
}

function permissionArgs() {
  // Windows implements path-specific read denials with shared sandbox-account ACLs.
  // Keep this bot's write boundary independent of other Codex installations.
  const rules = ['":tmpdir"="read"', '":slash_tmp"="read"'];
  if (process.platform !== 'win32') rules.push('":root"="deny"', '":minimal"="read"');
  return ['-c','default_permissions="feishu_project"','-c',
    'permissions.feishu_project={extends=":workspace",filesystem={' + rules.join(',') + '},network={enabled=false}}'];
}

function runProject(config, dir, instruction, signal) {
  const disabled = ['apps','plugins','hooks','memories','computer_use','browser_use','in_app_browser',
    'multi_agent','multi_agent_v2','remote_control','in_app_local_automation'];
  const args = ['--no-daemon','-a','never','exec','--ephemeral','--ignore-user-config','--ignore-rules',
    '--skip-git-repo-check', ...permissionArgs(), '-c','mcp_servers={}', '-c','web_search="disabled"',
    '-c','project_doc_max_bytes=0','-c','projects.'+JSON.stringify(dir)+'.trust_level="untrusted"',
    ...(process.platform==='win32'?['-c','windows.sandbox="elevated"']:[]),
    '--enable','skip_host_skill_discovery', ...disabled.flatMap(name=>['--disable',name]), '-'];
  const env = {};
  for (const key of ['PATH','HOME','CODEX_HOME','USERPROFILE','SystemRoot','LOCALAPPDATA','APPDATA',
    'TEMP','TMP','TMPDIR','ComSpec','PATHEXT','LANG']) if (process.env[key]) env[key]=process.env[key];
  return new Promise((resolve,reject)=>{
    const child = execFile(config.codexBin || 'codex',args,{cwd:dir,env,signal,timeout,
      windowsHide:true,maxBuffer:2*1024*1024,killSignal:'SIGKILL'}, (err,out)=>{
      if (err || !out.trim()) return reject(Error('执行未正常完成，请检查项目后再决定是否重新发起。'));
      resolve(out.trim().slice(0,3200));
    });
    child.stdin.on('error',()=>{});
    child.stdin.end('在当前项目执行以下本人指令，可修改项目文件及运行项目测试。只处理该项目，在最终答复中用中文说明实际改动和验证结果。\n'+instruction);
  });
}

function ownerTasks(config,db,chat,run=runProject) {
  const projects = fixedProjects(config);
  db.exec(`CREATE TABLE IF NOT EXISTS owner_project_tasks (
    event TEXT PRIMARY KEY, project TEXT NOT NULL, identity TEXT NOT NULL, instruction TEXT NOT NULL,
    status TEXT NOT NULL, started INTEGER, result TEXT NOT NULL DEFAULT '')`);
  const abort = new AbortController();
  let pending;
  function enqueue(m, question) {
    if (!command.test(question)) return false;
    if (m.senderType !== 'user' || m.chatType !== 'group' || m.chat !== config.groupId ||
        !m.id || !m.tenant || m.user !== config.ownerOpenId || m.tenant !== config.ownerTenant) return true;
    const body = question.slice('/执行'.length).trim();
    const name = [...projects.keys()].sort((a,b)=>b.length-a.length)
      .find(n=>body.startsWith(n) && /^\s/u.test(body.slice(n.length)));
    const instruction = name ? body.slice(name.length).trim() : '';
    let identity = '', result = '';
    if (instruction) {
      try { identity = rootIdentity(projects.get(name)); }
      catch { result = '项目目录不可用，请检查本机登记路径。'; }
    } else result = '用法：/执行 项目名 任务。可选项目：'+[...projects.keys()].join('、');
    db.prepare('INSERT OR IGNORE INTO owner_project_tasks(event,project,identity,instruction,status,result) VALUES(?,?,?,?,?,?)')
      .run(m.id,name || '',identity,instruction,result?'finished':'queued',result);
    return true;
  }
  async function processNext() {
    // A killed process may already have changed files. Never replay its command.
    db.prepare("UPDATE owner_project_tasks SET status='finished',result=? WHERE status='running' AND started<?")
      .run('任务中断，可能已有部分改动。请先检查项目。',Date.now()-timeout-60000);
    const job = db.prepare(`UPDATE owner_project_tasks SET status='running',started=?
      WHERE event=(SELECT event FROM owner_project_tasks WHERE status='queued' ORDER BY rowid LIMIT 1)
      AND NOT EXISTS(SELECT 1 FROM owner_project_tasks WHERE status='running') RETURNING *`).get(Date.now());
    if (job) {
      let result;
      try {
        const dir = projects.get(job.project);
        if (!dir || rootIdentity(dir)!==job.identity) result='项目授权或目录已变化，请重新发起任务。';
        else result=await run(config,dir,job.instruction,abort.signal);
      } catch { result='执行中断，可能已有部分改动。请先检查项目。'; }
      db.prepare("UPDATE owner_project_tasks SET status='finished',result=? WHERE event=? AND status='running'").run(result,job.event);
    }
    const reply = db.prepare("SELECT * FROM owner_project_tasks WHERE status='finished' ORDER BY rowid LIMIT 1").get();
    if (reply) {
      const key=createHash('sha256').update(JSON.stringify(['owner-task',config.feishu.appId,reply.event])).digest('hex').slice(0,40);
      await chat.dm(config.ownerOpenId,(reply.project?'项目任务 · '+reply.project+'\n':'')+reply.result,key);
      db.prepare("UPDATE owner_project_tasks SET status='sent' WHERE event=?").run(reply.event);
    }
  }
  return {enqueue, poll(){
    if (!pending && !abort.signal.aborted) pending=processNext().finally(()=>{pending=undefined;});
    return pending;
  },async stop(){abort.abort();await pending?.catch(()=>{});}};
}
module.exports = {ownerTasks,runProject,permissionArgs};
