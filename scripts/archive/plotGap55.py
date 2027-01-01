from pathlib import Path
import json
from PIL import Image,ImageFont,ImageDraw
root=Path('reports/gap55')
panel=Image.new('RGB',(1460,1490),'#101927')
draw=ImageDraw.Draw(panel)
def label(x,y,s,size=23,col='#eff5ff'):
    draw.text((x,y),s,font=ImageFont.truetype('C:/Windows/Fonts/msjhbd.ttc',size),fill=col)
label(45,22,'V5.5   /   Skydow   ·   40 張缺口分析',36)
label(45,90,'原有缺口',27)
label(535,90,'候選素材可觸及範圍',27)
palette=['#233247','#020508','#ffac40','#ffdc4e','#ca72ff','#ff5365','#27dfb6','#679cff','#ff5365']
for x,t,k in [(45,'缺口',5),(145,'透色',3),(245,'雜色',4),(345,'藏色區',2),(535,'單張黑色',6),(695,'僅半透明或有色',7),(930,'未觸及',8)]:
    label(x,138,'■ '+t,21,palette[k])
for j,(id,title) in enumerate(zip(['hat','ribbon','contrast'],['帽子','細長曲線','高對比底色'])):
    a=json.loads((root/(id+'.json')).read_text())
    p=json.loads((root/(id+'-probe.json')).read_text())
    size=tuple(map(int,(root/(id+'.size')).read_text().split()))
    raw=(root/(id+'.bin')).read_bytes()
    y=190+j*425
    for i in range(2):
        img=Image.frombytes('P',size,raw[i*(len(raw)//2):][:len(raw)//2])
        img.putpalette(bytes.fromhex(''.join(k[1:] for k in palette)))
        sc=min(465/size[0],397/size[1])
        img=img.resize(tuple(round(n*sc) for n in size),Image.Resampling.NEAREST)
        panel.paste(img,(35+i*490+(465-img.width)//2,y+(397-img.height)//2))
    t=a['stages'][-1]
    label(1050,y+45,title,32)
    n=a['total']-a['counts']['black']
    for k,line in enumerate([f"覆蓋率   {a['base'][0]:.3f}%",f"缺口   {n:,} 點",f"單張可碰到   {t['singleBlackGap']:,} 點",f"未觸及   {t['unknown']:,} 點",f"底層替換成功   {p['bottom40'].get('gain',0)} / 50",f"診斷加一張成功   {p['bottom41'].get('gain',0)} / 50"]):
        label(1050,y+110+k*43,line,22,'#c9d6e8')
    print(id,a['base'],a['best'],p,a['stages'][-1],a['trials']['local'])
label(40,1460,'同一取樣點可由不同候選碰到。右圖不代表能同時填黑，亦不代表連續幾何極限。',18)
panel.save(root/'coverage.png')

