from PIL import Image,ImageDraw,ImageFont
from pathlib import Path
import csv,sys
series=sys.argv[2] if len(sys.argv)>2 else 'v56'
assert series in ('v56','v57')
p=Path('reports')/series
t=sys.argv[1]
rows=list(csv.reader((p/f'metrics-{t}.csv').read_text(encoding='utf-8-sig').splitlines()))[1:]
out=Image.new('RGB',(1640,1900),'#edf3fa')
d=ImageDraw.Draw(out)
font=ImageFont.truetype('C:/Windows/Fonts/msjh.ttc',26)
def label(x,y,s):d.text((x,y),s,font=font,fill='#143757')
label(30,12,f'Skydow   /   {t} 秒     灰格為透明處，青綠為色線，黃為透色，紫為其他非黑，紅為缺口，橙為藏色區')
for j,title in enumerate(['V5.5 合成','V5.5 色線',f'V5.{series[-1]} 合成',f'V5.{series[-1]} 色線']):label(300+j*360,60,title)
for i,id in enumerate(['hat','egg','irregular','ribbon','concave','contrast']):
 y=110+295*i
 d.rectangle((15,y,1625,y+282),fill='white')
 label(30,y+105,rows[i*2][0])
 for j,v in enumerate(['v55',series]):
  row=rows[i*2+j]
  for k,key in enumerate(['full','colors']):
   f=next(p.glob(f'{t}_{id}_{v}_{key}_*.raw'))
   im=Image.frombytes('RGBA',tuple(map(int,f.stem.split('_')[-2:])),f.read_bytes())
   im.thumbnail((350,225))
   x=348+(2*j+k)*360
   out.paste(im,(x-im.width//2,y+115-im.height//2),im)
   label(x-123,y+232,f'{row[4]}    {row[3]} 張' if not k else f'{row[-2]} 條    長 {float(row[-1]):.2f}')
out.save(p/f'comparison-{t}.png')
