'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {allowedPart} = require('./project-search.cjs');

const normalizedKey = value => value.normalize('NFC').toLowerCase();
const directoryIdentity = stat => `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;

function overlaps(a,b) {
  return a===b || a.startsWith(b+path.sep) || b.startsWith(a+path.sep);
}

function staticPathKey(folder) {
  // Even if an explicitly registered leaf is currently absent, preserve its
  // boundary through any existing symlinked ancestors.
  let current=path.resolve(folder);
  for (;;) {
    try {
      return normalizedKey(path.join(fs.realpathSync.native(current),path.relative(current,folder)));
    } catch(error) {
      const parent=path.dirname(current);
      if (!['ENOENT','ENOTDIR'].includes(error.code) || parent===current) throw error;
      current=parent;
    }
  }
}

function discoverProjectRoots(config) {
  const fixed=config.projectRoots??[];
  if (!Array.isArray(fixed)) throw Error('projectRoots 需要项目数组');
  const watch=config.projectDiscoveryRoots;
  if (watch===undefined) return fixed;
  if (!Array.isArray(watch)) throw Error('projectDiscoveryRoots 需要工作区目录数组');
  if (!watch.length) return fixed;

  const fixedNames=new Set(), fixedPaths=new Set(), identities=new Set();
  for (const item of fixed) {
    const folder=typeof item==='string'?item:item.path;
    const name=typeof item==='string'?path.basename(item):item.name;
    fixedNames.add(normalizedKey(name));
    fixedPaths.add(normalizedKey(path.resolve(folder)));
    fixedPaths.add(staticPathKey(folder));
    const stat=fs.statSync(folder,{bigint:true,throwIfNoEntry:false});
    if (stat?.isDirectory()) identities.add(directoryIdentity(stat));
  }

  const boundaries=[...fixedPaths];
  const candidates=new Map(), workspaces=new Map();
  for (const folder of watch) {
    if (typeof folder!=='string' || !path.isAbsolute(folder) || path.resolve(folder)===path.parse(folder).root) {
      throw Error('自动发现需要明确的工作区绝对目录');
    }
    const base=path.resolve(folder);
    const baseStat=fs.lstatSync(base,{bigint:true});
    if (!baseStat.isDirectory() || fs.realpathSync.native(base).normalize('NFC')!==base.normalize('NFC')) {
      throw Error('自动发现的工作区必须是实际目录');
    }
    const baseId=directoryIdentity(baseStat);
    if (workspaces.has(baseId)) continue;
    if ([...workspaces.values()].some(other=>overlaps(normalizedKey(base),normalizedKey(other)))) {
      throw Error('自动发现的工作区不能相互包含');
    }
    workspaces.set(baseId,base);
    for (const entry of fs.readdirSync(base,{withFileTypes:true})) {
      // Mirrored workspace symlinks are picked up at their real, trusted
      // workspace. An alias to an unrelated tree must never introduce it.
      if (!entry.isDirectory()) continue;
      const name=entry.name.normalize('NFC');
      if (name.trim()!==name || /[\\\u202a-\u202e\u2066-\u2069]/u.test(name) || !allowedPart(name.normalize('NFKC'))) continue;
      const file=path.join(base,entry.name), key=normalizedKey(name);
      const fileKey=normalizedKey(file);
      if (fixedNames.has(key) || boundaries.some(boundary=>overlaps(fileKey,boundary))) continue;
      const stat=fs.lstatSync(file,{bigint:true});
      if (!stat.isDirectory()) continue;
      const candidate={name,path:file,identity:directoryIdentity(stat)};
      // Grants select by project name. A collision between separate roots
      // cannot be resolved by whichever directory was enumerated last.
      if (!candidates.has(key)) candidates.set(key,candidate);
      else if (candidates.get(key)?.identity!==candidate.identity) candidates.set(key,null);
    }
    if (baseId!==directoryIdentity(fs.lstatSync(base,{bigint:true})) || fs.realpathSync.native(base).normalize('NFC')!==base.normalize('NFC')) {
      throw Error('自动发现期间工作区已变化，请刷新');
    }
  }

  const added=[...candidates.values()].filter(Boolean).sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0);
  return [...fixed,...added.filter(item=>{
    if (identities.has(item.identity)) return false;
    identities.add(item.identity);
    return true;
  })];
}

module.exports={discoverProjectRoots,directoryIdentity};
