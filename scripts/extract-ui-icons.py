"""Crop approved raster UI artwork; no hand-drawn vector replacements.
Run from repository root with Pillow installed. Produces black alpha-mask PNGs;
CSS inversion supplies white controls on dark surfaces.
"""
from pathlib import Path
from PIL import Image
import json
SOURCE = Path('docs/design/followsync-white-editor-v3.png')
OUT = Path('frontend/assets/icons')
# x0,y0,x1,y1 in the original 1585 x 992 reference.
CROPS = {
    'fold': ((27, 18, 68, 54), 'dark'),
    'guide': ((29, 106, 55, 134), 'light'),
    'camera': ((27, 189, 57, 217), 'dark'),
    'log': ((28, 272, 55, 302), 'dark'),
    'settings': ((1539, 22, 1567, 51), 'dark'),
    'link': ((205, 94, 226, 115), 'dark'),
    'loop': ((660, 34, 685, 57), 'light'),
    'pause': ((838, 35, 858, 57), 'dark'),
    'back': ((162, 649, 188, 675), 'light'),
    'next': ((313, 649, 338, 675), 'light'),
    'replay': ((263, 648, 290, 677), 'light'),
    'play': ((317, 653, 330, 671), 'light'),
    'stop': ((1380, 27, 1398, 45), 'dark'),
    'chevron': ((1480, 430, 1498, 446), 'dark'),
    'check': ((1244, 768, 1255, 781), 'light'),
    'phone': ((1245, 424, 1267, 451), 'dark'),
    'volume': ((1061, 647, 1093, 678), 'light'),
    'fullscreen': ((1114, 647, 1144, 678), 'light'),
    'camera-off': ((1533, 423, 1561, 452), 'dark'),
}
def extract():
    OUT.mkdir(parents=True, exist_ok=True)
    src = Image.open(SOURCE).convert('RGB')
    for name, (box, mode) in CROPS.items():
        crop = src.crop(box)
        # Recover antialiasing from a white or dark background. Keep neutral ink;
        # the original raster stroke shape, not new geometry, supplies the mask.
        alpha = Image.new('L', crop.size)
        values = []
        for r,g,b in crop.getdata():
            lum = .2126*r + .7152*g + .0722*b
            value = max(0, (lum - 145)/110) if mode == 'light' else max(0, (245 - lum)/220)
            values.append(round(min(1, value)*255))
        alpha.putdata(values)
        bbox = alpha.getbbox()
        alpha = alpha.crop(bbox) if bbox else alpha
        # Uniform transparent square padding avoids distortion in CSS slots.
        side = max(alpha.size)+4
        mask = Image.new('L',(side,side),0)
        mask.paste(alpha,((side-alpha.width)//2,(side-alpha.height)//2))
        image = Image.new('RGBA',(side,side),(0,0,0,0))
        image.putalpha(mask)
        # Native pixels remain the source; 4x export provides a predictable
        # browser downsampling asset, without claiming added source detail.
        image.resize((side*4,side*4),Image.Resampling.LANCZOS).save(OUT/f'{name}.png')
    (OUT/'source.json').write_text(json.dumps({'source':str(SOURCE),'native_size':list(src.size),'crops':CROPS},indent=2)+'\n')
if __name__ == '__main__': extract()
