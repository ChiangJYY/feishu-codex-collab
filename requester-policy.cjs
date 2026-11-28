'use strict';
const path = require('node:path');
const {createHash} = require('node:crypto');

const OWNER_ONLY = {default:'none',owner:'all',grants:[]};
const clean = (s, max) => typeof s === 'string' && s.length > 0 && s.length <= max &&
  s === s.trim() && !/[\x00-\x1f\x7f]/u.test(s);
const validOpenId = s => clean(s,150) && /^ou_[A-Za-z0-9_-]+$/.test(s);
const validTenant = s => clean(s,256) && !/\s/u.test(s) && s !== 'pair-in-dm';
const compare = (a,b) => a < b ? -1 : a > b ? 1 : 0;

function registry(config) {
  const roots = config.projectRoots === undefined ? [] : config.projectRoots;
  if (!Array.isArray(roots)) throw Error('projectRoots 必须为项目数组');
  const names = new Set();
  return roots.map(root => {
    const folder = typeof root === 'string' ? root : root?.path;
    const name = typeof root === 'string' ? path.basename(root) : root?.name;
    if (!clean(folder,4096) || !path.isAbsolute(folder) || !clean(name,200) ||
        /[\\/]/.test(name) || name === '.' || name === '..') throw Error('登记项目须有有效的名称和绝对路径');
    if (names.has(name)) throw Error('登记项目名称重复，无法按名称授权');
    names.add(name);
    return {name,path:path.resolve(folder),...(root?.identity ? {identity:root.identity} : {})};
  });
}
function policyFor(config,roots) {
  const p=config.requesterAccess === undefined ? OWNER_ONLY : config.requesterAccess;
  if (!p || typeof p!=='object' || Array.isArray(p) || p.default!=='none' || p.owner!=='all' ||
      !Array.isArray(p.grants) || Object.keys(p).some(k=>!['default','owner','grants'].includes(k))) {
    throw Error('requesterAccess 需要 default=none、owner=all 和 grants 授权数组');
  }
  const names=new Set(roots.map(r=>r.name)), principals=new Set();
  for(const grant of p.grants){
    if(!grant || !validOpenId(grant.openId) || !validTenant(grant.tenant) ||
       !Array.isArray(grant.projects) || Object.keys(grant).some(k=>!['openId','tenant','projects'].includes(k))) {
      throw Error('提问人授权须使用本应用的 openId、租户和项目名称数组');
    }
    const key=JSON.stringify([grant.openId,grant.tenant]);
    if(principals.has(key))throw Error('同一个身份出现多个项目授权条目');
    principals.add(key);
    if(new Set(grant.projects).size!==grant.projects.length || grant.projects.some(name=>!names.has(name))) {
      throw Error('项目授权包含未登记或重复的名称');
    }
  }
  return p;
}
function validateRequesterAccess(config) {
  policyFor(config,registry(config));
}

// Apply the authenticated requester's scope, including on a private revision.
// The hash is a release/approval check, never an identity credential.
function scopeForRequester(config,principal) {
  const roots=registry(config),policy=policyFor(config,roots);
  const openId=principal?.openId, tenant=principal?.tenant;
  const identified=validOpenId(openId) && validTenant(tenant);
  const owner=identified && openId===config.ownerOpenId && tenant===config.ownerTenant;
  const grant=identified&&!owner && policy.grants.find(g=>g.openId===openId && g.tenant===tenant);
  const names=new Set(grant?.projects || []);
  const allowed=owner ? roots : roots.filter(r=>names.has(r.name));
  // Canonicalize these boundaries in the isolated search child at read time.
  // Keeping all excluded registered roots here also covers an alias whose path
  // is outside an allowed directory but whose real target is underneath it.
  const deniedSubroots=!owner&&allowed.length?roots.filter(r=>!names.has(r.name)).map(r=>r.path):[];
  const contextFile=owner ? config.contextFile || '' : '';
  const deniedFiles=!owner&&allowed.length&&config.contextFile ? [path.resolve(config.contextFile)] : [];
  const {requesterAccess: originalPolicy, ...base} = config;
  const scoped={...base,projectRoots:allowed,contextFile,deniedSubroots,deniedFiles};
  // Discovered directories are distinct siblings outside every fixed project.
  // Keep enforcing every barrier when reading. Only fixed barriers contribute
  // to the legacy stamp so an unrelated new sibling preserves reviewed cards.
  const fixedDenied=!owner&&allowed.length?roots.filter(r=>!r.identity&&!names.has(r.name)).map(r=>r.path):[];
  const fingerprint=createHash('sha256').update(JSON.stringify([
    'feishu-requester-scope-v1',config.feishu?.appId||null,identified?[openId,tenant]:null,
    owner?'owner':'restricted',allowed.map(r=>r.identity?[r.name,r.path,r.identity]:[r.name,r.path]).sort((a,b)=>compare(a[0],b[0])),
    fixedDenied.sort(compare),contextFile,[...deniedFiles].sort(compare)
  ])).digest('hex');
  return {config:scoped,restricted:!owner,canSearch:allowed.length>0,projectNames:allowed.map(r=>r.name),fingerprint};
}
module.exports={validateRequesterAccess,scopeForRequester};
