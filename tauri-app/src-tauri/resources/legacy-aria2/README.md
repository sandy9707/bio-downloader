# Tauri legacy aria2 runtime (macOS arm64 14+)

This directory is independent of the Electron client engine. Only seven pinned runtime files are vendored: `bin/aria2c` and six `lib/*.dylib`. Normal macOS configuration maps those exact files to `resource_dir/legacy-aria2/{bin,lib}`. Do not flatten this layout. Non-system load dependencies use relative `@loader_path`; the main app does not load these libraries.

The trusted SHA-256 and size manifest is compiled into [legacy_aria2.rs](<../../src/legacy_aria2.rs>), not read from this document. Both initial availability and start/spawn checks require the complete set. Missing/different resources or macOS below 14/unknown disable only legacy recovery and preserve original files/checkpoints. The app's deployment target is not raised.

## Source and license provenance

- aria2 1.37.0: unmodified [official release source](https://github.com/aria2/aria2/releases/download/release-1.37.0/aria2-1.37.0.tar.gz), source archive SHA-256 `8e7021c6d5e8f8240c9cc19482e0c8589540836747744724d86bf8af5a21f0e8`. GPLv2-or-later and OpenSSL linking exception; see upstream [COPYING](https://github.com/aria2/aria2/blob/release-1.37.0/COPYING) and [LICENSE.OpenSSL](https://github.com/aria2/aria2/blob/release-1.37.0/LICENSE.OpenSSL).
- SQLite 3.53.4: public domain, https://www.sqlite.org/copyright.html.
- libssh2 1.11.1 (Homebrew revision 4): BSD-style, https://libssh2.org/.
- c-ares 1.34.8: MIT-style, https://c-ares.org/.
- gettext/libintl 1.0: applicable GNU license and distribution obligations must be included before release, https://www.gnu.org/software/gettext/.
- OpenSSL 3.6.4 (libssl/libcrypto): Apache-2.0, https://www.openssl.org/.

Local private build evidence is maintained separately in `T/aria2-reproducible-build-20261123`: recipe.sh, relocate.py, result.md, licenses/, logs/runtime-dependencies.json and logs/dependency-receipts/. This is a provenance reference, not a runtime path. No Homebrew/cache/source tree was copied into this client tree. The build used AppleTLS for HTTPS and has a closed non-system loader dependency set according to that report; it is not fully static or proven bit-reproducible.

**Not release clearance:** these references do not replace required notices, corresponding-source delivery/access, or dependency license review. Existing distribution HOLD remains. Files have ad-hoc signatures, not Developer ID signing/notarization. Signing or changing Mach-O bytes later requires a reviewed manifest update.

**Existing Mac packages do not update automatically:** changing source/config/resources here does not modify any previously built .app, ZIP or installed client. Rebuild and separate packaged acceptance are required; Round59 does not repackage or release.
