# 空間索引與積分圖(Spatial Index / Summed-Area Table)

來源：[numericCore.ts](../../src/lib/conversion/auto-create-twrole/numericCore.ts)、[numeric.rs](../../crates/auto-create-wasm/src/numeric.rs)（Rust / WASM 對等實作）

自動拼貼(auto-create)需要大量查詢「某個矩形範圍內發生了什麼事」。這個檔案提供三個結構,讓這些查詢不必掃描整張畫布或所有 tile:

| 結構 | 回答的問題 | 查詢成本 |
|---|---|---|
| `TileSpatialIndex` | bbox 範圍內有哪些已放置的 tile? | 約 O(覆蓋格數 + 命中數) |
| `BinaryMaskIndex` | bbox 內有多少遮罩像素?每列可見範圍? | O(1) |
| `TargetMomentIndex` | 圓/方形鄰域內目標圖的 RGB 平均、標準差、複雜度 | O(1) |

---

## 1. TileSpatialIndex:均勻網格

### 目的
拼貼過程中 tile 會不斷新增、移動、移除。重繪或計算誤差時,只需處理與某個 bbox 重疊的 tile,不用掃全部。

### 輸入/輸出
- 建構：TS 版為 `(width, height, cellSize)`（`collageEngine` 傳入 `maxTileSize` 夾在 `16–64` 之間的值）；Rust WASM 版 `TileSpatialIndex::new(cell_size)` 僅需 `cell_size.max(8)`，由 `collage.rs` 傳入 `error_cell_size * 2`。
- `update(tileIndex, bbox | null)`:登記或更新 tile 位置,傳 `null` 即移除。
- `query(bbox, result?)`:回傳與該 bbox 所覆蓋格子有關的 **唯一** tile 編號,**由小到大排序**(即繪製順序)。

### 流程

```mermaid
flowchart TD
  U["update(i, bbox)"] --> R["remove(i): 從舊格子刪除"]
  R --> C["coveredCells(bbox): 算出覆蓋的格子"]
  C --> P["把 i 推入每個格子, 並記錄 tileCells[i]"]
  Q["query(bbox)"] --> S["serial += 1"]
  S --> W["走訪 bbox 覆蓋的每個格子"]
  W --> M{"marks[tile] === serial?"}
  M -- 是 --> W
  M -- 否 --> A["標記並加入 result"]
  A --> W
  W --> O["result 依編號排序後回傳"]
```

### 關鍵細節
- **格子編號**:`cellIndex = cy * gridWidth + cx`,`cx = clamp(floor(x / cellSize), 0, gridWidth - 1)`。
- **半開區間**:bbox 為 `[left, top, right, bottom)`,所以右、下邊界用 `x1 - 1` 換算格子,避免多算一格。
- **去重用 serial 標記（TS）vs HashMap + 排序去重（Rust WASM）**：TS 版用固定格網搭配 `marks: Uint32Array` 與遞增 `serial`（到 `0xffffffff` 清零重來）及 `clear()`；Rust 版使用 `HashMap<(i32, i32), Vec<usize>>` 搭配 `div_euclid`、`swap_remove` 與 `sort_unstable() + dedup()`，無 `marks`/`serial`/`clear()`。
- **排序**:結果依 tile 編號排序,與逐一掃描時的繪製順序一致,因此行為不變。
- **記憶體重用**:`query` 可傳入 scratch 陣列(引擎中的 `spatialQueryScratch`),`marks` 以倍增方式擴容。

### 複雜度
設覆蓋格數為 g、命中 tile 數為 k:查詢 O(g + k + k log k)。線性掃描則為 O(N)。`update` 的 `remove` 以 `indexOf + splice` 實作,每格元素少時成本可接受。

### 陷阱
- `cellSize` 太小:大 tile 會登記到很多格,`update` 變慢。太大:篩選效果變差。所以限制在 16–64。
- `clear()` 之後 `tileCells` 也會被清掉,必須重新 `update` 全部 tile(`collageEngine` 在還原狀態時就是這樣做的)。
- `update(i, null)` 等同移除,不會留下殘影。

---

## 2. BinaryMaskIndex:二值遮罩積分圖

### 目的
快速算出矩形內「遮罩內」的像素數,並知道每一列的可見範圍。

### 做法
- 建立 `(width+1) × (height+1)` 的 **summed-area table(積分圖)**,`integral[y+1][x+1]` 為左上角到 `(x, y)` 的遮罩像素總和。
- 另外記錄每列第一個與最後一個遮罩像素:`rowStart[y]`、`rowEnd[y]`(半開區間)。

### 公式
bbox 為 `[l, t, r, b)` 時:

```text
count = I[b][r] - I[t][r] - I[b][l] + I[t][l]
```

`rowVisibleRange(y, left, right)` 回傳 `[max(left, rowStart[y]), min(right, rowEnd[y]))`,空區間回傳 `null`。

### 複雜度
建立 O(W·H),`count` O(1)。

### 陷阱
- **查詢裁切差異**：TS 版公式直接查積分表（不裁切）；Rust WASM 版 `BinaryMaskIndex::count` 會先以 `bbox_clip` 裁切範圍，若為空矩形直接回傳 `0`。
- `rowStart/rowEnd` 只記錄第一個與最後一個遮罩像素,中間若有空洞,範圍仍會涵蓋。它是粗略範圍,不是精確的逐像素遮罩。

---

## 3. TargetMomentIndex:加權顏色矩的積分圖

### 目的
反覆計算「某點周圍鄰域的目標圖顏色統計」。逐像素計算太慢,預先建表後可在 O(1) 取得。

### 做法
- **TS 版（`numericCore.ts`）**：為遮罩內像素建立 7 張 `Float64Array` 積分圖，權重為 `alphaWeight = max(alpha/255, 1e-3)`：`weight`（`Σ w`）、`red / green / blue`（`Σ c·w`）、`redSquared / greenSquared / blueSquared`（`Σ c²·w`）。若 `S(w) <= 1e-6` 回傳 `null`。
- **Rust WASM 版（`numeric.rs`）**：使用未加權的整數像素計數 `count`（`Vec<i32>`）搭配 `sum_rgb` 與 `sum_sq_rgb`（`Vec<f64>`），若區域內有效像素數 `n <= 0` 回傳 `None`。

### 公式
`stats(x, y, radius)` 取半徑為 `rad = max(1, round(radius))` 的方形鄰域,先夾在畫布內,再用同一個四角點公式求各表的區域和 S:

```text
mean_c     = S(c·w) / S(w)
variance_c = max(0, S(c²·w) / S(w) - mean_c²)
std_c      = sqrt(variance_c)
complexity = hypot(std_r, std_g, std_b)
```

若 `S(w) <= 1e-6`(鄰域內沒有遮罩內像素)回傳 `null`。

### 陣列與陷阱
- 使用 `Float64Array`:`c²·w` 加總後數值很大,`Float32` 會有精度損失,變異數相減時容易出現負值或失真。程式再以 `max(0, …)` 防止浮點誤差造成負變異數。
- 只統計遮罩內像素,遮罩外的像素完全不影響結果。
- `complexity` 越大代表鄰域顏色變化越劇烈,可作為細節程度的指標。

---

## 共同模式:積分圖

`BinaryMaskIndex` 與 `TargetMomentIndex` 都使用同一個技巧:先 O(W·H) 做前綴和,之後任意矩形查詢只需四次查表。若遮罩或目標圖改變,索引必須重建。
