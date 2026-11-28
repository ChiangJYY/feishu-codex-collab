'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs/promises');
const os=require('node:os');
const {analyzeManuscripts}=require('./manuscript-evidence.cjs');
const {searchProjects}=require('./project-search.cjs');

function pdf(pages,pad=0){
  const objects=['<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids ['+pages.map((_,i)=>(4+2*i)+' 0 R').join(' ')+'] /Count '+pages.length+' >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  for(const [i,t] of pages.entries()){
    const stream='BT /F1 14 Tf 32 700 Td ('+t+') Tj ET';
    objects.push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents '+(5+2*i)+' 0 R >>',
      '<< /Length '+stream.length+' >>\nstream\n'+stream+'\nendstream');
  }
  let s='%PDF-1.4\n',offsets=['0000000000 65535 f \n'];
  for(const [i,obj] of objects.entries()){
    offsets.push(('0000000000'+s.length).slice(-10)+' 00000 n \n');
    s+=(i+1)+' 0 obj\n'+obj+'\nendobj\n';
  }
  s+=' '.repeat(pad);
  const off=s.length;
  return Buffer.from(s+'xref\n0 '+(objects.length+1)+'\n'+offsets.join('')+'trailer\n<< /Size '+(objects.length+1)+' /Root 1 0 R >>\nstartxref\n'+off+'\n%%EOF\n');
}
async function fixture(t){
  const temp=await fs.mkdtemp(path.join(os.tmpdir(),'manuscript-fixture-'));
  t.after(()=>fs.rm(temp,{recursive:true,force:true}));
  const root=path.join(temp,'collection');await fs.mkdir(root);
  return {root,temp,cfg:{projectRoots:[{name:'collection',path:root}]},
    file:(name,role)=>({project:'collection',path:name,role}),
    put:(name,data)=>fs.writeFile(path.join(root,name),data)};
}

test('page-count queries read the actual large manuscript and never use a similarly named letter or unrelated project PDF',async t=>{
  const {cfg,put,file}=await fixture(t);
  await put('main_Oak.pdf',pdf(['Cover','Methods','References'],13*1024*1024));
  await put('Cover_Letter_Oak.pdf',pdf(['Letter']));
  await put('main_Pine.pdf',pdf(['Other paper']));
  const r=await searchProjects(cfg,'Oak投稿论文有多少页');
  const counted=r.sources.filter(s=>s.facts?.pageCount);
  assert.deepEqual(counted.map(s=>[s.path,s.facts.pageCount]),[['main_Oak.pdf',3]]);
  assert.match(counted[0].version,/^v1-/);assert.match(counted[0].locator,/1–3/);
  assert.equal(r.diagnostics.ambiguous,false);
  const pinned=await analyzeManuscripts(cfg,{mode:'inspect',files:[{...file('main_Oak.pdf'),version:counted[0].version}],items:['References']});
  assert.ok(pinned.sources.some(s=>s.text==='References'&&s.locator.includes('第 3 页')));
  const other=await searchProjects(cfg,'Elm 投稿论文多少页');
  assert.ok(!other.sources.some(s=>s.facts?.pageCount));
  const ordinary=await searchProjects(cfg,'Oak说明');
  assert.ok(ordinary.diagnostics.skipped.some(s=>s.path==='main_Oak.pdf'&&s.reason.includes('预算')));
});

test('PDF revision evidence includes page-level changes, comment matches for both roles and cannot infer completed revisions',async t=>{
  const {cfg,put,file}=await fixture(t);
  await put('old.pdf',pdf(['Heading','Calibration baseline 73']));
  await put('new.pdf',pdf(['Heading','Calibration baseline 81','Appendix']));
  const files=[file('old.pdf','旧稿'),file('new.pdf','新稿')];
  const r=await analyzeManuscripts(cfg,{mode:'review',files,items:['Calibration','Preregistered']});
  assert.ok(r.findings.some(f=>f.item==='文件版本'&&f.detail.includes('2 页到 3 页')));
  const review=r.findings.find(f=>f.item==='Calibration');
  assert.equal(review.status,'待人工核对');
  assert.deepEqual(review.refs.map(ref=>r.sources.find(s=>s.ref===ref).role),['旧稿','新稿']);
  assert.equal(r.findings.find(f=>f.item==='Preregistered').status,'缺少对应证据');
  assert.ok(r.sources.some(s=>s.locator.includes('第 2 页')&&s.text.includes('81')));
  const compare=await analyzeManuscripts(cfg,{mode:'compare',files});
  assert.ok(compare.findings.some(f=>f.status==='文本差异'&&f.refs.length===2));
});

test('consistency requires explicit scalar values and keeps exact line, role and snapshot revision',async t=>{
  const {cfg,put,file}=await fixture(t);
  await put('methods.md','Notes\nN: 40\nLatency: 3 ms');
  await put('reply.txt','Latency: 4ms\nN: 40\nNotes');
  const files=[file('methods.md','稿件'),file('reply.txt','回复信')];
  const r=await analyzeManuscripts(cfg,{mode:'consistency',files,items:['Latency','N','Notes']});
  assert.equal(r.findings[0].status,'字段值不一致');assert.equal(r.findings[1].status,'字段值一致');
  assert.equal(r.findings[2].status,'待人工核对');
  assert.ok(r.sources.some(s=>s.locator==='第 3 行'&&s.text==='Latency: 3 ms'));
  const version=r.sources[0].version;
  await put('methods.md','replacement');
  await assert.rejects(analyzeManuscripts(cfg,{mode:'inspect',files:[{...files[0],version}]}),/授权、相对路径和文件版本/);
});

test('direct inspection rejects ungranted roots, barriers, links, secrets and path traversal without revealing the requested path',async t=>{
  const {cfg,put,file,root,temp}=await fixture(t);
  const outside=path.join(temp,'external.txt');await fs.writeFile(outside,'concealed evidence');
  await fs.mkdir(path.join(root,'nested'));await put('nested/foo.md','concealed');
  await put('memo.md','api_key = fake-example-credential');await put('notes.md','only owner can see');
  await fs.symlink(outside,path.join(root,'alias.md'));await fs.link(outside,path.join(root,'linked.md'));
  cfg.deniedSubroots=[path.join(root,'nested')];cfg.deniedFiles=[path.join(root,'notes.md')];
  for(const entry of [file('../external.txt'),file('nested/foo.md'),file('notes.md'),file('memo.md'),file('alias.md'),file('linked.md'),file('/etc/passwd'),file('.env'),{project:'other',path:'memo.md'}]){
    await assert.rejects(analyzeManuscripts(cfg,{mode:'inspect',files:[entry]}),e=>e.message.startsWith('文件不可核对。')&&!e.message.includes(entry.path));
  }
  const controller=new AbortController();controller.abort();
  await assert.rejects(analyzeManuscripts(cfg,{mode:'inspect',files:[file('notes.md')]},controller.signal));
});

test('default submission checks compare bilingual explicit fields and flag conflicting declarations for human review',async t=>{
  const {cfg,put,file}=await fixture(t);
  await put('main.tex',String.raw`\title{Study of Sample A}
Authors: Example Team
Dataset count: 3
Dataset count: 5`);
  await put('letter.md','标题：Study of Sample A\n作者：Fixture Team\n数据集数量：5');
  const r=await analyzeManuscripts(cfg,{mode:'consistency',files:[file('main.tex','正文'),file('letter.md','投稿信')],items:['标题','作者','数据集数量']});
  assert.deepEqual(r.findings.map(f=>f.status),['字段值一致','字段值不一致','待人工核对']);
  assert.match(r.findings[2].detail,/多个值/);assert.deepEqual(r.findings[2].refs.length,3);
});

test('reviewed page candidates stay distinct and blank PDF pages retain their physical page number',async t=>{
  const {cfg,put,file}=await fixture(t);
  await put('Oak_v1.pdf',pdf(['','Methods']));
  await put('Oak_v2.pdf',pdf(['Methods']));
  const result=await searchProjects(cfg,'Oak稿件的实际页数');
  assert.equal(result.diagnostics.ambiguous,true);assert.deepEqual(result.sources.filter(s=>s.facts?.pageCount).map(s=>s.facts.pageCount).sort(),[1,2]);
  const exact=await analyzeManuscripts(cfg,{mode:'inspect',files:[file('Oak_v1.pdf')],items:['Methods']});
  assert.ok(exact.sources.some(s=>s.text==='Methods'&&s.locator.startsWith('第 2 页')));
  const text=await searchProjects(cfg,'Methods 实验使用什么方法？');
  assert.ok(text.sources.some(s=>s.path==='Oak_v1.pdf'&&s.locator.startsWith('第 2 页')));
});

test('byte and item budgets refuse an oversized exact read and image-only pages report partial text coverage',async t=>{
  const {cfg,put,file,root}=await fixture(t);
  await put('big.pdf','%PDF-');await fs.truncate(path.join(root,'big.pdf'),65*1024*1024);
  await assert.rejects(analyzeManuscripts(cfg,{mode:'inspect',files:[file('big.pdf')]}),/超出.*预算/);
  await assert.rejects(analyzeManuscripts(cfg,{mode:'inspect',files:[file('big.pdf')],items:Array(13).fill('Question')}),/逐条核对/);
  await put('empty.pdf',pdf(['']));
  const r=await analyzeManuscripts(cfg,{mode:'inspect',files:[file('empty.pdf')],items:['Result']});
  assert.equal(r.partial,true);assert.equal(r.sources[0].facts.pageCount,1);assert.equal(r.findings[0].status,'缺少对应证据');
});

test('completed evaluations in natural language compare actual dataset counts, excluding future work and dataset IDs',async t=>{
  const {cfg,put,file}=await fixture(t);
  await put('main.md','数据集编号 17 用于调试。\n下一阶段计划在10个数据集上评估。\n我们在8个数据集上评估。');
  await put('cover.md','We plan to evaluate on 15 datasets.\nDataset 7 is in Table 10.\nWe evaluated our model on 7 public datasets.');
  await put('appendix.md','本研究下一步将在12个数据集上评估。');
  const files=[file('main.md','主文'),file('cover.md','投稿信'),file('appendix.md','补充材料')];
  let report=await analyzeManuscripts(cfg,{mode:'consistency',files,items:['数据集数量']});
  const conflict=report.findings[0];
  assert.equal(conflict.status,'字段值不一致');assert.match(conflict.detail,/主文 = 8.*投稿信 = 7/);
  const actual=conflict.refs.map(ref=>report.sources.find(s=>s.ref===ref));
  assert.ok(actual.some(s=>s.text.includes('在8个数据集上评估')&&s.locator==='第 3 行'));
  assert.ok(actual.some(s=>s.text.includes('7 public datasets')&&s.locator==='第 3 行'));
  await put('cover.md','我们在7个数据集上评估。');
  report=await analyzeManuscripts(cfg,{mode:'consistency',files:files.slice(0,2),items:['数据集数量']});
  assert.equal(report.findings[0].status,'字段值不一致');
  await put('cover.md','We aim to evaluate on 7 datasets.\nTarget dataset 7 is used for validation.');
  report=await analyzeManuscripts(cfg,{mode:'consistency',files:files.slice(0,2),items:['数据集数量']});
  assert.notEqual(report.findings[0].status,'字段值不一致');
});

test('compare supplemental-table references against located captions while retaining partial-coverage uncertainty',async t=>{
  const {cfg,put,file}=await fixture(t);
  await put('article.md','Notes\nThe full comparison is in Table S4.\n见补充表 S4。');
  await put('extra.md','Table S1: Metrics\nTable S2: Cases\nTable S3: Error analysis\nWe refer readers to Table S4.');
  const files=[file('article.md','主文'),file('extra.md','补充材料')];
  let report=await analyzeManuscripts(cfg,{mode:'consistency',files,items:['补充材料编号']});
  let check=report.findings[0];
  assert.equal(check.status,'表号待核对');assert.match(check.detail,/引用 Table S4.*S1、S2、S3/);
  const locations=check.refs.map(ref=>report.sources.find(s=>s.ref===ref));
  assert.ok(locations.some(s=>s.path==='article.md'&&s.locator==='第 2 行'));
  assert.ok(locations.some(s=>s.path==='extra.md'&&s.locator==='第 3 行'));
  await put('partial.pdf',pdf(['Table S3: Error analysis','']));
  report=await analyzeManuscripts(cfg,{mode:'consistency',files:[files[0],file('partial.pdf','补充材料')],items:['表号']});
  check=report.findings[0];assert.equal(report.partial,true);assert.equal(check.status,'表号待核对');assert.match(check.detail,/覆盖有限/);
  await put('extra.md','补充表 S4：误差统计');
  report=await analyzeManuscripts(cfg,{mode:'consistency',files,items:['补充材料编号']});
  assert.equal(report.findings[0].status,'表号已定位');
});

test('paired version comparison locates a changed metric, table number and conclusion past an unrelated introduction edit',async t=>{
  const {cfg,put,file}=await fixture(t);
  await put('v1.md','Old opening\nScore was 92.4%.\nSee Table S3.\nConclusion: Result is uncertain.');
  await put('v2.md','New opening\nA new line.\nScore was 93.1%.\nSee Table S4.\nConclusion: Estimates converged.');
  const r=await analyzeManuscripts(cfg,{mode:'compare',files:[file('v1.md','旧稿'),file('v2.md','新稿')]});
  for(const [oldValue,newValue] of [['92.4%', '93.1%'],['Table S3','Table S4'],['uncertain','converged']]){
    const f=r.findings.find(f=>f.detail.includes(oldValue)&&f.detail.includes(newValue));assert.ok(f);
    assert.equal(f.refs.length,2);assert.ok(f.refs.every(ref=>r.sources.find(s=>s.ref===ref).locator.includes('行')));
  }
});

test('current document type narrows follow-up page counts and combined or excluded document classes respect the question',async t=>{
  const {cfg,put}=await fixture(t);
  await put('main_Oak.pdf',pdf(['Main','Results']));
  await put('Cover_Letter_Oak.pdf',pdf(['Letter']));
  await put('Cover_Letter_Pine.pdf',pdf(['Different paper']));
  const check=async(query,expected)=>{
    const r=await searchProjects(cfg,query);
    assert.deepEqual(r.sources.filter(s=>s.facts?.pageCount).map(s=>s.path).sort(),expected.sort());
  };
  await check('那封面信呢？ Oak 投稿主稿有多少页？',['Cover_Letter_Oak.pdf']);
  await check('What about the cover letter? How many pages does the Oak manuscript have?',['Cover_Letter_Oak.pdf']);
  await check('Oak 主稿与封面信分别有几页？',['Cover_Letter_Oak.pdf','main_Oak.pdf']);
  await check('Oak 主稿总共多少页，不含封面信？',['main_Oak.pdf']);
  await check('那正文呢？ Oak 的封面信有几页？',['main_Oak.pdf']);
});
