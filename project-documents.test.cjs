'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const path = require('node:path');
const script = path.join(__dirname,'project-documents.py');
const py = process.env.PYTHON || 'python3';
const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const X = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
function zip(files) {
  const cmd = 'import sys,json,zipfile,io\nb=io.BytesIO()\nwith zipfile.ZipFile(b,"w",zipfile.ZIP_DEFLATED) as z:\n for k,v in json.load(sys.stdin): z.writestr(k,v)\nsys.stdout.buffer.write(b.getvalue())';
  const result = spawnSync(py,['-c',cmd],{input:JSON.stringify(files),maxBuffer:2**20});
  assert.equal(result.status,0);
  return result.stdout;
}
function extract(type, bytes, limit=1000) {
  return spawnSync(py,[script,'--stdin-ext',type,'--max-chars',String(limit)],{input:bytes,encoding:'utf8',timeout:15000});
}
function syntheticPDF() {
  const stream='BT /F1 15 Tf 45 750 Td (Private PDF fixture) Tj ET';
  const objects=['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`];
  let source='%PDF-1.4\n', xref='0000000000 65535 f \n';
  for(const [index,obj] of objects.entries()){
    xref+=String(source.length).padStart(10,'0')+' 00000 n \n';source+=`${index+1} 0 obj\n${obj}\nendobj\n`;
  }
  const offset=source.length;source+=`xref\n0 6\n${xref}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${offset}\n%%EOF\n`;
  return Buffer.from(source);
}
test('DOCX reconstructs paragraph runs, tabs and table-cell text with exact output cap',()=>{
  const bytes=zip([['word/document.xml',`<w:document xmlns:w="${W}"><w:p><w:r><w:t>中文</w:t></w:r><w:tab/><w:r><w:t>实验</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>表格</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:document>`]]);
  assert.equal(extract('docx',bytes).stdout,'中文\t实验\n表格');
  assert.equal(extract('docx',bytes,4).stdout,'中文\t实');
});
test('PPTX extracts visible slide text in numerical part order and excludes notes',()=>{
  const slide=s=>`<a:p xmlns:a="${A}"><a:r><a:t>${s}</a:t></a:r></a:p>`;
  assert.equal(extract('pptx',zip([['ppt/slides/slide10.xml',slide('十')],['ppt/slides/slide2.xml',slide('二')],['ppt/notesSlides/notesSlide2.xml',slide('私有备注')]])).stdout,'二\n十');
});
test('XLSX resolves shared strings and inline strings, emits cell locations and saved formula results',()=>{
  const ss=`<sst xmlns="${X}"><si><t>准确率</t></si><si><t>unused</t></si></sst>`;
  const sheet=`<worksheet xmlns="${X}"><sheetData><row><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>训练</t></is></c><c r="C1"><f>ANYTHING()</f><v>89</v></c></row></sheetData></worksheet>`;
  assert.equal(extract('xlsx',zip([['xl/sharedStrings.xml',ss],['xl/worksheets/sheet1.xml',sheet]])).stdout,'A1=准确率\tB1=训练\tC1=89');
});
test('malformed ZIP, XML entities, paths outside selected parts and oversized inputs produce no text',()=>{
  const dtd=`<!DOCTYPE w:document [<!ENTITY x SYSTEM "file:///etc/hosts">]><w:document xmlns:w="${W}"><w:t>&x;</w:t></w:document>`;
  for(const bytes of [Buffer.from('invalid'),zip([['word/document.xml',dtd]]),zip([['../word/document.xml',dtd]]),Buffer.alloc(12*2**20+1)]) {
    const r=extract('docx',bytes);assert.equal(r.status,2);assert.equal(r.stdout,'');
  }
});
test('manifest order and sheet names distinguish equal cell references in multiple sheets',()=>{
  const rel='http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const packageRel='http://schemas.openxmlformats.org/package/2006/relationships';
  const manifest=`<workbook xmlns="${X}" xmlns:r="${rel}"><sheets><sheet name="测试" r:id="second"/><sheet name="训练" r:id="first"/></sheets></workbook>`;
  const links=`<Relationships xmlns="${packageRel}"><Relationship Id="first" Target="worksheets/sheet1.xml"/><Relationship Id="second" Target="/xl/worksheets/sheet2.xml"/></Relationships>`;
  const sheet=n=>`<worksheet xmlns="${X}"><sheetData><row><c r="A1"><v>${n}</v></c></row></sheetData></worksheet>`;
  const r=extract('xlsx',zip([['xl/workbook.xml',manifest],['xl/_rels/workbook.xml.rels',links],
    ['xl/worksheets/sheet1.xml',sheet(123)],['xl/worksheets/sheet2.xml',sheet(45)]]));
  assert.equal(r.stdout,'【工作表 测试】\nA1=45\t\n【工作表 训练】\nA1=123');
});
test('PDF extracts a text-layer fixture from stdin',()=>{
  const r=extract('pdf',syntheticPDF());assert.equal(r.status,0);assert.equal(r.stdout,'Private PDF fixture');
});
test('macOS built-in PDFKit reads the same text-layer fixture without Poppler', {skip:process.platform!=='darwin'},()=>{
  const cmd='import sys,runpy\nfrom unittest.mock import patch\nm=runpy.run_path(sys.argv[1])\nwith patch("shutil.which",return_value=None),patch("os.access",side_effect=lambda p,mode:p=="/usr/bin/osascript"):\n print(m["pdf"](sys.stdin.buffer.read(),1000),end="")';
  const r=spawnSync(py,['-c',cmd,script],{input:syntheticPDF(),encoding:'utf8',timeout:15000});
  assert.equal(r.status,0);assert.equal(r.stdout,'Private PDF fixture');
});

test('native PDFKit reports physical count and per-page text when Poppler is unavailable',{skip:process.platform!=='darwin'},()=>{
  const cmd=[
    'import sys,runpy,json','from unittest.mock import patch','m=runpy.run_path(sys.argv[1])',
    'with patch("shutil.which",return_value=None):',
    ' print(json.dumps(m["pdf_evidence"](sys.stdin.buffer.read(),1000,False)))'
  ].join('\n');
  const r=spawnSync(py,['-c',cmd,script],{input:syntheticPDF(),encoding:'utf8',timeout:15000});
  assert.equal(r.status,0);const evidence=JSON.parse(r.stdout);
  assert.equal(evidence.pageCount,1);assert.deepEqual(evidence.pages.map(s=>s.trim()),['Private PDF fixture']);
  assert.equal(evidence.complete,true);
});
