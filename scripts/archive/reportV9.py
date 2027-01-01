from pathlib import Path
import csv,json
from statistics import mean
root=Path('reports/v9')
cases={'hat':'帽子','ribbon':'細長曲線','contrast':'高對比'}
versions=['v55','v8','v9']
rows={(a['id'],a['route'],int(a['seconds'])):a for a in csv.DictReader((root/'metrics.csv').open())}
read=lambda f:json.loads((root/(f+'.json')).read_text())
o=['# V9 全局回收與局部組合搜尋','','## 直接回收診斷','','以相同素材、種子和三階段貼邊候選重現 41 張布局，選出比原始 40 張覆蓋率更高且沒有新增瑕疵的候選。依次移除每一張原有素材。移除編號按合成順序由底往上，從 0 開始。','',
'|案例|41 張改善 / 50|回收總數|漏色率超標|色塊超標|其他品質失敗|覆蓋未提高|改善|','|---|---:|---:|---:|---:|---:|---:|---:|']
for id,name in cases.items():
    p=read(id+'-probe')
    d=p['drops']
    assert sum(d.values())==40*p['counts'].get('gain',0)
    o.append('|'+name+'|'+'|'.join(map(str,[p['counts'].get('gain',0),sum(d.values())]+[d.get(k,0) for k in ['ratio','patch','artifacts','flat','gain']]))+'|')
o+=['','細長曲線的 50 個底層候選全部超過漏色率上限。失敗統計依第一項未通過的條件分類。這組測試只涵蓋單次底層插入和單張刪除。','','## 計時實驗','','每例從 reports/v7/runs/v55-*-15m.json 同一起點開始，原始布局約花 15 分鐘生成。共用初始重建不計時。九個 Node 行程並行，各一次，90 秒為 300 秒搜尋的中途快照，僅採用期限內驗證的布局。CPU 競爭與計時波動會影響結果。本輪重新跑 V5.5、V8，請以本輪為準。','',
'V5.5 使用 repairBlackFill，V8 以移除損失估計雙張聯動。V9 不讀診斷布局，重新生成底層候選。每輪加入 1、5 或 10 張，固定一張新素材，對每個可刪位置在四倍間距的網格重新合成並評分，逐步回收至 40 張。粗評分按純黑點加 1，可見色扣 5、透色再扣 3。用最多三個分支，在 3–8 個相關位置依序嘗試移動、伸縮、旋轉和換序，允許中間退步。另測精細單層微調。貪婪回收及有限寬度分支不保證全局最優。','',
'完整驗證使用門檻 32、原始細網格、連續邊界和 RGBA 合成。保護黑色覆蓋、可見色、漏色、最大雜色塊、透色、背景損失、色線數及總長度與已清除位置。V9 必須嚴格超過起點的覆蓋率才接受首個更新。同張數允許黑點位置變動，正式減層逐點無損。保存後重新載入各布局核對指標。']
for t in sorted({k[2] for k in rows}-{0}):
    o+=['',f'## 追加 {t} 秒','','|案例|起點 %|V5.5 %|V8 %|V9 %|V9 − V5.5 百分點|V9 − V8 百分點|','|---|---:|---:|---:|---:|---:|---:|']
    values=[]
    for id,name in cases.items():
        x=[float(rows[id,'seed',0]['coverage'])]+[float(rows[id,v,t]['coverage']) for v in versions]
        values.append(x+[x[3]-x[1],x[3]-x[2]])
        o.append('|'+name+'|'+'|'.join(f'{a:.4f}' for a in values[-1])+'|')
    o.append('|等權平均|'+'|'.join(f'{mean(x):.4f}' for x in zip(*values))+'|')
    o+=['','依序為 V5.5、V8、V9。','','|案例|透色點|可見色點|漏色點|色線總長|外溢點|張數|','|---|---|---|---|---|---|---|']
    for id,name in cases.items():
        o.append('|'+name+'|'+'|'.join(' / '.join(str(round(float(rows[id,v,t][k]),3)) for v in versions) for k in ['exposed','visible','leak','length','spill','layers'])+'|')
    o+=['',f'![比較](compare-{t}.png)',f'![局部](zoom-{t}.png)','','### V9 各方法通過次數 / 精細驗證嘗試次數','','|案例|最高內部張數|41 回收|41 修復|45 回收|45 修復|50 回收|50 修復|原布局分支|單張|','|---|---|---|---|---|---|---|---|---|---|']
    for id,name in cases.items():
        s=read(f'{id}-v9-{t}')['stats']
        cells=[]
        for key in ['one','oneRepair','bulk5','bulk5Repair','bulk10','bulk10Repair','localBeam','fine']:
            a=s['stages'].get(key,{})
            cells.append(str(a.get('accepted',0))+'/'+str(a.get('tested',0)))
        o.append('|'+name+'|'+str(s['peak'])+'|'+'|'.join(cells)+'|')
        print(t,id,s['peak'],s['moves'],s['reject'])
o+=['','通過次數包括覆蓋率相同但瑕疵減少的後續更新，不能當作各操作的獨立增益。0/0 表示沒有不同的新候選送精驗。圖像以藍灰色展示透明背景；純黑差異只看目標內、藏色區外的取樣點。']
(root/'report.md').write_text('\n'.join(o),encoding='utf8')

