'use strict';
const fs=require('node:fs');
const path=require('node:path');

let sections;
function guidePage(page) {
  if(!sections){
    const bundled=path.join(__dirname,'docs','使用指南.md');
    const file=fs.existsSync(bundled)?bundled:path.join(__dirname,'guide.md');
    const markdown=fs.readFileSync(file,'utf8');
    sections=markdown.split(/^## /mu).slice(1).map(part=>{
      const [title,...lines]=part.trim().split('\n');
      const body=lines.filter(line=>!line.startsWith('```')&&!/^\|[\s|:-]+\|$/u.test(line))
        .map(line=>line.replace(/^\| (.+?) \| (.+) \|$/u,'$1　$2').replace(/`|\*\*/g,'')).join('\n').trim();
      return {title,body};
    });
  }
  if(!page || !sections[page-1])return '飞书科研协作使用指南\n'+sections.map((s,i)=>(i+1)+'. '+s.title).join('\n')+'\n\n私聊发送「手册 1」开始。可随时直接发送其他章节编号，例如「手册 4」。';
  const section=sections[page-1];
  return section.title+'\n\n'+section.body+(page<sections.length?'\n\n下一章：手册 '+(page+1):'\n\n回复「手册」可返回目录。');
}
module.exports={guidePage};
