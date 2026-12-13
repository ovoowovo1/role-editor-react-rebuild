# 編輯器歷史差異與圖層演算法

涵蓋 `src/lib/editor/` 下七個模組：`editorRoleHistoryPatch`、`groupTree`、`layerOrdering`、`editorGroupTransformCommands`、`editorLayerDrag`、`editorImportMerge`、`headLayerMutations`。

## 1. 目的

| 模組 | 目的 |
| --- | --- |
| editorRoleHistoryPatch | 只記錄 `RoleDocument` 前後差異（而非整份快照），供 undo/redo 雙向套用 |
| roleTransactionDraft | 受控交易寫入器：以原生 CoW 結構共享直接 O(k) 產出雙向 `RoleHistoryPatch`（複雜結構操作保留 diff fallback） |
| historyDispatcher | 統一單人／協作／跨 domain `composite` 的 Undo/Redo 分派與選取還原 |
| groupTree | 群組（可巢狀）的索引、後代圖層展開、環偵測、群組正規化 |
| layerOrdering | 維護 `layerOrder`（含 head 的總順序）與 `decorations` 陣列的一致性 |
| editorGroupTransformCommands | 多選圖層視為群組時的縮放/比例/位置/旋轉/翻轉邊界與變換計算 |
| editorLayerDrag | 圖層面板拖曳排序，及拖入群組（join-group）的處理（不含 head） |
| editorImportMerge | 匯入他人角色裝飾並重新映射 id 與群組 |
| headLayerMutations | 涉及 head（頭部圖層）的拖曳、群組建立/解散、可見性 |

## 2. 輸入／輸出

- `createRoleHistoryPatch(before, after, idPool?)` → `RoleHistoryPatch | null`；`applyRoleHistoryPatch(role, patch, 'before' | 'after')` → 新的 `RoleDocument`。
- `createGroupTreeIndex(groups)` → `GroupTreeIndex`（`byId`、`topLevelGroupIds`、`members()`、`descendantLayerIds()`）；`normalizeGroupsForRole(role)` → 清理後的 `DecorationGroup[]`。
- `normalizeLayerOrder(layerOrder, decorations)` → 恰含一個 `HEAD_LAYER_ID` 的 `string[]`；`syncDecorationsWithLayerOrder` → 依順序重排的 `DecorationLayer[]`；`deriveRoleFromLayerOrder / deriveRoleFromAtoms` → 新 role。
- `reorderBaseEditorLayers(current, activeRowId, overRowId, selectedIds, options)`：**就地修改** `current`（`void`）；另有 `reorderBaseEditorLayersImmutable` 版本。
- `reorderIncludingHead(...)` → `RoleDocument`；不涉及 head 時回傳 `null`（交由一般拖曳處理）；無法移動時回傳原 `role`。
- `mergeImportedDecorationsIntoRole(role, incoming, settings, collapsedIds?)` → `{ role, copiedIds, collapsedGroupIds } | null`（沒有可複製圖層時為 `null`）。
- 群組變換：`nextGroupTransformForPatch/Nudge/Flip` 回傳新的 `DecoGroupParentTransform`；`applyGroupTransformToSelectedRole` 回傳新 role。

## 3. 流程

### 3.1 歷史差異（建立與套用）

```mermaid
flowchart TD
  A["before / after RoleDocument"] --> B["純量欄位: name, camp, gender, positionRange 等逐一比較"]
  B --> C["layerOrder 不同則以 idPool 轉 Uint32Array"]
  C --> D["headLayer 逐 key 比較"]
  D --> E{"decorations 的 id 順序相同?"}
  E -- "是" --> F["只逐項比對引用, 記錄 fields / visibility 差異"]
  E -- "否" --> G["以 Map 比對: 新增/刪除記為 presence, 其餘記 fields, 並存 before/after 順序"]
  F --> H["groups 同樣流程"]
  G --> H
  H --> I{"有實質變更?"}
  I -- "否" --> J["回傳 null"]
  I -- "是" --> K["RoleHistoryPatch"]
  K --> L["apply: 依 direction 取 before/after 值"]
  L --> M{"無 order 且無 presence?"}
  M -- "是" --> N["applyFieldOnlyChanges: 只複製被改動的項目"]
  M -- "否" --> O["重建 Map, 套 presence → fields → visibility, orderedByHistoryIds 還原順序"]
```

### 3.2 圖層順序正規化

```mermaid
flowchart TD
  A["layerOrder + decorations"] --> B{"長度 = decorations+1, 且與 decorations 順序完全吻合, 恰一個 head?"}
  B -- "是" --> C["原陣列直接回傳(快速路徑)"]
  B -- "否" --> D["統計 decorations id 出現次數"]
  D --> E["依 layerOrder 掃描: 保留首個 head, 消耗存在的 id 計數"]
  E --> F["補上 layerOrder 缺漏的 decorations"]
  F --> G["若無 head 則補在最後"]
```

### 3.3 拖曳排序（`moveLayerBlock`）

```mermaid
flowchart TD
  A["movingIds, overIds, placement"] --> B["在 order 中抽出 moving, 其餘為 remaining"]
  B --> C["找 remaining 中 over 的首/末位置"]
  C --> D{"placement"}
  D -- "before" --> E["targetIndex = 首個 over"]
  D -- "after" --> F["targetIndex = 末個 over + 1"]
  D -- "未指定" --> G["來源在目標前: 末個+1; 否則: 首個"]
  E --> H["插入 moving 區塊"]
  F --> H
  G --> H
  H --> I{"順序無變化?"}
  I -- "是" --> J["不更動"]
  I -- "否" --> K["寫入 layerOrder 並同步 decorations"]
```

`reorderIncludingHead` 同一思路，但以 atom（head 用 `HEAD_ATOM`，其餘為圖層 id）計算，結果透過 `deriveRoleFromAtoms` + `syncGroupsForMovedAtoms` + `syncGroups` 產生。

## 4. 關鍵公式／複雜度

令 N = 圖層數、G = 群組數、M = 群組成員總數。

- **歷史差異**：順序相同時為 O(N)（僅比引用）；結構變動時 O(N + G) 建 Map，另加 id 池 intern（`Map` 查詢 O(1)）。`Uint32Array` 存 id 索引以節省記憶體。套用時順序不變的欄位差異只複製有變動的項目（`applyFieldOnlyChanges`，無變動則回傳原陣列引用）。
- **群組樹**：`createGroupTreeIndex` 以 DFS 偵測環（`visiting`/`visited`），無環時後代圖層以記憶化遞迴，總計約 O(G + M)；有環時改用 `traverse`（每次查詢以 `seenGroups` 防重複走訪）。`normalizeGroupsForRole` 會丟棄：無效/重複佔用的圖層、自引用或已被認領的子群組、成環群組，以及後代圖層數 < 2 的群組。
- **layerOrder 正規化**：快速路徑 O(N)；否則 O(N)（計數 Map），重複 id 以計數處理。
- **拖曳目標索引**（`moveLayerBlock`，N 為 order 長度）：
  - `before`：`firstRemainingTarget`
  - `after`：`lastRemainingTarget + 1`
  - 未指定：`sourceStart < targetStart ? lastRemainingTarget + 1 : firstRemainingTarget`
  - 結果 `remaining[0..t) + moving + remaining[t..)`，整體 O(N)。
- **群組縮放邊界**：對每個項目取 `|scaleX|`，`min = max(ORIGINAL_DECO_MIN_SCALE / |scaleX|)`、`max = min(ORIGINAL_DECO_MAX_SCALE / |scaleX|)`；比例（ratio）邊界同理以 `|scaleY / scaleX|` 計算。|scaleX| < 1e-4（或比例 < 1e-4）的項目跳過。
- **群組變換**：改 `scale` 時保留符號與原 ratio（`scaleX = sign·abs`、`scaleY = abs·ratio`）；只改旋轉/縮放/比例而未給定位置時，會以 `dx += first.x - nextFirstPos.x` 使第一個選取項位置不變；改位置時用 `clampGroupParentPosition` 把質心限制在圓盤範圍內。翻轉為對 `scaleX` 或 `scaleY` 取負。

## 5. 對應檔案

- 歷史差異：[editorRoleHistoryPatch.ts](file:///d:/code/role-editor-react-rebuild/src/lib/editor/editorRoleHistoryPatch.ts)
  - [`diffHistoryCollection` L64](file:///d:/code/role-editor-react-rebuild/src/lib/editor/editorRoleHistoryPatch.ts#L64)、[`createRoleHistoryPatch` L171](file:///d:/code/role-editor-react-rebuild/src/lib/editor/editorRoleHistoryPatch.ts#L171)、[`makeRoleHistoryEntry` L265](file:///d:/code/role-editor-react-rebuild/src/lib/editor/editorRoleHistoryPatch.ts#L265)、[`applyFieldOnlyChanges` L334](file:///d:/code/role-editor-react-rebuild/src/lib/editor/editorRoleHistoryPatch.ts#L334)、[`applyRoleHistoryPatch` L360](file:///d:/code/role-editor-react-rebuild/src/lib/editor/editorRoleHistoryPatch.ts#L360)
- 群組樹：[groupTree.ts](file:///d:/code/role-editor-react-rebuild/src/lib/editor/groupTree.ts)
  - [`createGroupTreeIndex` L32](file:///d:/code/role-editor-react-rebuild/src/lib/editor/groupTree.ts#L32)、[`removeMembersFromAllGroups` L235](file:///d:/code/role-editor-react-rebuild/src/lib/editor/groupTree.ts#L235)、[`normalizeGroupsForRole` L257](file:///d:/code/role-editor-react-rebuild/src/lib/editor/groupTree.ts#L257)
- 圖層順序：[layerOrdering.ts](file:///d:/code/role-editor-react-rebuild/src/lib/editor/layerOrdering.ts)
  - [`normalizeLayerOrder` L22](file:///d:/code/role-editor-react-rebuild/src/lib/editor/layerOrdering.ts#L22)、[`syncDecorationsWithLayerOrder` L94](file:///d:/code/role-editor-react-rebuild/src/lib/editor/layerOrdering.ts#L94)、[`rowIdToAtoms` L159](file:///d:/code/role-editor-react-rebuild/src/lib/editor/layerOrdering.ts#L159)、[`deriveRoleFromLayerOrder` L170](file:///d:/code/role-editor-react-rebuild/src/lib/editor/layerOrdering.ts#L170)、[`deriveRoleFromAtoms` L207](file:///d:/code/role-editor-react-rebuild/src/lib/editor/layerOrdering.ts#L207)
- 群組變換：[editorGroupTransformCommands.ts](file:///d:/code/role-editor-react-rebuild/src/lib/editor/editorGroupTransformCommands.ts)
  - [`groupScaleBoundsForSnapshot` L47](file:///d:/code/role-editor-react-rebuild/src/lib/editor/editorGroupTransformCommands.ts#L47)、[`nextGroupTransformForPatch` L138](file:///d:/code/role-editor-react-rebuild/src/lib/editor/editorGroupTransformCommands.ts#L138)、[`applyGroupTransformToSelectedRole` L223](file:///d:/code/role-editor-react-rebuild/src/lib/editor/editorGroupTransformCommands.ts#L223)
- 圖層拖曳：[editorLayerDrag.ts](file:///d:/code/role-editor-react-rebuild/src/lib/editor/editorLayerDrag.ts)
  - [`moveLayerBlock` L53](file:///d:/code/role-editor-react-rebuild/src/lib/editor/editorLayerDrag.ts#L53)、[`reorderBaseEditorLayers` L169](file:///d:/code/role-editor-react-rebuild/src/lib/editor/editorLayerDrag.ts#L169)、[`reorderBaseEditorLayersImmutable` L303](file:///d:/code/role-editor-react-rebuild/src/lib/editor/editorLayerDrag.ts#L303)
- 匯入合併：[editorImportMerge.ts](file:///d:/code/role-editor-react-rebuild/src/lib/editor/editorImportMerge.ts)
  - [`remapImportedGroupsWithCollapsed` L38](file:///d:/code/role-editor-react-rebuild/src/lib/editor/editorImportMerge.ts#L38)、[`wrapImportedGroups` L86](file:///d:/code/role-editor-react-rebuild/src/lib/editor/editorImportMerge.ts#L86)、[`mergeImportedDecorationsIntoRole` L128](file:///d:/code/role-editor-react-rebuild/src/lib/editor/editorImportMerge.ts#L128)、另有 [`insertDecorationBatchIntoRole` L181](file:///d:/code/role-editor-react-rebuild/src/lib/editor/editorImportMerge.ts#L181)、[`replaceDecorationGroupBatchIntoRole` L219](file:///d:/code/role-editor-react-rebuild/src/lib/editor/editorImportMerge.ts#L219)（本文件未深入驗證其內部）
- head 相關：[headLayerMutations.ts](file:///d:/code/role-editor-react-rebuild/src/lib/editor/headLayerMutations.ts)
  - [`syncGroupsForMovedAtoms` L86](file:///d:/code/role-editor-react-rebuild/src/lib/editor/headLayerMutations.ts#L86)、[`reorderIncludingHead` L130](file:///d:/code/role-editor-react-rebuild/src/lib/editor/headLayerMutations.ts#L130)、[`createGroupFromLayerSelection` L274](file:///d:/code/role-editor-react-rebuild/src/lib/editor/headLayerMutations.ts#L274)、[`setGroupVisibilityIncludingHead` L315](file:///d:/code/role-editor-react-rebuild/src/lib/editor/headLayerMutations.ts#L315)、[`ungroupIncludingHead` L326](file:///d:/code/role-editor-react-rebuild/src/lib/editor/headLayerMutations.ts#L326)

## 6. 陣列與常見陷阱

1. **引用相等是差異判斷的前提**：`diffHistoryCollection` 以 `!==` 比對項目；若更新時未產生新物件（就地修改），差異會漏掉。`createRoleHistoryPatch` 回傳 `null` 代表無實質變更，呼叫端應略過入棧。
2. **id 池與索引**：patch 內的 order/index 是 `idPool` 的索引（`Uint32Array`），不是 id 字串；解讀時必須使用同一個 `idPool`（`applyRoleHistoryPatch` 使用 `patch.idPool`）。
3. **套用順序**：有 presence 或 order 變動時，依序為 presence → fields → visibility → 依記錄順序還原；`orderedByHistoryIds` 負責排序，不要自行重排。
4. **`layerOrder` 恰含一個 head**：`normalizeLayerOrder` 會去除重複 head、丟棄不存在或超額的 id，並把缺漏圖層補到尾端；`deriveRoleFrom*` 只接受存在於 decorations（含 `extraDecorations`）的 id。`deriveRoleFromAtoms` 會忽略 `HEAD_LAYER_ID` 字面 id，head 必須以 `HEAD_ATOM` 表示。兩者皆以 `index in array` 跳過稀疏陣列空洞。
5. **atom 與 layer id 的轉換**：`layerIdToAtom` / `atomToLayerId` 僅對 head 做替換；混用會使 head 被當成一般圖層。
6. **`decorations` 與 `layerOrder` 需同步**：`moveLayerBlock` 修改 `layerOrder` 後必須呼叫 `syncDecorationsWithLayerOrder`；該函式快速路徑會直接回傳原陣列引用（不複製），重複 id 以佇列處理。
7. **`reorderBaseEditorLayers` 會就地修改** `current`（含 `groups`）；需要不可變語意時用 `reorderBaseEditorLayersImmutable`。
8. **拖入群組的保護**：目標群組為折疊（`collapsedGroupIds`）時不會加入；群組拖入自身或自身後代會直接回傳/無動作（`isGroupDescendant`）；同群組內單一項目拖曳（`join-group` 且錨點非群組）會直接 `return`。
9. **群組有效性**：後代圖層數少於 2 的群組會被視為無效並移除（`normalizeGroupsForRole`、匯入時 `itemIds.length < 2`、head 拖出後的 `>= 2` 過濾）。因此刪/移動圖層後群組可能自動消失。
10. **環與重複成員**：資料若含群組環，`descendantLayerIds` 走 `traverse`（有 `seen` 集合），不會無限迴圈，但結果以走訪順序為準；`normalizeGroupsForRole` 會把成環群組排除。
11. **匯入**：所有圖層與群組都會重新配發 id（`copyDecoration`、`nextGroupId()`）；多於一個圖層時會額外包一層以匯入角色名稱命名的外層群組（`wrapImportedGroups`，`copied.length < 2` 則不包）；`collapsedGroupIds` 需一併回傳給 UI 使用。
12. **群組變換**：`|scaleX|` 或比例過小的項目不參與邊界計算；縮放時 `scaleX` 為 0 會以 `|| 1` 避免除零；翻轉只改變符號，不會觸發位置夾限。
13. **`updatedAt` 使用 `new Date().toISOString()`**（`deriveRoleFrom*`、匯入合併），測試時需注意時間非決定性。
