"""Local release gates. Run with python3 -B -m unittest discover -s desktop-tauri/updater/qa."""
import base64
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from nacl.signing import SigningKey

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import publish
from channels import version_key


class ReleaseChannels(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='lite-channel-qa-')
        self.addCleanup(self.temp.cleanup)
        self.work = Path(self.temp.name).resolve()
        self.key = SigningKey.generate()
        self.key_id = b'test-key'
        self.pub = self.work / 'test.pub'
        self.pub.write_text(self.encode(b'untrusted comment: test key\n' + self.encode(b'Ed' + self.key_id + bytes(self.key.verify_key)).encode() + b'\n'))

    @staticmethod
    def encode(value):
        return base64.b64encode(value).decode('ascii')

    def asset(self, name, version):
        path = self.work / name
        path.write_bytes(b'local fixture ' + name.encode())
        sig = self.key.sign(hashlib.blake2b(path.read_bytes()).digest()).signature
        comment = 'version:' + version
        envelope = '\n'.join(['untrusted comment: fixture', self.encode(b'ED' + self.key_id + sig), 'trusted comment: ' + comment,
                              self.encode(self.key.sign(sig + comment.encode()).signature), ''])
        Path(str(path) + '.sig').write_text(self.encode(envelope.encode()))
        return path

    def cli(self, *args):
        return subprocess.run([sys.executable, '-B', str(ROOT / 'release.py'), *map(str, args), '--pubkey', str(self.pub)],
                              capture_output=True, text=True)

    def test_versions_and_explicit_channel(self):
        versions = ['0.2.2', '0.2.3-preview.1', '0.2.3-preview.2', '0.2.3-preview.10', '0.2.3', '0.3.0']
        self.assertEqual(versions, sorted(reversed(versions), key=version_key))
        for v in ('0.2.3-preview.01', '0.2.3-preview.1\n', '0.2.03', '0.2.3-rc.1', '0.2.3+preview'):
            with self.assertRaises(ValueError):
                version_key(v)
        version = versions[1]
        args = ['manifest', version, '--base-url', publish.feed_base('preview') + '/' + version, '--output', self.work / 'latest.json',
                'darwin-aarch64=' + str(self.asset('Lite.app.tar.gz', version)), 'windows-x86_64=' + str(self.asset('Lite.exe', version))]
        for channel, ok in (([], False), (['--channel', 'stable'], False), (['--channel', 'preview'], True)):
            result = self.cli(*args, *channel)
            self.assertEqual(result.returncode == 0, ok, result.stderr)
        spec = self.work / 'latest.json'
        for options in ([], ['--channel', 'stable']):
            result = subprocess.run([sys.executable, '-B', str(ROOT / 'publish.py'), str(spec), str(self.work), '--dry-run', *options], capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('not a stable release', result.stderr)
        bad_root = list(args)
        bad_root[3] = publish.feed_base('stable') + '/' + version
        bad_root[5] = self.work / 'misrouted.json'
        result = self.cli(*bad_root, '--channel', 'preview')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('unexpected preview asset location', result.stderr)
        self.assertFalse(bad_root[5].exists())
        for channel, code in (([], 1), (['--channel', 'preview'], 0)):
            result = self.cli('check', spec, self.work, *channel)
            self.assertEqual(result.returncode, code, result.stderr)
        # The real publish entry point must reject before any ssh / HTTPS, even with valid test signatures.
        with patch.object(publish, 'put', side_effect=AssertionError('network forbidden')), patch.object(publish.urllib.request, 'urlopen', side_effect=AssertionError('network forbidden')):
            with self.assertRaises(ValueError):
                publish.preflight(spec, self.work, 'stable', self.pub)
            _, digests, manifest_digest = publish.preflight(spec, self.work, 'preview', self.pub)
            self.assertEqual(manifest_digest, hashlib.sha256(spec.read_bytes()).hexdigest())
            self.assertEqual(digests['Lite.exe'], hashlib.sha256((self.work / 'Lite.exe').read_bytes()).hexdigest())
            original = spec.read_bytes()
            value = json.loads(original)
            for entry in value['platforms'].values():
                entry['url'] = entry['url'].replace('/preview/', '/stable/')
            spec.write_text(json.dumps(value))
            with self.assertRaises(ValueError):
                publish.preflight(spec, self.work, 'preview', self.pub)
        spec.write_bytes(original)
        (self.work / 'Lite.exe').write_bytes(b'corruption')
        self.assertNotEqual(self.cli('check', spec, self.work, '--channel', 'preview').returncode, 0)

    def test_locked_remote_logic_locally(self):
        def commit(channel, version, notes=''):
            root = self.work / channel
            data = json.dumps({'version': version, 'notes': notes}).encode()
            return subprocess.run([sys.executable, '-I', '-c', publish.INSTALL, str(root), 'latest.json', hashlib.sha256(data).hexdigest(), version, channel], input=data, capture_output=True).returncode
        self.assertEqual(commit('stable', '0.2.2'), 0)
        stable = (self.work / 'stable/latest.json').read_bytes()
        self.assertNotEqual(commit('stable', '0.2.3-preview.1'), 0)
        self.assertEqual(commit('preview', '0.2.3-preview.2'), 0)
        self.assertEqual(commit('preview', '0.2.3-preview.10'), 0)
        self.assertEqual(commit('preview', '0.2.3-preview.10'), 0)
        self.assertNotEqual(commit('preview', '0.2.3-preview.2'), 0)
        self.assertNotEqual(commit('preview', '0.2.3-preview.10', 'changed'), 0)
        self.assertEqual((self.work / 'stable/latest.json').read_bytes(), stable)


if __name__ == '__main__':
    unittest.main()
