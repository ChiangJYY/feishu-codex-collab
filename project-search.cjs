'use strict';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const {execFile,spawn} = require('node:child_process');
const {performance} = require('node:perf_hooks');
const {createHash}=require('node:crypto');

const LIMIT = {entries:18000,dirs:500,perDir:650,depth:7,textFiles:300,textBytes:12*1024*1024,
  textFileBytes:128*1024,docFiles:6,docBytes:36*1024*1024,docFileBytes:12*1024*1024,
  sources:7,excerpt:1150,metadataMs:5000,scanMs:21000,hardMs:25000};
const docTypes = new Set(['pdf','docx','pptx','xlsx']);
const textTypes = new Set('md markdown txt tex rst bib csv tsv json yaml yml toml py cjs mjs js jsx ts tsx vue html css c cc cpp h hpp go rs java kt dart swift sql sh r ipynb'.split(' '));
const skipDirs = /^(?:node_modules|site-packages|__pycache__|venv|env|vendor|dist|build|target|deriveddata|pods|coverage|cache|caches|tmp|temp|logs?|history|sessions?|rollouts?|conversations?|chats?|credentials?|secrets?|private|auth|keychains?|ssh|codexs|crashreports?|个人资料|私聊|聊天记录|会话记录|私钥|密钥|凭据|密码|证件|证书)$/iu;
const sensitiveName = /(?:^|[-_.\s])(?:auth(?:entication|orization)?|oauth|credentials?|secrets?|tokens?|cookies?|passwords?|passwd|apikeys?|api[-_]?keys?|private[-_]?keys?|keyrings?|keychains?|id_rsa|id_ed25519|chat[-_]?history|private[-_]?chat|session[-_]?history|transcripts?|rollouts?|sessions?|history|conversations?|referee[-_]?details|applicant[-_]?profile|local\.env|service[-_]?account)(?:$|[-_.\s])/iu;
const sensitivePath = /(?:[\u0000-\u001f\u007f]|密码|私钥|密钥|访问令牌|授权凭证|聊天记录|对话记录|会话记录|个人信息|电子签名|身份证|护照|通讯录)/u;
const secretText = /-----BEGIN [^\r\n]{0,45}PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{25,}|sk-(?:proj-)?[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{15,}|AKIA[A-Z0-9]{16})\b|\bBearer\s+[A-Za-z0-9+/_=.\-]{12,}|(?:["']?(?:app[_-]?secret|client[_-]?secret|secret[_-]?key|api[_-]?key|access[_-]?token|token|secret|passwd|pwd|passphrase|authorization|refresh[_-]?token|password|private[_-]?key)["']?\s*[:=]\s*["']?[^\s"',}{)\]\n]{6,})|"(?:sender_id|tenant_access_token|user_access_token|encrypted_private_key)"\s*:|"role"\s*:\s*"(?:user|assistant|developer|system)"/iu;
const stop = new Set('的 了 有 和 与 是 在 为 及 于 这 那 我 你 他 请 要 帮 说 一下 一些 一个 有没有 哪些 什么 如何 怎么 为什么 现在 目前 这个 那个 我们 你们 一起 分别 相关 项目 文件 资料 材料 能否 能不能 根据 使用 查看 看看 比较 分析 介绍 告诉 总结 回答 回复 答复 请问 问题 所有 全部 有关 最新 项目中 the a an on by to is are you we of for in from and about please compare what how with projects project file docs'.split(' '));
const preferred = /(?:readme|overview|summary|docs?|changelog|results?|report|index|design|manifest|progress|method|experiment|方案|说明|结论|结果|总结|进展|设计|实验|协议|报告|记录|论文)/iu;
const normalized = x => x.normalize('NFKC').toLowerCase();
function allowedPart(part) {
  return part && part.length<=200 && !part.startsWith('.') && !part.startsWith('~') && !sensitivePath.test(part) &&
    !skipDirs.test(part) && !sensitiveName.test(part) && !/(?:api[-_]?key|private[-_]?key|access[-_]?token|refresh[-_]?token|auth(?:entication)?data|chathistory|password)/iu.test(part) && !/\.(?:app|framework|photoslibrary|keychain-db|xcassets)$/i.test(part);
}
function supported(file) {
  const ext=path.extname(file).slice(1).toLowerCase();
  if (!allowedPart(file) || /^(?:(?:local[._-])?(?:settings|config|profiles|accounts)\.(?:json|toml|ya?ml)|netrc)$/iu.test(file) || /(?:\.min\.(?:css|js)|\.lock|lock\.json|(?:^|\.)log(?:\.|$)|\.map|\.sqlite.*)$/iu.test(file)) return;
  return textTypes.has(ext)||docTypes.has(ext)?ext:undefined;
}
function terms(query) {
  const input=normalized(query).slice(0,2400), words=new Map();
  function add(word,w) {
    if (!word || stop.has(word) || word.length<2 || word.length>90 || /^\d+$/.test(word)) return;
    words.set(word,Math.max(w,words.get(word)||0));
  }
  for (const hit of input.matchAll(/[a-z]+@\d+/g)) add(hit[0],6);
  for (const hit of input.matchAll(/[a-z0-9]+(?:[-_.][a-z0-9]+)*/g)) {
    add(hit[0],5); for (const part of hit[0].split(/[-_.]/)) add(part,3);
  }
  const segmenter=new Intl.Segmenter('zh',{granularity:'word'});
  for (const {segment,isWordLike} of segmenter.segment(input)) {
    if (isWordLike && /\p{Script=Han}/u.test(segment)) add(segment,Math.min(6,segment.length+1));
  }
  return [...words].slice(0,42);
}
function lexical(text,words) {
  const hay=normalized(text); let score=0;
  for (const [word,weight] of words) {
    const hit=hay.indexOf(word);if(hit<0)continue;
    score+=weight;
    if(hay.indexOf(word,hit+word.length)>=0)score+=0.3*weight;
  }
  return score;
}
function isWithin(candidate,root) {
  const rel=path.relative(root,candidate);
  return !rel.startsWith('..'+path.sep)&&rel!=='..'&&!path.isAbsolute(rel);
}
// The policy lists every ungranted project: a registered alias need not be
// lexically inside the allowed project to identify a nested real directory.
const pathKey = value => path.resolve(value).normalize('NFC').toLowerCase();
async function deniedPaths(values) {
  if (values === undefined) return new Set();
  if (!Array.isArray(values)) throw Error('无效的资料边界');
  const paths=new Set();
  for(const value of values){
    if(typeof value!=='string'||!path.isAbsolute(value))throw Error('无效的资料路径');
    paths.add(pathKey(value));
    let current=path.resolve(value);
    // Resolve through any existing ancestor even if the final path does not
    // exist yet. Other I/O errors cannot establish a trustworthy boundary.
    for(;;){
      try {
        const actual=await fsp.realpath(current);
        paths.add(pathKey(path.join(actual,path.relative(current,path.resolve(value)))));
        break;
      }catch(e){
        if(!['ENOENT','ENOTDIR'].includes(e.code)||path.dirname(current)===current)throw e;
        current=path.dirname(current);
      }
    }
  }
  return paths;
}
function blocked(root,filename) {
  const key=pathKey(filename);
  return root.privateFiles.has(key)||root.barriers.some(b=>isWithin(key,b));
}
async function matchesDiscoveredRoot(root) {
  if(!root.identity)return true;
  const stat=await fsp.lstat(root.base,{bigint:true});
  return stat.isDirectory() && require('./project-discovery.cjs').directoryIdentity(stat)===root.identity;
}
function fileVersion(stat) {
  return 'v1-'+createHash('sha256').update([stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join('/')).digest('hex');
}
function validRoot(folder,label) {
  return typeof folder==='string' && path.isAbsolute(folder) && typeof label==='string' && allowedPart(label) &&
    allowedPart(path.basename(folder)) && !folder.split(path.sep).filter(Boolean).some(part=>part.startsWith('.')||
      sensitiveName.test(part)||sensitivePath.test(part)||/^(?:codexs|keychains?|rollouts?|sessions?|conversations?|chatlogs?|credentials?|secrets?)$/iu.test(part));
}
async function exactItem(config,project,rel) {
  const specs=config.projectRoots || [];
  const found=specs.filter(s=>(typeof s==='string'?path.basename(s):s.name)===project);
  if(found.length!==1||typeof rel!=='string'||!rel||rel.length>280||path.isAbsolute(rel)||rel.includes('\\')||
     rel.split('/').some(part=>!allowedPart(part)||part.includes(':')||part==='..')||!supported(path.basename(rel)))return;
  const spec=found[0],folder=typeof spec==='string'?spec:spec.path;
  if(!validRoot(folder,project))return;
  const st=await fsp.lstat(folder);if(!st.isDirectory()||st.isSymbolicLink())return;
  const base=await fsp.realpath(folder),denied=await deniedPaths(config.deniedSubroots);
  if(denied.has(pathKey(base))||denied.has(pathKey(folder)))return;
  const root={name:project,base,identity:spec.identity,barriers:[...denied].filter(b=>isWithin(b,pathKey(base))),privateFiles:await deniedPaths(config.deniedFiles)};
  if(blocked(root,path.join(base,rel))||!await matchesDiscoveredRoot(root))return;
  return {root,rel,ext:supported(path.basename(rel))};
}
async function secureOpen(item) {
  const abs=path.join(item.root.base,item.rel);
  if (blocked(item.root,abs) || !isWithin(abs,item.root.base) || await fsp.realpath(abs)!==abs || !await matchesDiscoveredRoot(item.root)) return;
  const file=await fsp.open(abs,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW||0)|(fs.constants.O_NONBLOCK||0));
  try {
    const st=await file.stat({bigint:true}), actual=await fsp.realpath(abs);
    const live=await fsp.lstat(abs,{bigint:true});
    if (actual!==abs || blocked(item.root,actual) || !isWithin(actual,item.root.base) || !st.isFile() || st.ino!==live.ino || st.dev!==live.dev || st.nlink!==1n || !await matchesDiscoveredRoot(item.root)) {
      await file.close();return;
    }
    return {file,size:Number(st.size),version:fileVersion(st)};
  } catch(e) {await file.close();throw e;}
}
async function stillCurrent(item,opened) {
  const next=await secureOpen(item);
  if(!next)return false;
  try {return opened.version===next.version;}finally{await next.file.close();}
}
async function extractFile(handle,ext,python,millis) {
  if(millis<150)return '';
  return new Promise(resolve=>{
    const proc=spawn(python,[path.join(__dirname,'project-documents.py'),'--stdin-ext',ext,'--max-chars','20000'],{
      stdio:[handle.fd,'pipe','ignore'],env:{PATH:'/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin',LANG:'en_US.UTF-8',PYTHONDONTWRITEBYTECODE:'1',PYTHONNOUSERSITE:'1'},
      windowsHide:true});
    const chunks=[];let count=0;
    const timer=setTimeout(()=>proc.kill('SIGKILL'),Math.min(3500,millis));
    proc.stdout.on('data',buf=>{
      count+=buf.length;
      if(count<=81000)chunks.push(buf);else proc.kill('SIGKILL');
    });
    proc.on('error',()=>{clearTimeout(timer);resolve('');});
    proc.on('close',code=>{clearTimeout(timer);resolve(code===0&&count<=81000?Buffer.concat(chunks).toString('utf8'):'');});
  });
}
function bestExcerpt(text,words) {
  let best=-1,offset=0;const width=LIMIT.excerpt;
  for(let i=0;i<text.length;i+=width-190){
    const s=lexical(text.slice(i,i+width),words);
    if(s>best){best=s;offset=i;}
  }
  const excerpt=text.slice(offset,offset+width),first=1+(text.slice(0,offset).match(/\n/g)||[]).length;
  return {score:best,text:excerpt.trim(),first,last:first+(excerpt.trimEnd().match(/\n/g)||[]).length};
}
function candidateOrder(roots,documents) {
  // Take high-ranking candidates from each project before its second tier.
  const lists=roots.map(r=>r.files.filter(f=>docTypes.has(f.ext)===documents).sort((a,b)=>b.priority-a.priority||a.rel.localeCompare(b.rel)));
  const out=[];
  for(let pos=0;lists.some(list=>pos<list.length);pos++){
    const round=lists.map(list=>list[pos]).filter(Boolean).sort((a,b)=>b.priority-a.priority);
    out.push(...round);
  }
  // Explicit file or project names should win the small PDF/Office quota.
  if(documents)out.sort((a,b)=>b.pathScore+Math.min(6,b.root.score)-a.pathScore-Math.min(6,a.root.score));
  return out;
}

function namedFiles(query,roots) {
  const names=new Set();
  for(const m of query.matchAll(/[`"'“「《]([^`"'”」》\r\n]{1,280})[`"'”」》]/gu))names.add(m[1].trim());
  for(const m of query.matchAll(/(?:^|[\s：:，,（(【、])((?:\.?\.?\/|\/)?(?:[\p{L}\d_@.+-]+\/)+[\p{L}\d_@.+-]+\.[A-Za-z0-9]{1,8})(?=$|[\s，。？！、,;.；）)】])/gu))names.add(m[1]);
  for(const candidate of [...names].slice(0,12)) {
    if(!candidate||candidate.includes('\\')||candidate.split('/').includes('..'))continue;
    const relativeForm=candidate.replace(/^\.\//u,'');
    const parts=relativeForm.split('/');
    const named=roots.filter(r=>[r.name,path.basename(r.base)].includes(parts[0]));
    for(const root of named.length?named:roots){
      let rel;
      if(path.isAbsolute(candidate)){
        const prefix=[root.base,root.configured].find(x=>isWithin(candidate,x));
        if(!prefix)continue;
        rel=path.relative(prefix,candidate);
      }else rel=(named.length?parts.slice(1):parts).join('/');
      if(!rel||rel.length>280||rel.split('/').some(s=>!allowedPart(s))||blocked(root,path.join(root.base,rel)))continue;
      const ext=supported(path.basename(rel));if(!ext||root.named.has(rel))continue;
      root.named.add(rel);
      root.files.push({root,rel,ext,pathScore:150,priority:1000,explicit:true});
    }
  }
}

async function scan(config,query) {
  const start=performance.now(), words=terms(query), result={sources:[],projects:[],scanned:{entries:0,dirs:0,textFiles:0,textBytes:0,docFiles:0,docBytes:0},partial:false};
  const diagnostics={projects:result.projects,skipped:[],budget:{...LIMIT,pdfFactFileBytes:64*1024*1024,pdfFactBytes:96*1024*1024,pdfFactFiles:3}};
  result.diagnostics=diagnostics;
  function skip(item,reason){
    result.partial=true;
    if(diagnostics.skipped.length<18)diagnostics.skipped.push({project:item.root.name,path:item.rel,reason});
  }
  const totals=result.scanned,roots=[],seen=new Set();
  const overview=/(?:项目|课题|工作区|projects?).{0,12}(?:列出|哪些|清单|概览|总览|一览|汇总|列表)|(?:全部|所有|哪些|列出|概览|总览|汇总|清单|list).{0,12}(?:项目|课题|工作区|projects?)/iu.test(query);
  const barriers=await deniedPaths(config.deniedSubroots);
  const privateFiles=await deniedPaths(config.deniedFiles);
  const specs=config.projectRoots;
  if(!Array.isArray(specs))throw Error('projectRoots 需要项目目录数组');
  for(const spec of specs){
    const folder=typeof spec==='string'?spec:spec?.path, label=typeof spec==='string'?path.basename(spec):spec?.name;
    if(!validRoot(folder,label)) {
      result.partial=true;continue;
    }
    try {
      const stat=await fsp.lstat(folder);if(!stat.isDirectory()||stat.isSymbolicLink()){result.partial=true;continue;}
      const base=await fsp.realpath(folder);if(seen.has(base)||barriers.has(pathKey(base))||barriers.has(pathKey(folder)))continue;
      seen.add(base);
      const exact=normalized(query).includes(normalized(label));
      const score=lexical(label,words)+(exact?15:0);
      const nestedBarriers=[...barriers].filter(b=>isWithin(b,pathKey(base)));
      const root={name:label,base,configured:path.resolve(folder),identity:spec?.identity,barriers:nestedBarriers,privateFiles,score,exact,dirs:[{rel:'',depth:0}],files:[],named:new Set()};
      if(!await matchesDiscoveredRoot(root)){result.partial=true;continue;}
      roots.push(root);result.projects.push(label);
    }catch{result.partial=true;}
  }
  roots.sort((a,b)=>b.score-a.score);
  namedFiles(query,roots);
  while(roots.some(r=>r.dirs.length) && performance.now()-start<LIMIT.metadataMs && totals.entries<LIMIT.entries && totals.dirs<LIMIT.dirs){
    for(const root of roots){
      if(!root.dirs.length||totals.entries>=LIMIT.entries||totals.dirs>=LIMIT.dirs||performance.now()-start>=LIMIT.metadataMs)continue;
      const {rel,depth}=root.dirs.shift(),abs=path.join(root.base,rel);
      try {
        if(blocked(root,abs)||await fsp.realpath(abs)!==abs){result.partial=true;continue;}
        const folder=await fsp.opendir(abs);totals.dirs++;
        const added=[];let per=0;
        for await(const e of folder){
          if(++per>LIMIT.perDir||totals.entries++>=LIMIT.entries||performance.now()-start>=LIMIT.metadataMs){result.partial=true;break;}
          if(!allowedPart(e.name)||e.isSymbolicLink())continue;
          const entry=path.join(rel,e.name);
          if(blocked(root,path.join(root.base,entry)))continue;
          if(e.isDirectory()){
            if(seen.has(path.join(root.base,entry)))continue;
            if(depth<LIMIT.depth)added.push({rel:entry,depth:depth+1});else result.partial=true;
            continue;
          }
          const ext=e.isFile()&&supported(e.name);if(!ext||entry.length>280||root.named.has(entry))continue;
          const pathScore=lexical(entry,words);
          const rootReadme=/^readme(?:\.[a-z_-]+)?\.(?:md|txt|rst)$/iu.test(entry);
          const priority=Number(rootReadme)*20+pathScore*4+Math.min(12,root.score)+Number(preferred.test(entry))*6+Number(['md','txt','tex'].includes(ext))*2-depth/4;
          root.files.push({root,rel:entry,ext,pathScore,priority,rootReadme});
        }
        root.dirs.push(...added.sort((a,b)=>(lexical(b.rel,words)-lexical(a.rel,words))||Number(preferred.test(b.rel))-Number(preferred.test(a.rel))));
      }catch{result.partial=true;}
    }
  }
  if(roots.some(r=>r.dirs.length))result.partial=true;
  const hits=[],verifiedPdfs=new Set();
  const pageQuery=/(?:多少|几|總共|总共|实际|一共|總|总).{0,6}[页頁]|[页頁][数數]|how many pages|page\s*count|number of pages/iu.test(query);
  if(pageQuery){
    const cover=/cover[\s._-]*letter|封面信|投稿信/iu,supp=/supplement|appendix|附件|补充材料/iu;
    const reply=/回复信|response[\s._-]*letter/iu,main=/正文|主文|主稿|原稿|论文|manuscript|main paper/iu;
    // The worker appends earlier questions after the current request. Its first sentence determines document type.
    const head=query.split(/[?？\n]/u)[0],focus=[cover,supp,reply,main].some(re=>re.test(head))?head:query;
    const omitCover=/(?:不(?:含|包括|计)|除去|排除|excluding|except|without)\s*(?:the\s+)?(?:封面信|投稿信|cover[\s._-]*letter)/iu.test(focus);
    const coverRequested=cover.test(focus)&&!omitCover;
    const combined=coverRequested&&main.test(focus)&&/分别|各(?:自|有|多少|几)|和|与|及|以及|、|\b(?:both|each|and)\b/iu.test(focus);
    const kind=combined?'both':coverRequested?'cover':supp.test(focus)?'supplement':reply.test(focus)?'reply':'main';
    const matchesKind=file=>{
      const name=path.basename(file);
      if(kind==='cover')return cover.test(name);
      if(kind==='supplement')return supp.test(name);
      if(kind==='reply')return reply.test(name);
      return (kind==='both'||!cover.test(name))&&!supp.test(name)&&!reply.test(name);
    };
    const labels=[...query.toLowerCase().matchAll(/[a-z][a-z0-9_-]{1,}/gu)].map(m=>m[0]).filter(s=>
      !/^(?:pdf|file|the|this|that|what|about|is|of|are|in|for|has|have|does|how|many|pages?|count|number|actual|submitted|submission|paper|manuscript|cover|letter|cover_letter|both|each|without|excluding|except|supplement(?:ary)?|appendix|main|please|tell|me|total|and|with|can|you|check|it)$/u.test(s));
    const likely=candidateOrder(roots,true).filter(f=>f.ext==='pdf'&&matchesKind(f.rel)&&
      (f.explicit||!labels.length||labels.some(s=>normalized(f.rel+' '+f.root.name).includes(s))));
    const rank=f=>(f.explicit?1000:0)+lexical(path.basename(f.rel),words)*3+
      Number(kind==='main'&&/main|manuscript|正文|投稿稿|论文/iu.test(path.basename(f.rel)))*10+f.pathScore;
    likely.sort((a,b)=>rank(b)-rank(a));
    if(combined){
      const representative=[likely.find(f=>!cover.test(path.basename(f.rel))),likely.find(f=>cover.test(path.basename(f.rel)))].filter(Boolean);
      likely.splice(0,likely.length,...representative,...likely.filter(f=>!representative.includes(f)));
    }
    // A count is attached to an individual file. Multiple plausible manuscripts stay distinct.
    const countLimit=diagnostics.budget.pdfFactFiles;
    let bytes=0;
    for(const item of likely.slice(0,countLimit)){
      if(performance.now()-start>LIMIT.scanMs-400)break;
      let opened;
      try {
        opened=await secureOpen(item);if(!opened)continue;
        if(opened.size>diagnostics.budget.pdfFactFileBytes||bytes+opened.size>diagnostics.budget.pdfFactBytes){skip(item,'PDF 属性读取超出字节预算');continue;}
        bytes+=opened.size;
        const doc=await require('./manuscript-evidence.cjs').readSnapshot(config,item,opened,{countOnly:true,
          deadline:Date.now()+Math.min(8000,LIMIT.scanMs-(performance.now()-start))});
        const count=doc.facts.pageCount;
        hits.push({score:2000+rank(item),project:item.root.name,path:item.rel,version:opened.version,
          facts:doc.facts,locator:'PDF 文档属性（第 1–'+count+' 页）',text:'这份 PDF 原文件共 '+count+' 页。',explicit:item.explicit});
        verifiedPdfs.add(item);
      }catch{if(opened)skip(item,'PDF 属性读取失败或超出时间预算');}finally{if(opened)await opened.file.close();}
    }
    if(likely.length>countLimit){result.partial=true;diagnostics.candidateLimitReached=true;}
    diagnostics.pdfCandidates=hits.map(({project,path,version})=>({project,path,version}));
    diagnostics.ambiguous=hits.length>1;
  }
  async function inspect(item,document){
    if(verifiedPdfs.has(item))return;
    let opened;try{
      opened=await secureOpen(item);if(!opened||opened.size<=0)return;
      const {file,size}=opened;
      let text,pdfSnippet;
      if(document){
        if(size>LIMIT.docFileBytes||totals.docBytes+size>LIMIT.docBytes){skip(item,size>LIMIT.docFileBytes?'超出单文件正文提取预算':'本轮文档总字节预算已满');return;}
        totals.docFiles++;totals.docBytes+=size;
        if(item.ext==='pdf'){
          const doc=await require('./manuscript-evidence.cjs').readSnapshot(config,item,opened,{
            deadline:Date.now()+Math.min(5000,LIMIT.scanMs-(performance.now()-start))});
          for(const part of doc.parts){
            const candidate=bestExcerpt(part.text,words);
            if(candidate.text&&(!pdfSnippet||candidate.score>pdfSnippet.score))pdfSnippet={...candidate,page:part.page};
          }
          if(!doc.complete)result.partial=true;
          text=pdfSnippet?.text;
        }else text=await extractFile(file,item.ext,config.projectPython||(process.platform==='darwin'?'/usr/bin/python3':'python3'),LIMIT.scanMs-(performance.now()-start));
        if(!text){skip(item,'正文提取未返回可读文字');return;}
      }else{
        const n=Math.min(size,LIMIT.textFileBytes,LIMIT.textBytes-totals.textBytes);
        if(n<1){result.partial=true;return;}
        const buf=Buffer.alloc(n);let count=0;
        while(count<n){const {bytesRead}=await file.read(buf,count,n-count,count);if(!bytesRead)break;count+=bytesRead;}
        totals.textFiles++;totals.textBytes+=count;
        if(n<size)result.partial=true;
        const raw=buf.subarray(0,count);
        if(raw.includes(0))return;
        try{text=new TextDecoder('utf-8',{fatal:true}).decode(raw,{stream:n<size});}catch{return;}
      }
      if(!text||secretText.test(text))return;
      const snippet=pdfSnippet||bestExcerpt(text,words);
      if(!snippet.text)return;
      const score=item.pathScore*2+snippet.score+
        Math.min(14,item.root.score)*1.7+Number(Boolean(item.rootReadme&&item.root.exact))*6+(overview&&preferred.test(item.rel)?4:0);
      const locator=(snippet.page?'第 '+snippet.page+' 页，':'')+(document?'提取文本第 ':'第 ')+snippet.first+'–'+snippet.last+' 行';
      if(score>0&&await stillCurrent(item,opened))hits.push({score,project:item.root.name,path:item.rel,text:snippet.text,
        version:opened.version,locator,explicit:item.explicit,rootScore:item.root.score});
    } catch{result.partial=true;}finally{if(opened)await opened.file.close();}
  }
  for(const document of [false,true]){
    const list=candidateOrder(roots,document);
    let count=0;
    for(const item of list){
      const elapsed=performance.now()-start;
      if(elapsed>=LIMIT.scanMs||(!document&&(totals.textFiles>=LIMIT.textFiles||totals.textBytes>=LIMIT.textBytes||elapsed>=12500))||
        (document&&(totals.docFiles>=LIMIT.docFiles||totals.docBytes>=LIMIT.docBytes)))break;
      count++;await inspect(item,document);
    }
    if(count<list.length){result.partial=true;diagnostics.candidateLimitReached=true;}
  }
  hits.sort((a,b)=>b.score-a.score);
  const selected=hits.filter(h=>h.explicit).slice(0,LIMIT.sources);
  // Preserve at least one relevant source from each explicitly named project.
  for(const r of roots.filter(r=>r.score>=3)){
    const hit=hits.find(h=>h.project===r.name);if(hit&&!selected.includes(hit)&&selected.length<LIMIT.sources)selected.push(hit);
  }
  for(const hit of hits){
    if(selected.length>=LIMIT.sources)break;
    if(!selected.includes(hit))selected.push(hit);
  }
  result.sources=selected.map(({project,path:rel,text,version,locator,facts},i)=>({ref:'P'+(i+1),project,path:rel,text,version,locator,...(facts?{facts}:{})}));
  result.overview=overview;
  return result;
}
function searchProjects(config,query,signal) {
  if(!config.projectRoots?.length)return Promise.resolve({projects:[],sources:[],partial:false,scanned:{},diagnostics:{projects:[],skipped:[],budget:LIMIT}});
  const input=JSON.stringify({config:{projectRoots:config.projectRoots,projectPython:config.projectPython,deniedSubroots:config.deniedSubroots,deniedFiles:config.deniedFiles},query:query.slice(0,2400)});
  if(Buffer.byteLength(input)>128*1024)return Promise.reject(Error('项目登记清单超出容量'));
  return new Promise((resolve,reject)=>{
    const child=execFile(process.execPath,[__filename],{timeout:LIMIT.hardMs,killSignal:'SIGKILL',signal,maxBuffer:192*1024,
      env:{PATH:'/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin',LANG:'en_US.UTF-8'}},(err,out)=>{
      if(signal?.aborted)return reject(signal.reason||Error('已停止检索'));
      if(err)return resolve({projects:[],sources:[],partial:true,scanned:{},unavailable:true,diagnostics:{projects:[],skipped:[],budget:LIMIT}});
      try{resolve(JSON.parse(out));}catch{reject(Error('项目检索结果无效'));}
    });
    child.stdin.on('error',()=>{});child.stdin.end(input);
  });
}
module.exports={searchProjects,allowedPart,exactItem,secureOpen,stillCurrent,secretText,terms,lexical};
if(require.main===module){
  const {config,query}=JSON.parse(fs.readFileSync(0,'utf8'));
  scan(config,query).then(x=>process.stdout.write(JSON.stringify(x))).catch(()=>{process.exitCode=1;});
}
