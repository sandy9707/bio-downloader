#!/usr/bin/env python3
"""Build BioDownloader-Pro-<version>-linux-amd64.deb from a native Linux x86_64 Rust `biodl` binary,
`tauri-app/ui/` assets, verified Linux Mihomo, and checksum-verified portable musl aria2 + axel."""
import argparse
import hashlib
import json
import os
import platform
import shutil
import subprocess
import tempfile
from datetime import datetime, timezone
from pathlib import Path

APP = Path("opt/bio-downloader-pro")
MIHOMO_SHA256 = "3c77dc4fd0146da0b62f7ea8d5e69f3552abd5c1e5ab8955a570e62ded935ea8"
MIHOMO_SIZE = 47460478


def digest(file: Path) -> str:
    h = hashlib.sha256()
    with file.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def verify_elf64_x86_64(file: Path, label: str) -> None:
    hdr = file.read_bytes()[:20]
    if hdr[:6] != b"\x7fELF\x02\x01" or hdr[18:20] != b"\x3e\x00":
        raise ValueError(f"{label} is not a Linux x86_64 ELF64 binary: {file}")


def build(args: argparse.Namespace) -> None:
    if (platform.system(), platform.machine()) != ("Linux", "x86_64"):
        raise ValueError("A native Linux x86_64 builder is required")

    verify_elf64_x86_64(args.biodl, "biodl")
    if args.mihomo.stat().st_size != MIHOMO_SIZE or digest(args.mihomo) != MIHOMO_SHA256:
        raise ValueError("mihomo-linux-amd64 size or SHA-256 mismatch")
    verify_elf64_x86_64(args.mihomo, "mihomo-linux-amd64")

    if not (args.ui / "index.html").is_file() or not (args.ui / "app.js").is_file():
        raise ValueError("Invalid tauri-app/ui directory")

    required_aria2 = {
        "aria2c",
        "aria2c.bin",
        "musl/ld-musl-x86_64.so.1",
        "COPYING",
        "ca-certificates.crt",
        "sources.json",
        "aria2-1.37.0.tar.gz",
    }
    aria2_files = {p.relative_to(args.aria2).as_posix() for p in args.aria2.rglob("*") if p.is_file()}
    if not required_aria2 <= aria2_files or any(p.is_symlink() for p in args.aria2.rglob("*")):
        raise ValueError("Incomplete or symlinked portable musl aria2 bundle")

    if not args.axel.is_file():
        raise ValueError("Missing Linux axel binary")

    args.output.mkdir(parents=True, exist_ok=True)
    filename = f"BioDownloader-Pro-{args.version}-linux-amd64.deb"
    destination = args.output / filename
    if destination.exists():
        destination.unlink()

    epoch = int(datetime.now(timezone.utc).timestamp())
    with tempfile.TemporaryDirectory(prefix="biodl-pro-deb-", dir=args.output) as temp:
        pkg = Path(temp) / "package"
        app = pkg / APP
        res = app / "resources"
        (res / "managed-mihomo").mkdir(parents=True)
        (res / "bin/linux").mkdir(parents=True)

        # 1. Native Rust headless binary
        biodl_dst = app / "biodl"
        shutil.copy2(args.biodl, biodl_dst)
        biodl_dst.chmod(0o755)

        # 2. Exact tauri-app/ui assets (excluding tests/ and hidden files)
        ui_dst = app / "ui"
        shutil.copytree(
            args.ui,
            ui_dst,
            ignore=shutil.ignore_patterns("tests", ".*", "*.map"),
        )

        # 3. Verified Linux Mihomo
        mihomo_dst = res / "managed-mihomo/mihomo-linux-amd64"
        shutil.copy2(args.mihomo, mihomo_dst)
        mihomo_dst.chmod(0o755)

        # 4. Verified portable musl aria2 + axel
        aria2_dst = res / "bin/linux/aria2"
        shutil.copytree(args.aria2, aria2_dst)
        probe = subprocess.check_output(
            [str(aria2_dst / "aria2c"), "--version"],
            text=True,
            env={"PATH": "/usr/bin:/bin", "LC_ALL": "C"},
        )
        enabled = set(probe.split("Enabled Features: ")[1].splitlines()[0].split(", "))
        if not {"HTTPS", "SFTP"} <= enabled:
            raise ValueError(f"Portable aria2 missing HTTPS/SFTP: {enabled}")

        axel_dst = res / "bin/linux/axel"
        shutil.copy2(args.axel, axel_dst)
        axel_dst.chmod(0o755)
        for notice in ("AXEL-Debian-copyright", "AXEL-LICENSE.txt", "OPENSSL-LICENSE.txt"):
            cand = args.axel.parent / notice
            if cand.is_file():
                shutil.copy2(cand, res / "bin/linux" / notice)

        (app / "THIRD_PARTY_NOTICES.md").write_text(
            "# BioDownloader Pro for Linux\n\n"
            "This package contains the pure-Rust BioDownloader Pro headless Linux Web server & CLI (`biodl`), "
            "Mihomo Linux x86_64 routing engine (`resources/managed-mihomo/mihomo-linux-amd64`), "
            "standalone musl aria2 1.37.0 (`resources/bin/linux/aria2/`), and Axel 2.17.11 (`resources/bin/linux/axel`).\n",
            encoding="utf-8",
        )

        # 5. /usr/bin/biodl-pro wrapper (for system apt/dpkg installs; zero-root dpkg-deb -x calls opt/bio-downloader-pro/biodl directly)
        usr_bin = pkg / "usr/bin"
        usr_bin.mkdir(parents=True)
        wrapper = usr_bin / "biodl-pro"
        wrapper.write_text('#!/usr/bin/env bash\nexec /opt/bio-downloader-pro/biodl "$@"\n', encoding="utf-8")
        wrapper.chmod(0o755)

        # 6. DEBIAN/control
        control = pkg / "DEBIAN/control"
        control.parent.mkdir()
        control.write_text(
            "\n".join(
                [
                    "Package: biodownloader-pro",
                    f"Version: {args.version}",
                    "Architecture: amd64",
                    "Maintainer: BioDownloader Team <support@yeyeziblog.eu.org>",
                    "Depends: bash, libc6 (>= 2.34), libstdc++6, libgcc-s1, ca-certificates, curl, libssl3, zlib1g",
                    "Description: BioDownloader Pro headless Linux Web server and CLI for biological sequencing data",
                ]
            )
            + "\n",
            encoding="utf-8",
        )

        # Normalize permissions (important: Mihomo must be 0755, no group/world write bits)
        for p in [pkg, *pkg.rglob("*")]:
            if not p.is_symlink():
                if p.is_dir():
                    p.chmod(0o755)
                else:
                    p.chmod(0o755 if (p.stat().st_mode & 0o111) else 0o644)
            os.utime(p, (epoch, epoch), follow_symlinks=False)

        deb_cmd = ["dpkg-deb", "--root-owner-group", "-Zxz", "-z6"]
        if "--threads-max" in subprocess.run(["dpkg-deb", "--help"], capture_output=True, text=True).stdout:
            deb_cmd.append("--threads-max=4")
        out_tmp = Path(temp) / filename
        subprocess.run(
            [*deb_cmd, "--build", str(pkg), str(out_tmp)],
            check=True,
            env={**os.environ, "SOURCE_DATE_EPOCH": str(epoch)},
        )
        shutil.move(str(out_tmp), str(destination))

    sha = digest(destination)
    (args.output / "SHA256SUMS.linux.txt").write_text(f"{sha}  {filename}\n", encoding="utf-8")
    print(
        json.dumps(
            {
                "version": args.version,
                "file": filename,
                "bytes": destination.stat().st_size,
                "sha256": sha,
            }
        )
    )


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--version", required=True)
    p.add_argument("--biodl", required=True, type=Path)
    p.add_argument("--ui", required=True, type=Path)
    p.add_argument("--mihomo", required=True, type=Path)
    p.add_argument("--aria2", required=True, type=Path)
    p.add_argument("--axel", required=True, type=Path)
    p.add_argument("--output", required=True, type=Path)
    build(p.parse_args())
