"""Generate the V5.7 comparison after replay verification and all image audits."""
from pathlib import Path
from zipfile import ZipFile,ZIP_DEFLATED
from collections import Counter
from statistics import mean
import json,csv
p=Path('reports/v57')
ids=dict(hat='帽子',egg='蛋形',irregular='不規則',ribbon='細長曲線',concave='凹形',contrast='高對比底色')
def get(f):return json.loads((p/f).read_text(encoding='utf8'))
def rows(f):return list(csv.DictReader((p/f).read_text(encoding='utf-8-sig').splitlines()))
records=rows('replay.csv')
assert len(records)==402
reasons={'leakLimit':'素材雜色比例超限','patchLimit':'連續雜色面積超限','coverage':'黑色覆蓋率下降','revival':'已消除的色線位置重新出現色線','length':'連續色線總長變長','noGain':'沒有可採用的改善','loss':'加權底色損失增加'}
c=Counter(x['reason'] for x in records)
assert set(c)==set(reasons)
doc=['# 自動填黑 V5.7 實驗報告','',
'## V5.6 的 402 個候選','',
'原檔只記錄候選分組和成功數，沒有保存候選姿勢。使用原始打包的求解器和六個原始起點，僅加入觀測及按候選數停止的程式碼。六例在 90、300、900 秒的全部 18 個檢查點都重現相同圖層順序和參數（排除隨機 ID），候選數及中間移位分組亦吻合。下表是重播的第一個拒絕原因，無法逐筆比對未保存的原候選。','']
def header(*names):
    doc.extend(['|'+'|'.join(names)+'|','|'+'|'.join(['---']*len(names))+'|'])
def row(*values):doc.append('|'+'|'.join(map(str,values))+'|')
header('首個拒絕原因','個數','比例')
for key,count in c.most_common():row(reasons[key],count,f'{count/402:.2%}')
doc.extend(['','上述原因互斥。若獨立檢查每個指標，397 個候選覆蓋率下降，356 個素材雜色點增加，兩者會重疊。只有 2 個候選覆蓋率上升。','',
'## 變更','',
'1. 原有鄰域搜尋把角度傳給需要弧度的 place()。已在調用點換算，並檢查保留 90 度及旋轉半度的案例。無法將所有失敗都歸因於這一項。','2. V5.7 從未填黑取樣點選目標，優先考慮可見透色。按最近黑邊選擇 1 至 10 張鄰近素材，以素材核心為軸進行定向微移、旋轉及伸展。','3. 保留其他素材與遮蓋順序。使用精細網格重新合成受影響的局部區域，過濾外溢、雜色增加、覆蓋下降與透色增加的選項。先提交多張聯合調整，失敗後退回較小組合，再試相鄰插層。所有發布仍經完整合成和色線歷史檢查。','',
'## 測試方法','',
'Skydow，40 張硬上限，黑色門檻 32，目標 99%。兩版共用上一輪保存的 75 秒起始布局，分別重新執行 825 秒修復，第 90、300、900 秒對應修復 15、225、825 秒。十二個修復程序並行，每例一次，只有修復階段可比，非整個編輯器獨立跑兩次。V5.5 比照上一輪延長修復迴圈，V5.7 另含色線保護。時間排程會影響小差距，未單獨量測每項變更的因果效果。','',
'圖中灰色棋盤僅顯示透明處。青綠為色線、黃色為透色、紫色為其他非黑、紅色為缺口，橙色為藏色區。放大圖選擇同座標診斷差異較密集的區域。',''])
summary=[]
def line_cells(t,version):
    f=next(p.glob(f'{t}_contrast_{version}_colors_*.raw'))
    data=f.read_bytes()
    return {i for i in range(0,len(data),4) if data[i:i+4]==bytes.fromhex('00fcdcff')}
for t in [90,300,900]:
    audit=rows(f'metrics-{t}.csv')
    assert len(audit)==12
    doc.extend([f'## {t} 秒','',f'[比較圖](comparison-{t}.png) · [放大圖](zoom-{t}.png) · [逐例資料](metrics-{t}.csv)',''])
    header('案例','V5.5','V5.7','差值（百分點）','張數','透色點','色線總長','直接採用 / 提交')
    diffs=[]; base=[]; events=[];screen=Counter()
    for i,(id,name) in enumerate(ids.items()):
        a,b=[get(f'{v}-{id}-{t}.json') for v in ['v55','v57']]
        x,y=a['best'],b['best']
        prev=get(f'seed-{id}.json' if t==90 else f'v57-{id}-{90 if t==300 else 300}.json')['best']
        assert y['coveredRatio']>=prev['coveredRatio']
        for k in ['leakSamples','visibleColorSamples','exposedSamples','backgroundLoss','largestLeakArea']:
            assert y[k]<=prev[k]
        if t>90:assert y['lineLength']<=prev['lineLength']
        assert max(len(z['decorations']) for z in [x,y])<=40 and not(x['spillSamples'] or y['spillSamples'])
        delta=(y['coveredRatio']-x['coveredRatio'])*100
        base.append(100*x['coveredRatio']);diffs.append(delta)
        events.extend(b['events']);screen.update(b['screening'])
        u,v=audit[2*i:2*i+2]
        row(name,u['求解器覆蓋率'],v['求解器覆蓋率'],f'{delta:+.3f}',f"{u['張數']} → {v['張數']}",f"{x['exposedSamples']} → {y['exposedSamples']}",f"{float(u['總長度']):.2f} → {float(v['總長度']):.2f}",f"{sum(e['accepted'] for e in b['events'])} / {len(b['events'])}")
    wins=[e for e in events if e['accepted']]
    doc.extend(['',f'平均覆蓋率 {mean(base):.3f}% → {mean(base)+mean(diffs):.3f}%，相差 {mean(diffs):+.3f} 個百分點。{sum(d>0 for d in diffs)} 例提高。局部修改累計篩查 {sum(screen.values())} 次，提交 {len(events)} 個完整布局，直接採用 {len(wins)} 個。',''])
    summary.append([t,mean(base),mean(base)+mean(diffs),mean(diffs),len(events),len(wins)])
    print(summary[-1])
    if t>90:
        cleared=line_cells(90,'v57')-line_cells(t,'v57')
        repeated=len(cleared & line_cells(t,'v55'))
        doc.extend([f'高對比案例中，第 90 秒在 V5.7 色線上、此時已離開色線的取樣點，有 {repeated} 個在此時的 V5.5 布局仍位於色線上。這是兩個快照的空間比較，說明直接切換布局可能造成復發，不能單獨證明兩版差距的原因。',''])
    if t==900:
        header('局部篩選結果','次數')
        for k,v in screen.most_common():row(dict(geometry='幾何邊界',spill='外溢',colour='素材雜色增加',coverage='覆蓋率下降',visible='可見非黑或透色增加',neutral='無改善',eligible='通過局部篩選')[k],v)
        doc.extend(['',f'通過局部篩選的選項只會保留各層最高分，並可能組合成一個完整布局。直接採用中有 {sum(e["changed"]>1 for e in wins)} 個同時調整多張，有 {sum(e["middle"] for e in wins)} 個來自中間移位。各時間點均為累計，不能加總。',''])
doc.extend(['## 驗證範圍','',
'36 份輸出從裝飾資料重新合成，檢查覆蓋率、素材雜色、透色點、可見非黑點及外溢。TypeScript、角度轉換、局部品質篩選、無損減層保護、過期訊息測試通過。Chrome 離線測試使用真實 Worker 與蛋形素材，驗證取消、重算和停止套用；未測試整個編輯器的介面。實驗版透過 experimentalV57 請求開關啟動，未改預設。','',
'報告中的 JSON 是可重新量測的填黑布局，重算時需搭配原專案素材及輪廓，並非角色匯入檔。保留原始 V5.6 資料，腳本的相對路徑以專案根目錄為準。'])
(p/'report.md').write_text('\n'.join(doc)+'\n',encoding='utf8')
with (p/'summary.csv').open('w',newline='',encoding='utf-8-sig') as f:
    w=csv.writer(f);w.writerow(['秒','V5.5 平均%','V5.7 平均%','差值百分點','送審','直接採用']);w.writerows(summary)
with ZipFile(p/'V57-results.zip','w',ZIP_DEFLATED) as z:
    for pattern in ['*.json','*.csv','comparison-*.png','zoom-*.png','report.md']:
        for file in p.glob(pattern):z.write(file,file.name)
    for file in Path('scripts').glob('*FillV5[67].*'):
        if file.name not in ['runFillV56.ps1','summaryFillV56.py']:z.write(file,str(file))
