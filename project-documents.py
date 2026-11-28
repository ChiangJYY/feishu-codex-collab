#!/usr/bin/env python3
"""Extract bounded text from a project document received on standard input."""
import argparse
import io
import json
import os
import posixpath
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import zipfile
import zlib
from pathlib import Path
from xml.parsers import expat


MAX_INPUT = 12 * 1024 * 1024
MAX_PART = 8 * 1024 * 1024
MAX_XML = 24 * 1024 * 1024
MAX_PARTS = 4096
MAX_PAGES = 40
MAX_CHARS = 20000
WORD = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
DRAWING = "http://schemas.openxmlformats.org/drawingml/2006/main"
SHEET = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
PRESENTATION = "http://schemas.openxmlformats.org/presentationml/2006/main"
REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
PACKAGE_REL = "http://schemas.openxmlformats.org/package/2006/relationships"


class Full(Exception):
    pass


class Output:
    def __init__(self, limit):
        self.limit = limit
        self.parts = []
        self.size = 0

    def add(self, text):
        remaining = self.limit - self.size
        if not text:
            return
        self.parts.append(text[:remaining])
        self.size += min(len(text), remaining)
        if self.size == self.limit:
            raise Full

    def value(self):
        return "".join(self.parts).strip()


def archive(data):
    # Bound the central directory before ZipFile constructs Python objects.
    pos = data.rfind(b"PK\x05\x06", max(0, len(data) - 65557))
    if pos < 0 or len(data) - pos < 22:
        raise ValueError()
    _, disk, central_disk, count_here, count, central_size, _, comment = struct.unpack_from("<4s4H2IH", data, pos)
    if (disk or central_disk or count != count_here or count > MAX_PARTS or central_size > 1024 * 1024
            or pos+22+comment != len(data) or data[pos-20:pos-16] == b"PK\x06\x07"):
        raise ValueError()
    z = zipfile.ZipFile(io.BytesIO(data))
    if len(z.infolist()) != count or len(set(z.namelist())) != count:
        z.close()
        raise ValueError()
    return z


def parse_member(z, member, budget, start, end, characters):
    info = z.getinfo(member)
    if info.flag_bits & 1 or info.compress_type not in {zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED}:
        raise ValueError()
    if info.file_size > MAX_PART or budget[0] + info.file_size > MAX_XML:
        return False
    budget[0] += info.file_size
    parser = expat.ParserCreate(namespace_separator=" ")
    def reject(*_):
        raise ValueError()
    parser.StartDoctypeDeclHandler = reject
    parser.ExternalEntityRefHandler = reject
    parser.StartElementHandler = start
    parser.EndElementHandler = end
    parser.CharacterDataHandler = characters
    with z.open(info) as src:
        while True:
            chunk = src.read(32768)
            parser.Parse(chunk, not chunk)
            if not chunk:
                break
    return True


def document_text(z, member, ns, out, budget):
    prefix = ns + " "
    inside = False
    def start(tag, _):
        nonlocal inside
        if tag == prefix + "t":
            inside = True
        elif tag == prefix + "tab":
            out.add("\t")
        elif tag in (prefix + "br", prefix + "cr"):
            out.add("\n")
    def end(tag):
        nonlocal inside
        if tag == prefix + "t":
            inside = False
        elif tag == prefix + "p":
            out.add("\n")
    parse_member(z, member, budget, start, end, lambda text: out.add(text) if inside else None)


def shared_strings(z, budget):
    if "xl/sharedStrings.xml" not in z.NameToInfo:
        return []
    strings = []
    parts = []
    inside_t = False
    phonetic = 0
    total = 0
    def start(tag, _):
        nonlocal inside_t, phonetic
        if tag == SHEET+" si":
            parts.clear()
        elif tag == SHEET+" rPh":
            phonetic += 1
        elif tag == SHEET+" t":
            inside_t = True
    def end(tag):
        nonlocal inside_t, phonetic
        if tag == SHEET+" t":
            inside_t = False
        elif tag == SHEET+" rPh":
            phonetic -= 1
        elif tag == SHEET+" si":
            if len(strings) >= 32768:
                raise Full
            strings.append("".join(parts))
    def text(value):
        nonlocal total
        if inside_t and not phonetic:
            total += len(value)
            if total > 1024 * 1024:
                raise Full
            parts.append(value)
    try:
        parse_member(z, "xl/sharedStrings.xml", budget, start, end, text)
    except Full:
        pass
    return strings


def sheet_text(z, member, strings, out, budget, title=None):
    cell_type = None
    field = None
    parts = []
    cell_size = 0
    ref = ""
    has_value = False
    in_row = False
    def start(tag, attrs):
        nonlocal cell_type, field, cell_size, ref
        if tag == SHEET+" c":
            cell_type = attrs.get("t", "n")
            ref = attrs.get("r", "")
            cell_size = 0
            parts.clear()
        elif cell_type is not None and (tag == SHEET+" v" or (tag == SHEET+" t" and cell_type == "inlineStr")):
            field = tag
    def text(value):
        nonlocal cell_size
        if field and cell_size < MAX_CHARS:
            chunk = value[:MAX_CHARS-cell_size]
            parts.append(chunk)
            cell_size += len(chunk)
    def end(tag):
        nonlocal cell_type, field, has_value, in_row
        if tag == field:
            field = None
        if tag == SHEET+" c":
            value = "".join(parts)
            if cell_type == "s":
                index = int(value) if re.fullmatch(r"[0-9]{1,8}", value) else -1
                value = strings[index] if 0 <= index < len(strings) else ""
            if cell_type == "b" and value in ("0", "1"):
                value = "TRUE" if value == "1" else "FALSE"
            if value:
                if title and not has_value:
                    out.add("【工作表 " + title + "】\n")
                has_value = True
                in_row = True
                out.add((ref + "=" if re.fullmatch(r"[A-Z]{1,3}[1-9][0-9]{0,6}", ref) else "") + value + "\t")
            cell_type = None
        elif tag == SHEET+" row" and in_row:
            out.add("\n")
            in_row = False
    parse_member(z, member, budget, start, end, text)


def numbered(names, pattern):
    matches = []
    for name in names:
        match = re.fullmatch(pattern, name)
        if match:
            matches.append((int(match[1]), name))
    return [name for _, name in sorted(matches)[:MAX_PAGES]]


def ordered_parts(z, kind, budget):
    if kind == "xlsx":
        folder, manifest, item = "xl", "workbook.xml", SHEET+" sheet"
        pattern = r"xl/worksheets/sheet([1-9][0-9]{0,5})\.xml"
    else:
        folder, manifest, item = "ppt", "presentation.xml", PRESENTATION+" sldId"
        pattern = r"ppt/slides/slide([1-9][0-9]{0,5})\.xml"
    names = set(z.namelist())
    index = folder+"/"+manifest
    links_file = folder+"/_rels/"+manifest+".rels"
    if index not in names or links_file not in names:
        return [(p,None) for p in numbered(names,pattern)]
    links = {}
    order = []
    def read_link(tag, attrs):
        if tag != PACKAGE_REL+" Relationship" or attrs.get("TargetMode", "Internal") != "Internal":
            return
        target = attrs.get("Target","")
        part = posixpath.normpath(target[1:] if target.startswith("/") else posixpath.join(folder,target))
        if part in names and re.fullmatch(pattern,part):
            links[attrs.get("Id","")] = part
    def read_index(tag, attrs):
        if tag == item and len(order)<MAX_PAGES:
            part = links.get(attrs.get(REL+" id"))
            if part:
                order.append((part,attrs.get("name","")[:128]))
    noop = lambda *_: None
    parse_member(z, links_file, budget, read_link, noop, noop)
    parse_member(z, index, budget, read_index, noop, noop)
    return order


def office(data, kind, limit):
    out, budget = Output(limit), [0]
    with archive(data) as z:
        try:
            if kind == "docx":
                document_text(z, "word/document.xml", WORD, out, budget)
            elif kind == "pptx":
                for part,_ in ordered_parts(z, kind, budget):
                    document_text(z, part, DRAWING, out, budget)
            else:
                strings = shared_strings(z, budget)
                for part,title in ordered_parts(z, kind, budget):
                    sheet_text(z, part, strings, out, budget, title)
        except Full:
            pass
    return out.value()


PDFKIT = """
ObjC.import('Foundation'); ObjC.import('PDFKit');
function run(args) {
  var doc = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(args[0]));
  if (!doc || doc.isNil() || doc.isLocked) return '';
  var limit = Number(args[1]), text = '';
  for (var i=0; i<Math.min(doc.pageCount,40) && text.length<limit; i++) {
    var page=doc.pageAtIndex(i), s=page && !page.isNil() ? page.string : undefined;
    if (s && !s.isNil()) text += ObjC.unwrap(s).slice(0,limit-text.length)+'\\n';
  }
  return text.slice(0,limit);
}
"""


def reader_limits():
    import resource
    resource.setrlimit(resource.RLIMIT_FSIZE, (2 * 1024 * 1024, 2 * 1024 * 1024))
    resource.setrlimit(resource.RLIMIT_CPU, (5, 5))
    if sys.platform.startswith("linux"):
        resource.setrlimit(resource.RLIMIT_AS, (512 * 1024 * 1024, 512 * 1024 * 1024))


def run_reader(command, stdin, limit, trim=True):
    with tempfile.TemporaryFile() as output:
        try:
            result = subprocess.run(command, input=stdin, stdout=output, stderr=subprocess.DEVNULL,
                                    timeout=6, check=False, preexec_fn=reader_limits if os.name=="posix" else None)
        except (OSError, subprocess.SubprocessError):
            return ""
        if result.returncode:
            return ""
        output.seek(0)
        value = output.read(4*limit).decode("utf-8", errors="ignore")[:limit]
        return value.strip() if trim else value


def pdf(data, limit):
    if b"%PDF-" not in data[:1024]:
        return ""
    # launchd can have a short PATH even when Homebrew is installed.
    exe = shutil.which("pdftotext")
    if not exe and sys.platform == "darwin":
        exe = next((p for p in ("/opt/homebrew/bin/pdftotext","/usr/local/bin/pdftotext") if os.access(p,os.X_OK)), None)
    if exe:
        text = run_reader([exe, "-f", "1", "-l", str(MAX_PAGES), "-enc", "UTF-8", "-", "-"], data, limit)
        if text:
            return text
    if sys.platform == "darwin" and os.access("/usr/bin/osascript", os.X_OK):
        # PDFKit needs a seekable URL. Only this bounded byte copy is passed
        # into the native reader; the originating project path is never used.
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder) / "input.pdf"
            source.write_bytes(data)
            return run_reader(["/usr/bin/osascript","-l","JavaScript","-",str(source),str(limit)], PDFKIT.encode(), limit)
    return ""


def pdf_evidence(data, limit, metadata_only):
    if b"%PDF-" not in data[:1024]:
        raise ValueError()
    with tempfile.TemporaryDirectory() as folder:
        source = Path(folder) / "evidence.pdf"
        source.write_bytes(data)
        # The file contains only the already-opened authorized snapshot.
        info = shutil.which("pdfinfo")
        if info:
            report = run_reader([info, str(source)], b"", 20000)
            count = re.search(r"^Pages:\s*([1-9][0-9]{0,6})\s*$", report, re.M)
            if re.search(r"^Encrypted:\s+yes\b", report, re.M | re.I):
                raise ValueError()
            if count:
                total = int(count[1])
                pages = []
                complete = False
                reader = shutil.which("pdftotext")
                if reader and not metadata_only:
                    last = min(total, MAX_PAGES)
                    raw = run_reader([reader, "-f", "1", "-l", str(last), "-enc", "UTF-8", str(source), "-"],
                                     b"", limit+1, trim=False)
                    parts = raw[:limit].split("\f")
                    complete = total <= MAX_PAGES and len(raw) <= limit and len(parts) > last
                    pages = [s.strip() for s in parts[:last]]
                return {"pageCount":total, "pages":pages, "complete":complete}
        if sys.platform == "darwin" and os.access("/usr/bin/osascript", os.X_OK):
            script = r"""
ObjC.import('Foundation'); ObjC.import('PDFKit');
function run(args) {
  var d=$.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(args[0]));
  if (!d || d.isNil() || d.isLocked || d.pageCount < 1) return '';
  var left=Number(args[1]), pages=[], n=Number(d.pageCount), complete=(n<=40 && args[2]!=='count');
  if (args[2]!=='count') for (var i=0;i<Math.min(n,40);i++) {
    var s=d.pageAtIndex(i).string, value=s && !s.isNil() ? ObjC.unwrap(s) : '';
    if (value.length>left) complete=false;
    pages.push(value.slice(0,left)); left-=Math.min(value.length,left);
    if (!left && i+1<n) { complete=false; break; }
  }
  return JSON.stringify({pageCount:n,pages:pages,complete:complete});
}"""
            text = run_reader(["/usr/bin/osascript", "-l", "JavaScript", "-", str(source), str(limit),
                               "count" if metadata_only else "text"], script.encode(), limit*6+1000)
            if text:
                return json.loads(text)
    raise ValueError()


def main():
    cli = argparse.ArgumentParser()
    cli.add_argument("--stdin-ext", choices=("docx","pptx","xlsx","pdf"), required=True)
    cli.add_argument("--max-chars", type=int, default=4000)
    cli.add_argument("--evidence", choices=("text","count"))
    args = cli.parse_args()
    if not 1 <= args.max_chars <= MAX_CHARS:
        return 2
    bound = 64 * 1024 * 1024 if args.evidence and args.stdin_ext == "pdf" else MAX_INPUT
    data = sys.stdin.buffer.read(bound + 1)
    if not data or len(data) > bound:
        return 2
    try:
        if args.evidence and args.stdin_ext == "pdf":
            print(json.dumps(pdf_evidence(data,args.max_chars,args.evidence=="count"),ensure_ascii=False))
            return 0
        text = pdf(data,args.max_chars) if args.stdin_ext == "pdf" else office(data,args.stdin_ext,args.max_chars)
    except (ValueError, OSError, KeyError, RuntimeError, struct.error, zlib.error, zipfile.BadZipFile, expat.ExpatError, EOFError):
        return 2
    text = "".join(c if c in "\n\t" or ord(c) >= 32 else " " for c in text).strip()
    if not text:
        return 2
    sys.stdout.buffer.write(text.encode("utf-8"))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
