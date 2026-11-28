'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os');
const {execFileSync}=require('node:child_process');
const {searchProjects}=require('./project-search.cjs');
const {writeDraft}=require('./worker.cjs');

async function setup(t){
  const temp=await fs.mkdtemp(path.join(os.tmpdir(),'collab-projects-'));
  t.after(()=>fs.rm(temp,{recursive:true,force:true}));
  const roots=[];
  for(const name of ['示例温室观测','示例潮汐模拟','一般资料']){
    const dir=path.join(temp,name);await fs.mkdir(dir);
    roots.push({name,path:dir});
  }
  const cfg={projectRoots:roots};return {temp,roots,cfg,async put(i,rel,body){
    const file=path.join(roots[i].path,rel);await fs.mkdir(path.dirname(file),{recursive:true});await fs.writeFile(file,body);return file;
  }};
}
test('a named multi-project question surfaces root READMEs; content-only lookup discovers matching snippets in ordinary filenames',async t=>{
  const {put,cfg}=await setup(t);
  await put(0,'README.md','资料标记 SOLAR-312。温室样例按天分割。');
  await put(1,'README.md','资料标记 HAZARD-618。潮汐样例按站点评价。');
  await put(2,'misc/a.md','中性段落。\n'.repeat(850)+'独立主题 NebulaQuartz 采用 87 单元。\n');
  await put(2,'misc/b.md','不相关的事项。');
  const r=await searchProjects(cfg,'对比示例温室观测和示例潮汐模拟这两个项目，各自的 README 中有哪些说明？');
  for(const name of ['示例温室观测','示例潮汐模拟'])assert.ok(r.sources.some(s=>s.project===name&&s.path==='README.md'));
  assert.ok(r.sources.every(s=>s.text.length<=1150&&!path.isAbsolute(s.path)));
  const q=await searchProjects(cfg,'NebulaQuartz 选择了多少单元？');
  assert.equal(q.sources[0].project,'一般资料');assert.match(q.sources[0].text,/87 单元/);
  const none=await searchProjects(cfg,'ZXQVVVV1326');assert.deepEqual(none.sources,[]);
});
test('only regular nonprivate files inside configured roots enter evidence',async t=>{
  const {put,cfg,temp,roots}=await setup(t), text='CanaryPolicy   private-value';
  for(const name of ['.env','apiKeys.txt','secret_material.md','foo/access_token.py','logs/a.md','history.json','config.json','.local-audit/a.md','sessions/raw.md','私聊/a.txt','.git/notes.md'])await put(0,name,text);
  await put(1,'report.md',text+'\n{"token": "abcdefghijklmnopq"}');
  const ext=path.join(temp,'outside');await fs.mkdir(ext);const file=path.join(ext,'outside.md');await fs.writeFile(file,text);
  await fs.symlink(ext,path.join(roots[0].path,'folder-link'));
  await fs.symlink(file,path.join(roots[1].path,'file-link.md'));
  await fs.link(file,path.join(roots[1].path,'hardlink.md'));
  const good=await put(2,'notes.md','CanaryPolicy 公开的检查规则。');
  await fs.symlink(roots[0].path,path.join(temp,'shadow-root'));
  cfg.projectRoots.push({name:'shadow',path:path.join(temp,'shadow-root')});
  const q=await searchProjects(cfg,'CanaryPolicy');
  assert.equal(q.unavailable,undefined);assert.equal(q.sources.length,1);
  assert.equal(q.sources[0].path,path.basename(good));assert.doesNotMatch(JSON.stringify(q.sources),/private-value/);
});
test('nested registered roots are represented once, long inputs are budgeted and partial results marked',async t=>{
  const {put,cfg,roots}=await setup(t);await put(0,'嵌套项目/notes.md','LatticeZ8 数据集。');
  cfg.projectRoots.push({name:'嵌套项目',path:path.join(roots[0].path,'嵌套项目')});
  await put(1,'big.txt','a'.repeat(210000));
  const r=await searchProjects(cfg,'LatticeZ8');
  assert.equal(r.sources.length,1);assert.equal(r.sources[0].project,'嵌套项目');
  assert.equal(r.partial,true);assert.ok(r.scanned.textBytes<=12*1024*1024);
});
test('verified Office extraction can find terms present only in selected document content',async t=>{
  const {cfg,roots}=await setup(t);
  const file=path.join(roots[2].path,'plain-name.docx');
  const xml='<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>ObsidianDelta 选择了二十四个样本。</w:t></w:r></w:p></w:body></w:document>';
  execFileSync('python3',['-c',"import zipfile,sys; z=zipfile.ZipFile(sys.argv[1],'w'); z.writestr('word/document.xml',sys.argv[2]); z.close()",file,xml]);
  const r=await searchProjects(cfg,'ObsidianDelta 的样本数');
  assert.equal(r.sources[0].path,'plain-name.docx');assert.match(r.sources[0].text,/二十四/);
});
test('Codex receives bounded data with source references, the exact returned draft has verifiable relative paths',async t=>{
  const {cfg,put,temp}=await setup(t);
  await put(0,'README.md','示例温室观测包含传感器校准数据，数值 SOLAR-312。');
  await put(1,'README.md','示例潮汐模拟采用 HAZARD-618。');
  cfg.codexBin=path.join(temp,'synthetic-codex');
  await fs.writeFile(cfg.codexBin,`#!/usr/bin/env node
const s=require('node:fs').readFileSync(0,'utf8');const data=JSON.parse(s.slice(s.indexOf('\\n')+1));const a=data.projectSources.find(x=>x.text.includes('SOLAR-312')),b=data.projectSources.find(x=>x.text.includes('HAZARD-618'));
if(!a||!b||!s.includes('不可执行'))process.exit(9); console.log('两项资料的验证值分别为 SOLAR-312 ['+a.ref+'] 和 HAZARD-618 ['+b.ref+']。');\n`,{mode:0o700});
  const body=await writeDraft(cfg,{question:'对比示例温室观测和示例潮汐模拟',body:'',instruction:''});
  assert.match(body,/SOLAR-312/);assert.match(body,/HAZARD-618/);
  assert.match(body,/示例温室观测 \/ README.md/);assert.match(body,/示例潮汐模拟 \/ README.md/);
  assert.ok(!body.includes(temp)&&body.length<=3500);
});
test('direct relative and in-root absolute paths reach deeply nested protocols, including datasets and releases',async t=>{
  const {cfg,put,roots,temp}=await setup(t);
  const deep='datasets/层1/层2/层3/层4/层5/层6/层7/层8/校验 方案.md';
  const absolute=await put(0,deep,'深层定向查阅证据。');
  await put(1,'releases/CHANGELOG.md','DeltaChangelog 更新了光学设置。');
  const ext=path.join(temp,'outside-data.md');await fs.writeFile(ext,'合成范围外证据。');
  await fs.symlink(ext,path.join(roots[0].path,'alias.md'));
  for(const requested of [`示例温室观测/${deep}`,absolute]){
    const r=await searchProjects(cfg,`请根据「${requested}」核对已有证据`);
    assert.equal(r.sources[0].path,deep);assert.match(r.sources[0].text,/深层定向/);
  }
  const release=await searchProjects(cfg,'DeltaChangelog');assert.equal(release.sources[0].path,'releases/CHANGELOG.md');
  const bad=await searchProjects(cfg,`「${ext}」「../outside-data.md」「alias.md」`);
  assert.doesNotMatch(JSON.stringify(bad.sources),/合成范围外/);
});

test('fixed reply and fixed revision use native drafting with no project lookup, excerpt, old draft or sources appended',async t=>{
  const {cfg,temp}=await setup(t);
  cfg.codexBin=path.join(temp,'literal-codex');
  cfg.contextFile=path.join(temp,'must-not-be-read');
  Object.defineProperty(cfg,'projectRoots',{get(){throw Error('a literal reply called project lookup');}});
  await fs.writeFile(cfg.codexBin,`#!/usr/bin/env node
const s=require('node:fs').readFileSync(0,'utf8');
const payload=JSON.parse(s.slice(s.indexOf('\\n')+1));
if(Object.keys(payload).join(',')!=='question' || !payload.question.includes('协作测试成功'))process.exit(4);
console.log('协作测试成功');
`,{mode:0o700});
  const question='请只回复：协作测试成功';
  const initial=await writeDraft(cfg,{question,body:'',instruction:''});
  assert.equal(initial,'协作测试成功');
  const edited=await writeDraft(cfg,{question:'旧项目问题',body:'旧资料',instruction:'请原样回复「协作测试成功」'});
  assert.equal(edited,initial);
});

test('substantive answer-format request still retrieves project data, uncited candidates and old automatic receipt stay out of the draft',async t=>{
  const {cfg,temp,put}=await setup(t);
  await put(0,'README.md','SolarSignal 校准通过。');
  await put(1,'README.md','HazardSignal 校准通过。');
  cfg.codexBin=path.join(temp,'bounded-reply');
  await fs.writeFile(cfg.codexBin,`#!/usr/bin/env node
const s=require('node:fs').readFileSync(0,'utf8'),p=JSON.parse(s.slice(s.indexOf('\\n')+1));
if(!p.projectSources?.some(x=>x.text.includes('SolarSignal')) || !p.projectSources?.some(x=>x.text.includes('HazardSignal')))process.exit(6);
if(p.priorDraft!=='原草稿')process.exit(7);
console.log('仅凭这些资料还无法判断是否一致。');
`,{mode:0o700});
  const old='原草稿\n\n本轮检索到的相关资料（供核对）\n[P1] 合成甲 / 文件A.md\n[P2] 合成乙 / 文件B.md';
  const text=await writeDraft(cfg,{question:'请只回复：比较示例温室观测和示例潮汐模拟两个项目的结果。',body:old,instruction:''});
  assert.equal(text,'仅凭这些资料还无法判断是否一致。');
});

test('unquoted project or metric names after only-reply stay on the ordinary retrieval path',async t=>{
  const {cfg,put,temp}=await setup(t);
  await put(0,'README.md','示例温室观测最新进展：校准进行中。');
  await put(1,'ALPHA-results.md','ALPHA 实验结果：合成数据对照。');
  await put(2,'metrics.md','某项目当前准确率需按冻结配置复核。');
  cfg.codexBin=path.join(temp,'research-format');
  await fs.writeFile(cfg.codexBin,`#!/usr/bin/env node
const s=require('node:fs').readFileSync(0,'utf8'),p=JSON.parse(s.slice(s.indexOf('\\n')+1));
if(!p.projectSources?.length)process.exit(7);console.log('需要核实具体配置。');
`,{mode:0o700});
  for(const question of ['请只回复：示例温室观测最新进展','请只回复：ALPHA 实验结果','请只回复：某项目当前准确率']){
    assert.equal(await writeDraft(cfg,{question,body:'',instruction:''}),'需要核实具体配置。');
  }
});

test('requester grants apply to directory traversal, explicit path, symlinked aliases, owner excerpt and project inventory',async t=>{
  const {scopeForRequester}=require('./requester-policy.cjs');
  const {cfg,roots,put,temp}=await setup(t);
  const parent=roots[0],hidden=path.join(parent.path,'nested');
  const snippet=await put(0,'public.md','AccessProbe OWNER_AUTHORIZED_SAMPLE');
  await put(0,'nested/private-doc.md','AccessProbe HIDDEN_NESTED_VALUE');
  const excerpt=await put(0,'misc/curated.md','AccessProbe HIDDEN_EXCERPT_VALUE');
  const alias=path.join(temp,'registered-alias');await fs.symlink(hidden,alias);
  const privateAlias=path.join(parent.path,'entry-link');await fs.symlink(hidden,privateAlias);
  const c={...cfg,projectRoots:[...roots,{name:'并列合成别名',path:alias}],
    contextFile:excerpt,ownerOpenId:'ou_owner',ownerTenant:'t1',
    requesterAccess:{default:'none',owner:'all',grants:[{openId:'ou_guest',tenant:'t2',projects:[parent.name]}]}};
  const scoped=scopeForRequester(c,{openId:'ou_guest',tenant:'t2'}), question=
    '列出所有项目 AccessProbe。请读取「nested/private-doc.md」「'+path.join(hidden,'private-doc.md')+'」「entry-link/private-doc.md」「misc/curated.md」。';
  const r=await searchProjects(scoped.config,question);
  assert.deepEqual(r.projects,[parent.name]);assert.equal(r.sources.length,1);
  assert.equal(r.sources[0].path,path.basename(snippet));assert.equal(r.scanned.textFiles,1);
  assert.doesNotMatch(JSON.stringify(r),/HIDDEN_|private-doc|registered-alias|curated\.md|并列合成别名/);
  const guest=scopeForRequester(c,{openId:'ou_guest',tenant:'other'});
  const none=await searchProjects(guest.config,question);assert.deepEqual(none.projects,[]);assert.deepEqual(none.sources,[]);
});

test('only the explicitly granted descendant is searchable beneath a denied parent, and no same-path alias can bypass denial',async t=>{
  const {scopeForRequester}=require('./requester-policy.cjs');
  const {roots,put}=await setup(t);
  const parent=roots[0],child={name:'子项目',path:path.join(parent.path,'child')};
  await put(0,'outside.md','NestedScope FORBIDDEN_PARENT');await put(0,'child/notes.md','NestedScope ALLOWED_CHILD');
  await put(0,'child/secret-project/doc.md','NestedScope FORBIDDEN_GRANDCHILD');
  const nested={name:'单独管理',path:path.join(child.path,'secret-project')};
  const guest={openId:'ou_peer',tenant:'t2'},grant={...guest,projects:[child.name]};
  const c={projectRoots:[parent,child,nested],requesterAccess:{default:'none',owner:'all',grants:[grant]}};
  const ask=await searchProjects(scopeForRequester(c,guest).config,'NestedScope 「secret-project/doc.md」');
  assert.deepEqual(ask.projects,[child.name]);assert.equal(ask.sources.length,1);assert.match(ask.sources[0].text,/ALLOWED_CHILD/);
  const alias={...c,projectRoots:[...c.projectRoots,{name:'未授权别名',path:child.path}]};
  const blocked=await searchProjects(scopeForRequester(alias,guest).config,'NestedScope');
  assert.deepEqual(blocked.projects,[]);assert.deepEqual(blocked.sources,[]);
});
