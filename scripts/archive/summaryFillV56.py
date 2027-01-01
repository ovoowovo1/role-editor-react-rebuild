"""Summarize checkpoint data, using unrounded solver ratios for deltas."""
from pathlib import Path
import json,csv
from statistics import mean
from collections import defaultdict
from zipfile import ZipFile,ZIP_DEFLATED
p=Path('reports/v56')
ids=['hat','egg','irregular','ribbon','concave','contrast']
times=[90,300,900]
text=['# 自動填黑 V5.6　對照實驗','',
'V5.5 維持預設。V5.6 僅在實驗請求中啟用。正值的覆蓋率差代表改善，負值的色線長度差和透色點數差代表改善。','',
'## 測試方式','',
'六例均使用 Skydow、上限與參考張數各 40、黑色門檻 32、目標 99%。帽子沿用底層，高對比使用同一個底色素材。每例共用同一次 75 秒主搜尋的最後合法布局，重新載入後核對起始覆蓋率、外溢、素材雜色、透色及可見非黑點。從這個起點分別執行兩版修復，連續保留第 90、300、900 秒時的結果。','',
'這是修復階段的受控對照。V5.5 與 V5.6 都延長原本兩輪的修復迴圈到時間上限。兩版共用首次預覽，無法由本實驗推斷啟動時間差異。十二個修復程序並行，每例一輪。時間調度與額外驗證成本可能影響微小差異。完整瀏覽器的主搜尋會和修復同時進行，結果可能不同。','',
'重新合成採用原驗證器的精細格距。對照 CSV 中的覆蓋率、外溢、雜色、透色和合成非黑均須符合快照。色線總長以八鄰域連通、骨架細化後的座標長度量測。這個近似值不能完全代表肉眼感受。色線圖綠色標示連續色線，黃色為其餘透色，紫色為其他非黑，紅色為缺口，橙色為藏色區。放大圖取診斷圖差異最密集的同一區域，若沒有差異則取有缺陷的區域。','']
def get(file):
    return json.loads((p/file).read_text(encoding='utf-8'))
def table(headers):
    text.extend(['|'+'|'.join(headers)+'|','|'+'|'.join(['---']*len(headers))+'|'])
def row(*fields):
    text.append('|'+'|'.join(map(str,fields))+'|')
with (p/'trials.csv').open('w',encoding='utf-8-sig',newline='') as file:
    writer=csv.writer(file)
    writer.writerow(['秒數','案例','重建範圍','包含中間移位','提交完整驗證','成功','直接覆蓋增益（百分點）'])
    for t in times:
        records=list(csv.reader((p/f'metrics-{t}.csv').read_text(encoding='utf-8-sig').splitlines()))[1:]
        assert len(records)==12
        text.extend([f'## {t} 秒','',f'[合成與診斷圖](comparison-{t}.png) · [四倍放大圖](zoom-{t}.png) · [詳細數據](metrics-{t}.csv)',''])
        table(['案例','V5.5 覆蓋率','V5.6 覆蓋率','差值（百分點）','張數 5.5 → 5.6','透色點 5.5 → 5.6','色線長 5.5 → 5.6'])
        sums=defaultdict(lambda:[0,0,0.0])
        deltas=[]
        for i,id in enumerate(ids):
            a,b=[get(f'{v}-{id}-{t}.json') for v in ('v55','v56')]
            x,y=a['best'],b['best']
            for z in [x,y]:
                assert len(z['decorations'])<=40 and z['spillSamples']==0
            prev=get(f'v56-{id}-{times[times.index(t)-1]}.json' if t!=90 else f'seed-{id}.json')['best']
            assert y['coveredRatio']>=prev['coveredRatio']
            for key in ['backgroundLoss','leakSamples','exposedSamples','visibleColorSamples','largestLeakArea']:
                assert y[key]<=prev[key]
            if t!=90:assert y['lineLength']<=prev['lineLength']
            r,s=records[i*2:i*2+2]
            d=(y['coveredRatio']-x['coveredRatio'])*100
            deltas.append(d)
            row(r[0],r[4],s[4],f'{d:+.3f}',f'{r[3]} → {s[3]}',f'{r[10]} → {s[10]}',f'{float(r[-1]):.2f} → {float(s[-1]):.2f}')
            for k,stat in b['stats'].items():
                size,kind=k.split('-')
                key=(int(size),kind=='middle')
                values=[stat['trials'],stat['wins'],stat['gain']*100]
                writer.writerow([t,r[0],*key,*values])
                for j,v in enumerate(values):sums[key][j]+=v
        text.extend(['',f'六例平均覆蓋率差 {mean(deltas):+.3f} 個百分點。累計有 {sum(v[0] for v in sums.values())} 個局部重建候選送交完整驗證，直接採用 {sum(v[1] for v in sums.values())} 個。',''])
        print(t,mean(deltas),sum(v[0] for v in sums.values()),sum(v[1] for v in sums.values()))
        if t==900:
            table(['重建張數','含中間移位','驗證次數','成功次數','直接覆蓋增益總和（百分點）'])
            for (size,middle),v in sorted(sums.items()):
                row(size,'是' if middle else '否',v[0],v[1],f'{v[2]:.4f}')
text.extend(['','重建張數為該輪取出並重排的範圍，某些素材可能放回原位。含中間移位指建構過程中至少一次把素材放到非原位的中間位置。成功次數只計算該方法直接被接受的布局，不能將其他精修帶來的改善歸給它。每個時間點都是累積值，不能相加。','',
'## 工程驗證','',
'TypeScript 檢查、隔離的候選與預覽保護測試通過。Chrome 離線測試使用真實 Worker 和蛋形素材，確認取消、重算、停止套用與丟棄過期更新。沒有測試整個編輯器的視覺操作。先前異常的依賴入口已恢復，外部腳本仍存在，未鑑定其用途。量測程序只載入打包後程式及指定資料，以 Node 權限限制檔案存取，未進行整個系統的安全檢查。','',
'## 重現','',
'在有完整專案和原始測試素材的乾淨環境使用 scripts/runFillV56.ps1。快照中的 best.decorations 為填黑層，重算時需配合同一測試輪廓和底層。這些 JSON 用於重算，並非可匯入角色檔。'])
if all(d<0 for d in deltas) and not sum(v[1] for v in sums.values()):
    text[2:2]=['## 結論','',
        '建議保留 V5.5。900 秒時所有案例的覆蓋率都較低。高對比底色雖然減少色線，透色點卻增加。新候選沒有直接成功，現有資料無法區分拒絕原因，也無法將兩版差距全歸因於搜尋成本。實驗版同時多了色線保護和局部重建，下一次應分別測量，記錄每次拒絕原因，再評估是否繼續擴大搜尋。','',
        '實驗採用 1、2、3、5、7、10 張遞增範圍，粗略評分每步最多保留四組不同分數的排列。淺灰棋盤只用於顯示透明區域，不參與評分。','']
(p/'report.md').write_text('\n'.join(text)+'\n',encoding='utf8')
with ZipFile(p/'V56-comparison.zip','w',ZIP_DEFLATED) as z:
    for pattern in ['*.json','*.csv','comparison-*.png','zoom-*.png','report.md']:
        for f in p.glob(pattern):z.write(f,f.name)
    for f in Path('scripts').glob('*FillV56.*'):z.write(f,str(f))
