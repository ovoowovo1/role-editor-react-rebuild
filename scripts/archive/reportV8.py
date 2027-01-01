from pathlib import Path
import csv,json
from statistics import mean
root=Path('reports/v8')
r={(a['id'],a['route'],int(a['seconds'])):a for a in csv.DictReader((root/'metrics.csv').open())}
out=['# V8 遮蓋依賴局部重建','',
'同一份 Skydow V5.5 約 15 分鐘布局起跑，重建後追加 300 秒。六個 Node 行程同時執行，各跑一次，90 秒為中途快照。兩版共用的起始讀檔、建構網格與核對不計時。包括搜尋、依賴重算和候選驗證時間。只採計期限內已驗證並接受的布局。','',
'V5.5 用 repairBlackFill 重新開始精修，關閉 neighborhood。V8 逐張移除並重算缺陷，按掉黑與新露色加權，以重疊像素的透明度排序相關層。每次改善後重建。嘗試單張調整、雙張聯動、放入底層後退掉一張並調整鄰層。41 張只作暫存。這一版的關聯由重疊估計，未窮舉完整多層遮蓋鏈。','',
'兩版用同一發布檢查。上限 40 張、編輯器精度、門檻 32、連續邊界、零外溢，檢查黑色覆蓋、可見色點、漏色、最大色塊、背景損失、透色、色線總長、數量及清除歷史，減層逐點無損。儲存後再次重建全部布局核對指標。各版本相對自己的先前結果不退步，未強制 V8 超過同時點 V5.5。','',
'比較圖使用編輯器合成器取樣及原始底層，透明區以藍灰色展示。差異圖以藏色區以外的純黑遮罩計算。色線總長以角色座標單位表示。']
for t in (90,300):
    out+=['',f'## 追加 {t} 秒','','|案例|V5.5 %|V8 %|差額（百分點）|透色 V5.5 / V8|色線長 V5.5 / V8|可見色點 V5.5 / V8|','|---|---:|---:|---:|---:|---:|---:|']
    diffs=[]
    for id,name in zip(('hat','ribbon','contrast'),('帽子','細長曲線','高對比')):
        a,b=r[id,'v55',t],r[id,'v8',t]
        x,y=float(a['coverage']),float(b['coverage'])
        diffs.append(y-x)
        out.append(f"|{name}|{x:.4f}|{y:.4f}|{y-x:+.4f}|{a['exposed']} / {b['exposed']}|{float(a['length']):.3f} / {float(b['length']):.3f}|{a['visible']} / {b['visible']}|")
    out+=['',f'三例等權平均差額 {mean(diffs):+.4f} 個百分點。',f'![比較](compare-{t}.png)',f'![放大](zoom-{t}.png)']
out+=['','## V8 接受的操作次數','','|案例|單張|聯動平移|聯動旋轉伸展|雙張縮放|底層插入替換|','|---|---:|---:|---:|---:|---:|']
for id in ['hat','ribbon','contrast']:
    stats=json.loads((root/f'{id}-v8-300.json').read_text())['stats']
    out.append('|'+id+'|'+ '|'.join(str(stats['moves'].get(k,0)) for k in ['single','joint','stretch','pair','insert'])+'|')
out+=['','接受次數含品質改善，不等於各操作獨立帶來的覆蓋增益。兩版內部候選計數口徑不同，不以候選數判定效率。單次結果只代表本輪起點與負載。','','## 專案根目錄重跑','','~~~powershell',"$env:V55_DIAGNOSTIC='1'",'node_modules/.bin/esbuild.cmd scripts/benchV8.mjs --bundle --platform=node --format=esm --outfile=reports/benchV8.mjs','node reports/benchV8.mjs','node_modules/.bin/esbuild.cmd scripts/auditV8.mjs --bundle --platform=node --format=esm --outfile=reports/auditV8.mjs','node reports/auditV8.mjs','python scripts/plotV8.py','python scripts/reportV8.py','~~~']
(root/'report.md').write_text('\n'.join(out),encoding='utf8')
