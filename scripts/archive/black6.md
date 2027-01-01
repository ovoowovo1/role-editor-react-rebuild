# Skydow V6 離線實驗

在專案根目錄執行。使用目前專案的素材圖集、V5 匯出帽子底層及 reports/black-fill-visuals/V42/*-v5best.json 品質比較基準。執行會更新 V6-data、V6、V6-experiment 同名實驗輸出。比較既有結果時請先另外保存，避免沿用上次搜尋的合法檔案。編輯器不依賴這些腳本。

每個 TypeScript 入口以 node --import tsx scripts/black6名稱.ts 執行。除 Materials 外，下列搜尋指令的第一個參數為 hat、egg 或 irregular，第二個參數為階段代號。可用 BLACK6_END 指定共同截止的 Unix 毫秒時間。每個程序原則上在完成當前工作單位後檢查截止時間，預設各程序 30 分鐘，整批執行需另外管理總時限。

1. Materials 建立素材排名和兩兩遮蓋表。
2. 每案執行 Closure BC、Control control、Control C。
3. 分別以 B、BC 執行 Generate、Bounds、Search、Refine，依序產生候選、上界、布局、精修。
4. 執行 Exchange X、Repair Y、Search Z 104、Refine Z、Seal S、Repair T。S、T 和 Z 在本次測試中有時間重疊，讀取當時已產生的候選。循序重跑時結果可能不同。
5. 帽子另跑 Graft U 和 Repair W。三例執行 Polish V。本次 V 與 U 有時間重疊。
6. 依序執行下列指令。圖表使用 Windows 本機 Chrome。

```powershell
node --import tsx scripts/black6Export.ts
node --import tsx scripts/black6Export.ts best
node --import tsx scripts/black6Compare.mjs
node scripts/black6Charts.mjs
node scripts/black6Report.mjs
```

報告使用本次保存的階段紀錄。ZIP 根目錄為逐例擇優的角色，experiment 目錄為獨立 V6 對照。scripts 需搭配原專案使用。
