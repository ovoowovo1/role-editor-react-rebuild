"""Draw matching crops from the actual recomposed samples, without smoothing."""
import csv,sys
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont, ImageChops
series=sys.argv[2] if len(sys.argv)>2 else 'v56'
assert series in ('v56','v57')
p=Path('reports')/series
t=int(sys.argv[1])
rows=list(csv.reader((p/f'metrics-{t}.csv').read_text(encoding='utf-8-sig').splitlines()))[1:]
def source(name,v,key):
    path=next(p.glob(f'{t}_{name}_{v}_{key}_*.raw'))
    return Image.frombytes('RGBA',tuple(map(int,path.stem.split('_')[-2:])),path.read_bytes()).convert('RGB')
out=Image.new('RGB',(1660,2140),'#eef4f9')
draw=ImageDraw.Draw(out)
font=ImageFont.truetype('C:/Windows/Fonts/msjh.ttc',26)
def label(x,y,text):
    draw.text((x,y),text,font=font,fill='#15324a')
label(28,16,f'Skydow   /   {t} 秒     同位置放大 4 倍     青綠為色線、黃為透色、紫為其他非黑、紅為缺口、橙為藏色區')
for j,column in enumerate(['V5.5 合成',f'V5.{series[-1]} 合成','V5.5 診斷',f'V5.{series[-1]} 診斷']):
    label(300+j*360,60,column)
for i,name in enumerate(['hat','egg','irregular','ribbon','concave','contrast']):
    y=110+i*335
    draw.rectangle((15,y,1645,y+322),fill='white')
    imgs=[source(name,v,key) for key in ('full','colors') for v in ('v55',series)]
    delta=ImageChops.difference(*imgs[2:]).convert('L')
    if not delta.getbbox():
        delta=imgs[2].convert('L').point(lambda b:255 if 40<b<250 else 0)
    w,h=delta.size
    def weight(b):
        return delta.crop(b).point(lambda x:255 if x else 0).histogram()[255]
    box=max(((x,z,x+84,z+72) for x in range(0,w-83,4) for z in range(0,h-71,4)),key=weight,default=(0,0,84,72))
    label(28,y+95,rows[i*2][0])
    label(28,y+146,f'{box[0]}, {box[1]}')
    for j,im in enumerate(imgs):
        out.paste(im.crop(box).resize((336,288),Image.Resampling.NEAREST),(195+360*j,y+16))
out.save(p/f'zoom-{t}.png')
