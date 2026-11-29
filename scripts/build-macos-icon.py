"""Create the macOS Dock icon from the product's original artwork (Pillow + iconutil)."""
from pathlib import Path
import shutil
import subprocess
import tempfile

from PIL import Image, ImageDraw, ImageFilter

ROOT = Path(__file__).resolve().parents[1]
ICONS = ROOT / 'desktop-tauri/src-tauri/icons'


def draw_icon():
    # The brand tile is inset inside an opaque photograph. Keep the tile itself.
    art = Image.open(ROOT / 'logo.png').convert('RGBA')
    if art.size != (1254, 1254):
        raise ValueError('Review the tile crop when the source artwork changes')
    scale = 3
    edge = 824 * scale
    tile = art.crop((78, 72, 1176, 1178)).resize((edge, edge), Image.Resampling.LANCZOS)
    mask = Image.new('L', tile.size, 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, edge - 1, edge - 1), 187 * scale, 255)
    tile.putalpha(mask)
    # Apple grid: the visible face spans 824 units on a 1024-unit transparent canvas.
    face = Image.new('RGBA', (1024 * scale, 1024 * scale))
    shadow = Image.new('L', face.size)
    shadow.paste(mask.point(lambda alpha: alpha * 0.19), (100 * scale, 111 * scale))
    face.putalpha(shadow.filter(ImageFilter.GaussianBlur(9 * scale)))
    face.alpha_composite(tile, (100 * scale, 100 * scale))
    return face.resize((1024, 1024), Image.Resampling.LANCZOS)


def main():
    master = draw_icon()
    with tempfile.TemporaryDirectory(prefix='biodl-dock-icon-') as folder:
        iconset = Path(folder) / 'Lite.iconset'
        iconset.mkdir()
        for size in (16, 32, 128, 256, 512):
            for density in (1, 2):
                suffix = '@2x' if density == 2 else ''
                raster = master.resize((size * density,) * 2, Image.Resampling.LANCZOS)
                raster.save(iconset / f'icon_{size}x{size}{suffix}.png')
        bundle = Path(folder) / 'Lite.icns'
        subprocess.run(['iconutil', '-c', 'icns', '-o', bundle, iconset], check=True)
        shutil.copyfile(bundle, ICONS / 'icon.icns')
        shutil.copyfile(bundle, ROOT / 'icons/icon.icns')
        shutil.copyfile(iconset / 'icon_128x128.png', ICONS / 'icon.png')


if __name__ == '__main__':
    main()
