"""Version policy shared by local tools and the locked remote manifest writer."""
import re

CHANNELS = ('stable', 'preview')
NUMBER = r'(0|[1-9][0-9]*)'
VERSION = re.compile(rf'{NUMBER}\.{NUMBER}\.{NUMBER}(?:-preview\.{NUMBER})?')


def version_key(version):
    match = VERSION.fullmatch(version)
    if not match:
        raise ValueError(f'expected MAJOR.MINOR.PATCH or MAJOR.MINOR.PATCH-preview.N: {version!r}')
    major, minor, patch, preview = match.groups()
    return (int(major), int(minor), int(patch), preview is None, int(preview or 0))


def checked_version(version, channel='stable'):
    stable = version_key(version)[3]
    if channel not in CHANNELS or (channel == 'stable') != stable:
        raise ValueError(f'{version} is not a {channel} release')
    return version
