"""Place one streamed attachment beneath a verified, project-scoped inbox."""
import hashlib
import os
import shutil
import sys
import uuid
import zipfile

def digest(stream):
    result = hashlib.sha256()
    for chunk in iter(lambda: stream.read(1024 * 1024), b""):
        result.update(chunk)
    return result.digest()

def install(root, device, inode, name, source):
    if os.path.basename(name) != name or name.startswith("."):
        raise ValueError("invalid filename")
    ext = os.path.splitext(name)[1].lower()
    with open(source, "rb") as data:
        head = data.read(1024)
        if ext == ".pdf" and b"%PDF-" not in head:
            raise ValueError("invalid PDF")
        if ext in (".txt", ".csv", ".md") and b"\x00" in head:
            raise ValueError("invalid text file")
        if ext in (".docx", ".xlsx"):
            member = "word/document.xml" if ext == ".docx" else "xl/workbook.xml"
            with zipfile.ZipFile(source) as archive:
                archive.getinfo(member)
    flags = os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW
    root_fd = os.open(root, flags)
    try:
        stat = os.fstat(root_fd)
        if (stat.st_dev, stat.st_ino) != (int(device), int(inode)):
            raise ValueError("project changed")
        try:
            os.mkdir("协作收件", 0o700, dir_fd=root_fd)
        except FileExistsError:
            pass
        inbox = os.open("协作收件", flags, dir_fd=root_fd)
        try:
            staging = "." + uuid.uuid4().hex
            fd = os.open(staging, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600, dir_fd=inbox)
            try:
                with os.fdopen(fd, "wb") as out, open(source, "rb") as data:
                    shutil.copyfileobj(data, out)
                    out.flush()
                    os.fsync(out.fileno())
                try:
                    os.link(staging, name, src_dir_fd=inbox, dst_dir_fd=inbox, follow_symlinks=False)
                except FileExistsError:
                    with os.fdopen(os.open(name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=inbox), "rb") as old, open(source, "rb") as new:
                        if digest(old) != digest(new):
                            raise ValueError("another attachment occupies this name")
                os.fsync(inbox)
            finally:
                os.unlink(staging, dir_fd=inbox)
        finally:
            os.close(inbox)
    finally:
        os.close(root_fd)

if __name__ == "__main__":
    install(*sys.argv[1:])
