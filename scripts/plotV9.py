from pathlib import Path
import csv
import numpy as np
from PIL import Image,ImageDraw,ImageFont
root=Path('reports/v9')
records={(r['id'],r['route'],int(r['seconds'])):r for r in csv.DictReader((root/'metrics.csv').open())}
def draw_panel(sec,zoom):
    canvas=Image.new('RGB',(2004,1480),'#101924')
    draw=ImageDraw.Draw(canvas)
    def text(x,y,s,n=23,col='#f1f6fc'):
        draw.text((x,y),s,font=ImageFont.truetype('C:/Windows/Fonts/msjhbd.ttc',n),fill=col)
    text(38,24,('局部放大' if zoom else '完整布局')+f'    /    Skydow    ·    40 張    ·    追加 {sec} 秒',36)
    text(40,94,'V5.5   接續精修',26)
    text(534,94,'V8   局部重建',26)
    text(1026,94,'V9   全局壓縮與局部重建',26)
    text(1520,94,'V9 與 V5.5 純黑差異',24)
    text(1790,98,'■ 增加',21,'#44edbd')
    text(1890,98,'■ 減少',21,'#ff716c')
    for row,(id,title) in enumerate(zip(['hat','ribbon','contrast'],['帽子','細長曲線','高對比底色'])):
        y=150+row*427
        a,m,b=[records[id,r,sec] for r in ['v55','v8','v9']]
        w,h=int(a['width']),int(a['height'])
        x1,xm,x2=[np.fromfile(root/f'{id}-{r}-{sec}.raw',np.uint8).reshape(h,w,4) for r in ['v55','v8','v9']]
        p=x1[:,:,3]==1
        q=x2[:,:,3]==1
        gain=q&~p
        lost=p&~q
        diff=np.full((h,w,3),[43,61,76],np.uint8)
        diff[x1[:,:,3]==2]=[106,122,138]
        diff[p&q]=[4,8,13]
        diff[gain]=[68,237,189]
        diff[lost]=[255,113,108]
        if zoom:
            size=min(72,h,w)
            ii=np.pad((gain|lost).astype(int),((1,0),(1,0))).cumsum(0).cumsum(1)
            counts=ii[size:,size:]-ii[:-size,size:]-ii[size:,:-size]+ii[:-size,:-size]
            top,left=np.unravel_index(counts.argmax(),counts.shape)
            crop=(left,top,left+size,top+size)
        delta=float(b['coverage'])-float(a['coverage'])
        labels=[title+'   '+format(float(r['coverage']),'.4f')+'%' for r in [a,m,b]]+[f"{delta:+.4f} 百分點    +{gain.sum()} / −{lost.sum()} 點"]
        for col,raw in enumerate([x1[:,:,:3],xm[:,:,:3],x2[:,:,:3],diff]):
            x=38+col*494
            text(x,y,labels[col],22,'#d3e3f6')
            im=Image.fromarray(raw)
            if zoom: im=im.crop(crop)
            scale=min(462/im.width,359/im.height)
            im=im.resize((round(im.width*scale),round(im.height*scale)),Image.Resampling.NEAREST)
            canvas.paste(im,(x+(462-im.width)//2,y+42+(360-im.height)//2))
    text(38,1435,'數據為整體布局。放大區域取V9 與 V5.5 純黑變化最密集處。透明背景以藍灰色顯示，藏色區不計入純黑差異。',20,'#b4c7d6')
    canvas.save(root/(('zoom' if zoom else 'compare')+f'-{sec}.png'))
for t in sorted(set(k[2] for k in records)-{0}):
    for zoom in (False,True):draw_panel(t,zoom)

