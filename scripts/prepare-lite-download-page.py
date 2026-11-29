"""Build the release download page from the site's four-channel platform cards."""
import argparse
import re
from pathlib import Path


def build(stage, version, channel='stable'):
    preview = channel == 'preview'
    core = r'(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}'
    if channel not in ('stable', 'preview') or not re.fullmatch(core + (r'-preview\.[1-9]\d*' if preview else ''), version):
        raise ValueError('Version does not match the selected release channel')
    site = Path(__file__).resolve().parents[1] / 'website/lite/download.html'
    page = site.read_text()
    previous = re.search(r'Lite (\d+\.\d+\.\d+) ·', page).group(1)
    page = page.replace(previous, version)
    directory = 'previews' if preview else 'releases'
    if preview:
        label = version.partition('-')[0] + ' 预览版'
        page = page.replace('下载与教程 · BioDownloader Lite', f'{label}下载 · BioDownloader Lite')
        page = page.replace('<h1>下载 BioDownloader Lite</h1>', f'<h1>BioDownloader Lite {label}</h1>')
        page = page.replace(f'Lite {version} · Windows 与 macOS 桌面客户端、Linux CLI 与 Web',
                            '从 0.2.2 尝鲜，请先暂停传输、退出程序，再将预览版安装到原位置。')
        page = page.replace('/downloads/lite/releases/', '/downloads/lite/previews/')
        page = page.replace('立即下载</a>', '下载预览版</a>')
        page = page.replace('<a href="/downloads/lite/user.html" class="btn btn-outline-light btn-lg"><i class="fas fa-sign-in-alt"></i> 进入用户中心</a>',
                            '<a href="/download" class="btn btn-outline-light btn-lg">返回正式版</a>')
        page, changed = re.subn(r'<aside class="migration-note">.*?</aside>',
                                '<aside class="migration-note"><strong>后续更新</strong> Windows 和 Mac 可在「设置 → 高级模式」接收后续预览更新。Linux 可重新下载 DEB，按下方教程覆盖安装。</aside>',
                                page, count=1, flags=re.DOTALL)
        if changed != 1:
            raise ValueError('Expected one migration note on the preview download page')
    shares = re.findall(r'https://pan\.baidu\.com/s/[^"\s]+', page)
    if len(shares) != 3:
        raise ValueError('Expected a Baidu share for each platform')
    for suffix, arch, old_share in zip(('dmg', 'exe', 'deb'), ('ARM64', 'x64', 'amd64'), shares):
        artifact, = (stage / 'out').glob(f'*{version}*.{suffix}')
        origin = f'https://github.com/sandy9707/bio-downloader/releases/download/lite-v{version}/{artifact.name}'
        mirror = 'https://gh-proxy.org/' + origin
        backup = f'/downloads/lite/{directory}/{version}/{artifact.name}'
        receipt = (stage / 'provenance' / (artifact.name + '.share')).read_text()
        share = re.search(r'https://pan\.baidu\.com/s/[^?\s]+', receipt).group()
        share += '?' + old_share.split('?', 1)[1]
        page = page.replace(old_share, share)
        size_span = f'<span class="package-size" data-arch="{arch}">'
        page, count = re.subn(re.escape(size_span) + r'[\d.]+ MiB', f'{size_span}{artifact.stat().st_size / 1048576:.2f} MiB', page)
        if count != 1:
            raise ValueError(f'Expected one package size for {arch}')
        links = [f'href="{url}"' for url in (mirror, origin, backup, share)]
        if any(page.count(link) != 1 for link in links) or [page.index(link) for link in links] != sorted(page.index(link) for link in links):
            raise ValueError(f'Missing, duplicate or misordered download channel for {artifact.name}')
    if page.count('class="package-link mirror-link"') != 3 or page.count('<span class="mirror-tag">推荐</span>') != 3:
        raise ValueError('Each platform must mark its mirror as recommended')
    (stage / ('preview.html' if preview else 'download.html')).write_text(page)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('stage', type=Path)
    parser.add_argument('version')
    parser.add_argument('--channel', choices=('stable', 'preview'), default='stable')
    args = parser.parse_args()
    build(args.stage, args.version, args.channel)
