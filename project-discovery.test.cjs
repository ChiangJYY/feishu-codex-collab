'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {discoverProjectRoots,directoryIdentity}=require('./project-discovery.cjs');

function fixture(t) {
  const temp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'feishu-discovery-')));
  t.after(()=>fs.rmSync(temp,{recursive:true,force:true}));
  const make=(parent,name)=>{
    const dir=path.join(parent,name);
    fs.mkdirSync(dir);
    return dir;
  };
  return {temp,make,external:make(temp,'external'),internal:make(temp,'internal')};
}

test('existing fixed projects keep their order and new physical siblings appear on refresh',t=>{
  const {external,internal,make}=fixture(t);
  const chinese=make(external,'示例文稿');
  fs.symlinkSync(chinese,path.join(internal,'示例文稿'));
  const fixed=[{name:'示例文稿',path:chinese}];
  const config={projectRoots:fixed,projectDiscoveryRoots:[external,internal]};
  assert.deepEqual(discoverProjectRoots(config),fixed);
  const addedProject=make(external,'sample-notes');
  fs.symlinkSync(addedProject,path.join(internal,'英文论文链接'));
  const discovered=discoverProjectRoots(config);
  assert.deepEqual(discovered,[...fixed,{name:'sample-notes',path:addedProject,identity:directoryIdentity(fs.lstatSync(addedProject,{bigint:true}))}]);
  make(addedProject,'paper');
  assert.deepEqual(discoverProjectRoots(config),discovered);
  fs.renameSync(addedProject,path.join(external,'.prior-sample-notes'));
  make(external,'sample-notes');
  assert.notEqual(discoverProjectRoots(config)[1].identity,discovered[1].identity);
});

test('ambiguous or overlapping candidates, unrelated symlinks, hidden and sensitive directories stay out',t=>{
  const {temp,external,internal,make}=fixture(t);
  const old=make(external,'existing');
  const umbrella=make(external,'collection');
  const unrelated=make(temp,'unrelated');
  const nested=make(umbrella,'child');
  const existingAlias=path.join(temp,'existing-alias');
  fs.symlinkSync(external,existingAlias);
  const fixed=[{name:'Existing',path:old},{name:'legacy-child',path:path.join(existingAlias,'collection','child')}];
  fs.symlinkSync(unrelated,path.join(internal,'otherwise-normal'));
  make(external,'duplicate');make(internal,'DUPLICATE');make(internal,'Existing');
  for (const name of ['.hidden','credentials','聊天记录','node_modules','~staging']) make(external,name);
  fs.writeFileSync(path.join(internal,'just-a-file'),'');
  const config={projectRoots:fixed,projectDiscoveryRoots:[internal,external]};
  assert.ok(fs.statSync(nested).isDirectory());
  assert.deepEqual(discoverProjectRoots(config),fixed);
});

test('missing roots, overlapping roots and replaced workspace links cannot return a partial list',t=>{
  const {temp,external,internal,make}=fixture(t);
  const config={projectDiscoveryRoots:[external,internal]};
  make(external,'allowed');
  assert.throws(()=>discoverProjectRoots({projectDiscoveryRoots:[external,path.join(external,'allowed')]}),/相互包含/u);
  fs.renameSync(internal,path.join(temp,'moved'));
  assert.throws(()=>discoverProjectRoots(config),{code:'ENOENT'});
  fs.symlinkSync(external,internal);
  assert.throws(()=>discoverProjectRoots(config),/实际目录/u);
});

test('static-only installations do not inspect filesystem roots',()=>{
  const roots=[{name:'旧项目',path:'/unmounted/old'}];
  assert.deepEqual(discoverProjectRoots({projectRoots:roots}),roots);
  assert.deepEqual(discoverProjectRoots({projectRoots:roots,projectDiscoveryRoots:[]}),roots);
});
