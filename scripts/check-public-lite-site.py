"""Check the public Lite site for the branding and missing-section regressions."""
from concurrent.futures import ThreadPoolExecutor
from html.parser import HTMLParser
from urllib.parse import urljoin, urlparse
from urllib.request import urlopen

ROOT = 'https://biodown.ye.aimeals.cn/'


class Page(HTMLParser):
    def __init__(self, address):
        super().__init__()
        self.links = set()
        self.images = set()
        self.words = []
        self.address = address

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == 'a' and attrs.get('href'):
            self.links.add(urljoin(self.address, attrs['href']))
        if tag == 'img' and attrs.get('src'):
            self.images.add(urljoin(self.address, attrs['src']))

    def handle_data(self, text):
        self.words.append(text.strip())


def load(path):
    address = urljoin(ROOT, path)
    with urlopen(address, timeout=15) as response:
        assert response.status == 200, (address, response.status)
        page = Page(address)
        page.feed(response.read().decode('utf-8'))
        return page


def main():
    paths = ['', 'downloads/lite/download.html', 'downloads/lite/updates.html',
             'downloads/lite/user.html', 'downloads/lite/cases/']
    with ThreadPoolExecutor() as pool:
        pages = list(pool.map(load, paths))
    for path, page in zip(paths, pages):
        text = ' '.join(page.words)
        assert 'Lite' in text and 'BioDownloader 三代' not in text, path
        print(urljoin(ROOT, path), len(page.links), 'links', len(page.images), 'images')
    home = pages[0]
    assert any('cases/' in url for url in home.links), 'Homepage has no case examples link'
    assert len(home.images) >= 6, 'Two-generation template lost its screenshot gallery'
    assert '高速下载' in ' '.join(home.words)
    assert '复制提取码' not in ' '.join(home.words)
    assert any('project-results' in url for url in home.images)
    # Each homepage button must lead directly to a Lite installer for this release.
    from pathlib import Path
    import json
    version = json.loads((Path(__file__).resolve().parents[1] / 'package.json').read_text())['version']
    mirror = f'/releases/download/lite-v{version}/'
    assets = [urlparse(url).path for url in home.links if urlparse(url).hostname == 'gh-proxy.org' and mirror in url]
    assert sorted(path.rsplit('.', 1)[-1] for path in assets) == ['deb', 'dmg', 'exe'], (version, assets)
    shell = urlopen(urljoin(ROOT, 'downloads/lite/lite-page-shell.js'), timeout=10).read().decode()
    assert 'biodown-pro.ye.aimeals.cn' in shell, 'Missing shared footer Pro link'
    for page in pages:
        assert '校园网使用提醒' not in ' '.join(page.words)
    files = {urlparse(url).path for url in (home.links | pages[1].links)
             if urlparse(url).hostname == 'pan.baidu.com'}
    assert files, 'Download center has no Baidu mirror'
    downloads = {urlparse(url).path for url in pages[1].links}
    for suffix in ('.dmg', '.exe', '.deb'):
        assert any(path.endswith(suffix) for path in downloads), f'Missing {suffix} installer'


if __name__ == '__main__':
    main()
