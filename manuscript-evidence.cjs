'use strict';
const path=require('node:path');
const {createHash}=require('node:crypto');
const {execFile}=require('node:child_process');
const {exactItem,secureOpen,stillCurrent,secretText,terms,lexical}=require('./project-search.cjs');

const MIB=1024*1024;
const BUDGET=Object.freeze({files:4,pdfBytes:64*MIB,totalBytes:96*MIB,textBytes:2*MIB,officeBytes:12*MIB,
  textCharacters:20000,pdfPages:40,items:12,sources:64,milliseconds:27000});
const DOCUMENTS=new Set(['pdf','docx','xlsx','pptx']);
const DENIED='文件不可核对。请检查原提问人的项目授权、相对路径和文件版本。';
const REVIEW='待人工核对';
function abort(signal) {signal?.throwIfAborted();}
function parseDocument(python,ext,bytes,countOnly,timeout,signal) {
  return new Promise((resolve,reject)=>{
    const args=[path.join(__dirname,'project-documents.py'),'--stdin-ext',ext,'--max-chars',String(BUDGET.textCharacters)];
    if(ext==='pdf')args.push('--evidence',countOnly?'count':'text');
    const child=execFile(python,args,{timeout,signal,killSignal:'SIGKILL',maxBuffer:192*1024,windowsHide:true,
      env:{PATH:'/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin',LANG:'C',LC_ALL:'C',PYTHONIOENCODING:'utf-8',PYTHONDONTWRITEBYTECODE:'1',PYTHONNOUSERSITE:'1'}},
      (err,out)=>err?reject(Error('文档无法解析或超出解析预算')):resolve(out));
    child.stdin.on('error',()=>{});child.stdin.end(bytes);
  });
}
// Parse one immutable byte snapshot from the same authorized descriptor that supplied the version.
async function readSnapshot(config,item,opened,{countOnly=false,remaining=BUDGET.totalBytes,deadline,signal}={}) {
  abort(signal);
  const {file,size,version}=opened,ext=item.ext,office=DOCUMENTS.has(ext)&&ext!=='pdf';
  const max=ext==='pdf'?BUDGET.pdfBytes:office?BUDGET.officeBytes:BUDGET.textBytes;
  if(size<1||size>max||size>remaining)throw Error('文件超出单文件或本轮读取预算');
  const bytes=Buffer.alloc(size);
  for(let offset=0;offset<size;){
    abort(signal);
    if(Date.now()>=deadline)throw Error('已达本轮时间预算');
    const part=await file.read(bytes,offset,Math.min(MIB,size-offset),offset);
    if(!part.bytesRead)throw Error(DENIED);
    offset+=part.bytesRead;
  }
  const sha256=createHash('sha256').update(bytes).digest('hex'),facts={sha256,bytes:size};
  let parts=[],complete=true;
  if(DOCUMENTS.has(ext)){
    const timeout=Math.min(13000,deadline-Date.now());
    if(timeout<150)throw Error('已达本轮时间预算');
    const raw=await parseDocument(config.projectPython||(process.platform==='darwin'?'/usr/bin/python3':'python3'),ext,bytes,countOnly,timeout,signal);
    if(ext==='pdf'){
      const data=JSON.parse(raw);
      if(!Number.isSafeInteger(data.pageCount)||data.pageCount<1||!Array.isArray(data.pages)||data.pages.length>BUDGET.pdfPages)throw Error('PDF 页数无法核实');
      facts.pageCount=data.pageCount;
      complete=data.complete===true&&data.pages.every(p=>typeof p==='string'&&p.trim());
      parts=data.pages.map((text,i)=>({page:i+1,text}));
    }else{
      // Office extraction does not promise a physical page number or full coverage.
      parts=[{text:raw}];complete=false;
    }
  }else{
    if(bytes.includes(0))throw Error(DENIED);
    let text;
    try{text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);}catch{throw Error('文件文本编码无法核实');}
    if(secretText.test(text))throw Error(DENIED);
    complete=text.length<=BUDGET.textCharacters;
    parts=[{text:text.slice(0,BUDGET.textCharacters)}];
  }
  if(parts.some(p=>typeof p.text!=='string'||secretText.test(p.text))||!await stillCurrent(item,opened))throw Error(DENIED);
  abort(signal);
  return {project:item.root.name,path:item.rel,version,facts,parts,complete,ext};
}

function rowsFor(doc) {
  const rows=[];
  for(const part of doc.parts){
    let i=0;
    for(const line of part.text.split(/\r\n|\n|\r/)){
      i++;if(!line.trim())continue;
      rows.push({page:part.page,line:i,text:line});
    }
  }
  return rows;
}
function locate(doc,row) {
  if(row.page)return '第 '+row.page+' 页，提取文本第 '+row.line+' 行';
  return (DOCUMENTS.has(doc.ext)?'提取文本第 ':'第 ')+row.line+' 行';
}
function compact(text,query) {
  const value=text.trim();
  if(value.length<=640)return value;
  const position=query?value.toLocaleLowerCase().indexOf(query.toLocaleLowerCase()):-1;
  const start=position<0?0:Math.max(0,position-100);
  return (start?'…':'')+value.slice(start,start+638)+(start+638<value.length?'…':'');
}
function strongest(rows,query) {
  if(!query)return rows[0];
  const words=terms(query),needle=query.trim().toLocaleLowerCase();
  let best,score=0;
  for(const row of rows){
    const value=lexical(row.text,words)+(row.text.toLocaleLowerCase().includes(needle)?100:0);
    if(value>score){best=row;score=value;}
  }
  return best;
}
const FIELD_LABELS=[
  ['标题','题目','title','manuscript title','paper title'],
  ['作者','作者列表','author','authors','author list'],
  ['数据集数量','数据集数','number of datasets','dataset count'],
  ['主要指标','主指标','primary metric','main metric'],
  ['补充材料编号','supplement id','supplementary material id','supplement number']
];
function observedDatasetCount(text) {
  const number='([1-9][0-9]{0,3})';
  const cn=new RegExp('(?:在|基于|使用)\\s*'+number+'\\s*个\\s*(?:公开|独立|不同|基准)?数据集(?:上|中)?(?:对(?:本|该|所提)方法)?(?:进行(?:了)?|开展(?:了)?|完成(?:了)?)?(?:评估|评测|测试|验证)','u');
  const en=new RegExp('\\b(?:evaluate[ds]?|tested|assessed|benchmarked|experiments? (?:were |are )?(?:conducted|performed|run))\\b[^;,.!?]{0,90}?\\b(?:on|across|using|over)\\s+'+number+'\\s+(?:(?:public|benchmark|distinct|independent|different)\\s+)?datasets?\\b','iu');
  const quantities=new Set();
  for(const sentence of text.normalize('NFKC').split(/[。！？；;!?]|\.\s+/u)){
    if(/计划|拟(?:在|于|将)|目标|预期|预计|打算|未来|将|尚未|未(?:曾|能)?(?:在|评估)|至少|至多|大约|以往研究|已有研究|\b(?:aim(?:s|ed)?|plan(?:s|ned)?|will|would|could|should|intend(?:s|ed)?|future|target|goal|hope|propos(?:e|ed) to|without|never|not|at least|at most|approximately|prior work)\b/iu.test(sentence))continue;
    if(/(?:训练|预训练).{0,12}数据集|\btraining datasets?\b/iu.test(sentence))continue;
    const m=sentence.match(cn)||sentence.match(en);
    if(m)quantities.add(m[1]);
  }
  return quantities.size===1?[...quantities][0]:undefined;
}
function tableNumbers(text,heading) {
  const ids=[];
  // A mention inside a supplement's paragraph is not evidence of a table caption.
  const pattern=heading?/^\s*(?:#{1,6}\s*|\*\*)?(?:(?:supplementary\s+)?tables?|(?:补充)?表(?:格)?)\s*S\s*([1-9][0-9]{0,2})\b(?:\s*[-–—至]\s*(?:S\s*)?([1-9][0-9]{0,2})\b)?/giu:
    /(?:(?:supplementary\s+)?tables?\b|(?:补充)?表(?:格)?)\s*S\s*([1-9][0-9]{0,2})\b(?:\s*[-–—至]\s*(?:S\s*)?([1-9][0-9]{0,2})\b)?/giu;
  const normalized=text.normalize('NFKC');
  for(const m of normalized.matchAll(pattern)){
    if(heading && /^\s*(?:is|was|has|shows?|contains?|compares?|lists?|appears?|refers?)\b|^\s*(?:展示|显示|见于|比较了|列出|引用)/iu.test(normalized.slice(m.index+m[0].length)))continue;
    const first=Number(m[1]),last=m[2]?Number(m[2]):first;
    if(last<first||last-first>49)continue;
    for(let i=first;i<=last;i++)ids.push(i);
  }
  return ids;
}
function crosscheckTables(docs,cite) {
  const aux=docs.filter(d=>/补充|附件|supplement|appendix/iu.test(d.role+' '+path.basename(d.path)));
  const main=docs.filter(d=>!aux.includes(d)&&/主文|正文|主稿|论文|manuscript|article|paper|main/iu.test(d.role+' '+path.basename(d.path)));
  if(!aux.length||!main.length)return;
  const citations=new Map(),captions=new Map();
  for(const [group,index,isHeading] of [[main,citations,false],[aux,captions,true]]){
    for(const doc of group)for(const row of doc.rows)for(const n of tableNumbers(row.text,isHeading))
      if(!index.has(n))index.set(n,{doc,row});
  }
  if(!citations.size)return;
  const ordered=[...captions.keys()].sort((a,b)=>a-b);
  const missing=[...citations.keys()].filter(n=>!captions.has(n));
  const focus=missing.length?missing:[...citations.keys()];
  const evidence=(map,n)=>{const hit=map.get(n);return hit&&cite(hit.doc,hit.row,'S'+n);};
  const refs=focus.slice(0,4).map(n=>evidence(citations,n));
  if(missing.length){
    for(const n of ordered.slice(-3))refs.push(evidence(captions,n));
    if(!ordered.length)refs.push(...aux.map(d=>d.primary));
    const coverage=aux.some(d=>!d.complete)?'补充材料的文本提取覆盖有限。':'请在原件中核对图片、表题和编号。';
    return {status:'表号待核对',detail:'正文引用 '+missing.slice(0,8).map(n=>'Table S'+n).join('、')+'。'+
      (ordered.length?'本次读到的补充表标题为 '+ordered.slice(-12).map(n=>'S'+n).join('、')+'。':'本次未定位到带编号的补充表标题。')+coverage,refs};
  }
  for(const n of focus.slice(0,4))refs.push(evidence(captions,n));
  return {status:'表号已定位',detail:'本次读取的正文引用在补充材料中均有对应编号的表题。',refs};
}
function changedRows(a,b) {
  // Require a unique corresponding line; ambiguous matches would attach the wrong evidence.
  const key=row=>{
    const t=row.text.trim().toLowerCase().replace(/\s+/g,' ');
    if(/^(?:conclusions?|结论)\s*[:：]/iu.test(t))return 'conclusion';
    if(!/\d/u.test(t)||t.replace(/[^\p{L}]/gu,'').length<3)return '';
    return t.replace(/\d+(?:\.\d+)?/g,'#');
  };
  const index=rows=>{
    const by=new Map();
    for(const row of rows){const k=key(row);if(k)by.set(k,by.has(k)?null:row);}
    return by;
  };
  const before=index(a.rows),after=index(b.rows),changed=[];
  for(const [k,old] of before){
    const next=after.get(k);
    if(old&&next&&old.text.trim()!==next.text.trim())changed.push({old,next});
  }
  const important=row=>Number(/指标|结论|结果|补充表|数据集|\b(?:conclusions?|scores?|datasets?|tables?|metrics?|accuracy|F1|AUROC|MAP|recall|precision)\b|%/iu.test(row.text));
  return changed.sort((a,b)=>important(b.next)-important(a.next)).slice(0,4);
}
function fieldReader(query) {
  const names=FIELD_LABELS.find(list=>list.some(s=>s.toLowerCase()===query.trim().toLowerCase()))||[query.trim()];
  const escape=name=>name.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  const labels=names.map(escape).join('|');
  const keyed=new RegExp('^\\s*(?:'+labels+')\\s*[:：=]\\s*(.{1,300}?)\\s*$','iu');
  const latex=names.includes('title')||names.includes('author')?
    new RegExp('^\\s*\\\\'+(names.includes('title')?'title':'author')+'\\{([^{}]{1,300})\\}\\s*$','u'):null;
  return row=>{
    if(!row)return;
    const match=row.text.match(keyed)||latex&&row.text.match(latex);
    if(!match)return names.includes('dataset count')?observedDatasetCount(row.text):undefined;
    const raw=match[1].normalize('NFKC').trim();
    if(names.includes('dataset count')){
      const count=/^([1-9][0-9]{0,3})\s*(?:(?:个(?:数据集)?)|datasets?)?[。.]?$/iu.exec(raw);
      return count?.[1]??observedDatasetCount(raw);
    }
    if(/^[+-]?[0-9]+(?:\.[0-9]+)?(?:\s*(?:%|ms|s|MB|GB|页|个))?[。.]?$/u.test(raw))
      return raw.replace(/[。.]$/u,'').replace(/\s+/gu,'');
    return raw.replace(/\s+/gu,' ');
  };
}
function fileItem(config,input){
  if(!input||typeof input.project!=='string'||typeof input.path!=='string'||
    (input.role!==undefined&&(typeof input.role!=='string'||input.role.length>48||/[\x00-\x1f]/u.test(input.role)))||
    (input.version!==undefined&&typeof input.version!=='string'))throw Error(DENIED);
  return exactItem(config,input.project,input.path).catch(()=>undefined);
}
async function analyzeManuscripts(config,request,signal) {
  abort(signal);
  const {mode,files,items=[]}=request||{};
  if(!['inspect','compare','review','consistency'].includes(mode)||!Array.isArray(files)||!files.length||
     files.length>BUDGET.files||(mode==='compare'&&files.length!==2)||(['review','consistency'].includes(mode)&&files.length<2)||
     !Array.isArray(items)||items.length>BUDGET.items||items.some(x=>typeof x!=='string'||!x.trim()||x.length>480))
    throw Error('请核对工作方式、文件数量和逐条核对内容');
  const deadline=Date.now()+BUDGET.milliseconds,docs=[],sources=[],findings=[],skipped=[];
  let remaining=BUDGET.totalBytes;
  for(const input of files){
    const item=await fileItem(config,input);
    if(!item)throw Error(DENIED);
    const opened=await secureOpen(item).catch(()=>undefined);
    if(!opened)throw Error(DENIED);
    try{
      if(input.version!==undefined&&input.version!==opened.version)throw Error(DENIED);
      const doc=await readSnapshot(config,item,opened,{deadline,remaining,signal});
      remaining-=opened.size;
      doc.role=input.role||'';doc.rows=rowsFor(doc);
      if(!doc.complete)skipped.push({project:doc.project,path:doc.path,reason:'正文可能包含空白页、扫描页或超出提取预算的内容，请核对原件'});
      docs.push(doc);
    }finally{await opened.file.close();}
  }
  const ids=new Map();
  let evidenceLimitReached=false;
  function source(doc,locator,text){
    const key=JSON.stringify([doc.project,doc.path,doc.role,locator,text]);
    if(ids.has(key))return ids.get(key);
    if(sources.length>=BUDGET.sources){evidenceLimitReached=true;return;}
    const ref='P'+(sources.length+1);ids.set(key,ref);
    sources.push({ref,project:doc.project,path:doc.path,version:doc.version,role:doc.role,locator,text,facts:doc.facts});
    return ref;
  }
  function cite(doc,row,query){
    return row?source(doc,locate(doc,row),compact(row.text,query)):undefined;
  }
  for(const doc of docs){
    if(doc.facts.pageCount){
      doc.primary=source(doc,'PDF 文档属性（第 1–'+doc.facts.pageCount+' 页）','此 PDF 共 '+doc.facts.pageCount+' 页。');
    }else if(doc.rows.length)doc.primary=cite(doc,doc.rows[0],'');
    else doc.primary=source(doc,'文件属性','文件大小为 '+doc.facts.bytes+' 字节。');
  }
  function finding(item,status,detail,refs){
    findings.push({item,status,detail,refs:[...new Set(refs.filter(Boolean))]});
  }
  if(mode==='compare'||mode==='review'){
    const [a,b]=docs;
    const equal=a.facts.sha256===b.facts.sha256,refs=[a.primary,b.primary];
    const groups=x=>x.parts.map(p=>p.text.split(/\r\n|\r|\n/).map(t=>t.trim()));
    const old=groups(a),next=groups(b);
    let count=0;
    const detailed=new Set();
    if(!equal)for(const {old:before,next:after} of changedRows(a,b)){
      const left=cite(a,before,''),right=cite(b,after,'');
      detailed.add(JSON.stringify([left,right]));count++;
      finding('版本差异 '+count,'文本差异','旧稿：'+compact(before.text,'').slice(0,180)+'。新稿：'+compact(after.text,'').slice(0,180)+'。',[left,right]);
    }
    for(let p=0;p<Math.max(old.length,next.length)&&!equal&&count<4;p++){
      const before=old[p]||[],after=next[p]||[];
      const first=Array.from({length:Math.max(before.length,after.length)},(_,i)=>i).find(i=>before[i]!==after[i]);
      if(first===undefined)continue;
      const loc=(doc,lines)=>{for(let i=first;i<lines.length;i++)if(lines[i])return cite(doc,{page:doc.parts[p]?.page,line:i+1,text:lines[i]},'');};
      const left=loc(a,before),right=loc(b,after);
      if((left||right)&&!detailed.has(JSON.stringify([left,right]))){count++;finding('版本差异 '+count,'文本差异','相同页序或文本位置首次出现差异，需结合排版核对。',[left,right]);}
    }
    const pages=a.facts.pageCount&&b.facts.pageCount?'；PDF 从 '+a.facts.pageCount+' 页到 '+b.facts.pageCount+' 页':'';
    finding('文件版本',equal?'字节一致':'文件有变化',
      (equal?'两份文件的 SHA-256 相同。':'两份文件的 SHA-256 不同'+pages+'。')+
      (!equal&&!count?'当前提取范围没有定位到文本差异，图像、格式和未提取内容需人工核对。':''),refs);
  }
  for(const query of items){
    if(mode==='consistency'&&/补充(?:材料|表).*编号|补充表|表号|table.*(?:reference|number|S\d)|supplement.*(?:id|number)/iu.test(query)){
      const tables=crosscheckTables(docs,cite);
      if(tables){finding(query,tables.status,tables.detail,tables.refs);continue;}
    }
    const readField=mode==='consistency'?fieldReader(query):null;
    const keyed=readField?docs.map(d=>d.rows.map(row=>({row,value:readField(row)})).filter(x=>x.value!==undefined)):[];
    const countOnly=mode==='consistency'&&FIELD_LABELS[2].some(s=>s.toLowerCase()===query.trim().toLowerCase());
    const matched=docs.map((d,i)=>keyed[i]?.[0]?.row||(countOnly?undefined:strongest(d.rows,query))),refs=docs.map((d,i)=>cite(d,matched[i],query));
    const missing=docs.filter((_,i)=>!matched[i]).map(d=>d.role||d.path);
    let status=missing.length?'缺少对应证据':REVIEW;
    let detail=missing.length?'在已提取范围未定位到相关行：'+missing.join('、')+'。':'已定位各文件的相关文字，请对照原文确认。';
    if(mode==='consistency'){
      // Only explicitly labeled values are comparable. Nearby values can belong to other measures.
      const values=matched.map(readField);
      if(keyed.some(entries=>new Set(entries.map(e=>e.value)).size>1)){
        status=REVIEW;detail='同一字段在一份文件中出现多个值，需要核对各自适用条件。';
        keyed.forEach((entries,i)=>entries.slice(0,3).forEach(e=>refs.push(cite(docs[i],e.row,query))));
      }else if(new Set(values.filter(v=>v!==undefined)).size>1||values.every(v=>v!==undefined)){
        status=new Set(values).size===1?'字段值一致':'字段值不一致';
        detail=docs.map((d,i)=>(d.role||d.path)+(values[i]===undefined?' 未定位到可核对数值':' = '+values[i])).join('；');
      }
    }else if(mode==='review'&&!missing.length)detail='已定位各版本相关文字；回复承诺是否体现在修订稿中，仍待逐条确认。';
    finding(query,status,detail,refs);
  }
  if(!items.length&&mode==='inspect')for(const doc of docs)finding('文件核对','原件已读',doc.facts.pageCount?'该 PDF 共 '+doc.facts.pageCount+' 页。':'已核对原文件属性。',[doc.primary]);
  for(const doc of docs){
    abort(signal);
    const item=await fileItem(config,doc);
    if(!item||!await stillCurrent(item,doc).catch(()=>false))throw Error(DENIED);
  }
  return {mode,partial:skipped.length>0||evidenceLimitReached,sources,findings,
    diagnostics:{projects:[...new Set(docs.map(d=>d.project))],skipped,budget:BUDGET,candidateLimitReached:evidenceLimitReached}};
}
module.exports={analyzeManuscripts,readSnapshot,BUDGET};
