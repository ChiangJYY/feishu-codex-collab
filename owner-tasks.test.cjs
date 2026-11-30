'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {ownerTasks}=require('./owner-tasks.cjs');

test('owner project tasks bind sender, tenant, group and fixed project, deduplicate execution across delivery failures', async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'owner-project-'));
  const db=new DatabaseSync(':memory:');
  t.after(()=>{db.close();fs.rmdirSync(dir);});
  const config={feishu:{appId:'test'},groupId:'group',ownerOpenId:'owner',ownerTenant:'tenant',
    projectRoots:[{name:'示例',path:dir}],ownerExecutionProjects:['示例']};
  const event={id:'original',senderType:'user',chat:'group',chatType:'group',user:'owner',tenant:'tenant'};
  const called=[],responses=[];
  let fail=true;
  const chat={async dm(user,body,key){assert.equal(user,'owner');responses.push({body,key});if(fail)throw Error('offline');}};
  const run=async(c,cwd,instruction)=>{called.push([cwd,instruction]);return '完成';};
  let tasks=ownerTasks(config,db,chat,run);
  for (const other of [{user:'other'},{tenant:'other'},{chat:'other'},{senderType:'app'},{chatType:'p2p'}])
    assert.equal(tasks.enqueue({...event,...other},'/执行 示例 测试'),true);
  assert.equal(tasks.enqueue(event,'普通提问'),false);
  await tasks.poll();
  assert.deepEqual(called,[]);
  tasks.enqueue(event,'/执行 示例 测试');
  tasks.enqueue(event,'/执行 示例 再次执行');
  await assert.rejects(tasks.poll(),/offline/);
  await tasks.stop();
  tasks=ownerTasks(config,db,chat,run);
  fail=false;
  tasks.enqueue(event,'/执行 示例 再次执行');
  await tasks.poll();
  assert.deepEqual(called,[[dir,'测试']]);
  assert.deepEqual(responses[0],responses[1]);
  tasks.enqueue({...event,id:'path'},'/执行 ../其他项目 测试');
  await tasks.poll();
  assert.match(responses.at(-1).body,/用法/);
  tasks.enqueue({...event,id:'removed'},'/执行 示例 修改');
  db.prepare('UPDATE owner_project_tasks SET identity=? WHERE event=?').run('replaced','removed');
  await tasks.poll();
  assert.match(responses.at(-1).body,/目录已变化/);
  assert.equal(called.length,1);
  await tasks.stop();
});
