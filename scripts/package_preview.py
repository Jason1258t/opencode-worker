"""Write a stable, private tar.gz without build-host identities or extended attributes."""
import gzip
from pathlib import Path
import stat
import sys
import tarfile


def pack(root, output):
    if root.is_symlink() or not root.is_dir() or output.resolve().is_relative_to(root.resolve()):
        raise ValueError("expected separate staging directory and output")
    with output.open("xb") as dest:
        with gzip.GzipFile(filename="", fileobj=dest, mode="wb", mtime=0, compresslevel=6) as compressed, \
                tarfile.open(fileobj=compressed, mode="w|", format=tarfile.PAX_FORMAT) as archive:
            def visit(path):
                st = path.lstat()
                name = path.relative_to(root.parent).as_posix()
                if any(ord(c) < 32 or c == "\\" for c in name):
                    raise ValueError("unsupported package path")
                # Construct fresh metadata. Do not retain local uid, user,
                # group, host timestamps, ACLs or platform-specific headers.
                entry = tarfile.TarInfo(name)
                entry.mode = 0o700 if st.st_mode & 0o111 else 0o600
                if stat.S_ISDIR(st.st_mode):
                    entry.type = tarfile.DIRTYPE
                    entry.mode = 0o700
                    archive.addfile(entry)
                    for child in sorted(path.iterdir(), key=lambda p: p.name):
                        visit(child)
                elif stat.S_ISREG(st.st_mode) and st.st_nlink == 1:
                    entry.size = st.st_size
                    with path.open("rb") as stream:
                        archive.addfile(entry, stream)
                else:
                    raise ValueError("refusing link or special file in package")
            visit(root)


if __name__ == "__main__":
    bundle, package = sys.argv[1:]
    pack(Path(bundle), Path(package))
