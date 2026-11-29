"""Check the macOS install instructions on a generated release page."""
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


class DownloadPageTest(unittest.TestCase):
    def test_release_preserves_mac_open_command(self):
        script = Path(__file__).with_name('prepare-lite-download-page.py')
        with tempfile.TemporaryDirectory() as temp:
            stage = Path(temp)
            (stage / 'out').mkdir()
            (stage / 'provenance').mkdir()
            names = ('BioDownloader-Lite-0.2.1-arm64.dmg', 'BioDownloader-Lite-Setup-0.2.1-x64.exe', 'biodownloader-lite_0.2.1_amd64.deb')
            for index, name in enumerate(names):
                (stage / 'out' / name).touch()
                (stage / 'provenance' / (name + '.share')).write_text(f'https://pan.baidu.com/s/test{index}')
            subprocess.run([sys.executable, script, stage, '0.2.1'], check=True)
            page = (stage / 'download.html').read_text()
            mac_guide = page.split('id="tut-mac"', 1)[1].split('id="tut-win"', 1)[0]
            commands = re.findall(r'<pre\b[^>]*>(.*?)</pre>', mac_guide, re.DOTALL)
            self.assertEqual(commands, [r'sudo xattr -rd com.apple.quarantine /Applications/BioDownloader\ Lite.app'])
            self.assertIn('Password:', mac_guide)
            self.assertNotIn('SHA-256', mac_guide)
            self.assertNotIn('shasum', mac_guide)

    def test_preview_cards_and_command_point_to_accepted_preview(self):
        script = Path(__file__).with_name('prepare-lite-download-page.py')
        version = '0.2.3-preview.1'
        with tempfile.TemporaryDirectory() as temp:
            stage = Path(temp)
            (stage / 'out').mkdir()
            (stage / 'provenance').mkdir()
            deb = f'biodownloader-lite_{version}_amd64.deb'
            for i, name in enumerate((f'BioDownloader-Lite-{version}-arm64.dmg', f'BioDownloader-Lite-Setup-{version}-x64.exe', deb)):
                (stage / 'out' / name).touch()
                (stage / 'provenance' / (name + '.share')).write_text(f'https://pan.baidu.com/s/preview{i}')
            subprocess.run([sys.executable, script, stage, version, '--channel', 'preview'], check=True)
            page = (stage / 'preview.html').read_text()
            base = f'/downloads/lite/previews/{version}/'
            self.assertEqual(page.count(f'href="{base}'), 3)
            self.assertIn(f'curl -fL https://biodown.ye.aimeals.cn{base}{deb} -o lite.deb', page)
            self.assertIn('0.2.3 预览版', page)
            self.assertIn('返回正式版', page)
            self.assertFalse((stage / 'download.html').exists())
            wrong_channel = subprocess.run([sys.executable, script, stage, version], capture_output=True)
            self.assertNotEqual(wrong_channel.returncode, 0)
            self.assertFalse((stage / 'download.html').exists())


if __name__ == '__main__':
    unittest.main()
