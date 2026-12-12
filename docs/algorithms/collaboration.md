# 即時協作演算法

## 目的

多人同時編輯同一個角色文件（`RoleDocument`），並顯示他人游標／拖曳預覽。分三層：

1. **文件同步**：Yjs CRDT（`Y.Doc`），經 y-protocols sync 在 WebSocket（或本機 `BroadcastChannel`）上交換 update。
2. **Presence**：Yjs awareness（慢速、可靠）＋自訂的 live motion 幀（`MSG_LIVE`，高頻游標／拖曳）。
3. **伺服器**：Cloudflare Durable Object（`CollabRoomDurableObject`）持久化 update、認證、轉播。

## 輸入 / 輸出

| 元件 | 輸入 | 輸出 |
| --- | --- | --- |
| `CollabSessionEngine` | `roomId`、`transportMode`（`'websocket'` 或 `'local'`）、profile、token/password、`fallbackRole` | callbacks：`onStatusChange`、`onRemoteRoleChange(role)`、`onPeersChange`、`onMotion`；方法 `applyLocalDiff(before, after)`、`undo/redo` 等 |
| `roleYjsSchema` | `RoleDocument` 差異 | Y.Doc 的 `meta` / `decorations` / `groups` 三個 root map 變更；反向 `yDocToRoleDocument` |
| `CollabRoomDurableObject` | WebSocket 二進位幀 `[type, ...payload]` | 對其他已認證 peer 的轉播；SQLite 中的 snapshot + updates |
| `createLiveMotionRelay` | 各 socket 的 motion 幀 | 16 ms 視窗內合併後的幀（可再打包為 batch） |

幀類型（第一個 byte）：`MSG_SYNC=0`、`MSG_AWARENESS=1`、`MSG_CONTROL=2`（JSON 控制訊息）、`MSG_LIVE=3`；另有 `QUEUED_LIVE` 與 `LIVE_BATCH`（定義在 `liveBatch.ts`，本文件未展開其編碼）。

## 流程

### 連線與同步

```mermaid
sequenceDiagram
  participant C as "Client (CollabSessionEngine)"
  participant R as "Room DO (collabRoom)"
  participant S as "SQLite storage"
  C->>R: "WebSocket upgrade"
  alt "房間無密碼"
    R-->>C: "control: auth-ok (live=1, liveBatch=true)"
    R-->>C: "SYNC step1"
  else "有密碼"
    R-->>C: "control: auth-required"
    C->>R: "control: auth {token | password}"
    R-->>C: "auth-ok + SYNC step1 (或 auth-error)"
  end
  C->>C: "auth-ok: 還原 IndexedDB 快取 → grantAccess"
  C->>R: "live-batch-ready; SYNC step1"
  R-->>C: "SYNC step2 (差異)"
  loop "本地編輯"
    C->>R: "SYNC update"
    R->>S: "persistUpdate (先寫入)"
    R-->>C: "轉播 update 給其他 peer"
    R->>R: "scheduleCompaction (≥100 筆)"
  end
```

### 本地編輯寫入 Y.Doc

```mermaid
flowchart TD
  A["applyLocalDiff(before, after)"] --> B["applyRoleDiffToYDoc (origin=local-editor)"]
  B --> C{"只有 decoration 純量欄位變動?<br/>(changedDecorationIndices)"}
  C -- "是" --> D["快速路徑: 只 set 差異欄位 + updatedAt"]
  C -- "否" --> E["完整 diff: meta / head / decorations / groups"]
  E --> F["computeMinimalOrderKeyUpdates (LIS 錨點)"]
  F --> G["只寫入需要新 orderKey 的項目"]
  D --> H["doc update → handleDocUpdate"]
  G --> H
  H --> I["送 SYNC update 並累積到 IndexedDB 緩衝"]
  I --> J["undoManager.stopCapturing"]
```

### Live motion 轉播

```mermaid
flowchart TD
  A["client: setLocalCursor / setLocalDragPreview"] --> B["schedulePresence: 33ms 節流 + 擁塞檢查"]
  B --> C["sendMotion(start, replaceable)"]
  C --> D{"replaceable 且 isQueueableMotion?"}
  D -- "是" --> E["改 type 為 QUEUED_LIVE"]
  D -- "否" --> F["MSG_LIVE (可靠事件: 開始/結束/可見性變化)"]
  F --> G["server: discard 該 sender 佇列 → 立即 broadcastToOthers"]
  E --> H{"socket 數 ≤ 2?"}
  H -- "是" --> I["立即轉給對方"]
  H -- "否" --> J["pending[sender] = 最新幀; 16ms 後 flush"]
  J --> K{"recipient 支援 batch 且幀數 > 1?"}
  K -- "是" --> L["每 100 幀 packLiveBatch"]
  K -- "否" --> M["逐幀送出"]
```

## 關鍵公式 / 複雜度

- **Fractional indexing**：圖層與群組順序以字串 `orderKey` 儲存（`generateKeyBetween` / `generateNKeysBetween`）；排序用 `compareOrderKeys(key) || compareOrderKeys(id)`。新增／移動項目只需要在左右鄰居 key 之間產生新 key，不重寫整列。
- **最小 orderKey 更新**：`computeAnchorIndices` 對現有 key 做 **最長嚴格遞增子序列（LIS）**，用二分搜尋，O(m log m)（m 為已有 key 的項目數）；LIS 以外的連續區段以 `generateNKeysBetween(leftKey, rightKey, count)` 補 key。因此拖動單一圖層只改 1 個 key（原始碼註解以 5,000 層為例）。若左右錨點 key 相等或反序（併發平手），退回整列重新產生 key。
- **Role 投影快取**（`createRoleProjection`）：維護上一次的 `RoleDocument` 與 `Y.Map → index` 的 WeakMap；`afterTransaction` 中若變更的 map 已知且未動 `orderKey`，只重讀受影響的 decoration（O(變更數)）；否則整份 `yDocToRoleDocument` 重算（O(N log N)，N 為圖層數）。只改 `meta.updatedAt` 不使快取失效。
- **Compaction**：每筆寫入 `y_updates` 後 `pendingUpdateCount += 1`，≥ `COMPACT_UPDATE_THRESHOLD = 100` 時於下個 tick 以 `Y.encodeStateAsUpdate` 合併寫入 `y_snapshots` 並清空 `y_updates`（`transactionSync`）；最後一個 socket 關閉時若仍有待合併也會 compact。
- **重連退避**：`delay = min(15000, 1000 · 2^min(4, attempt−1))` ms。
- **Presence 節流**：`PRESENCE_THROTTLE_MS = 33`；擁塞滯後閾值：`bufferedAmount > 65536` 進入、`< 16384` 離開（非 drag 開始幀在擁塞時延後）。
- **IndexedDB 寫入**：`IDB_SAVE_DEBOUNCE_MS = 450`，多筆 update 以 `Y.mergeUpdates` 合併；失敗時放回緩衝。
- **密碼**：PBKDF2-SHA256，`100_000` 次，256 bits，以 timing-safe 比較（優先 `subtle.timingSafeEqual`，否則 XOR 累積）；token 為 32 隨機 bytes，TTL 24 小時。

## 對應檔案

- 客戶端 session：[collabSession.ts](file:///d:/code/role-editor-react-rebuild/src/lib/collab/collabSession.ts#L255-L910)
  - 連線／重連：[L416-L516](file:///d:/code/role-editor-react-rebuild/src/lib/collab/collabSession.ts#L416-L516)
  - 收幀分派：[L543-L636](file:///d:/code/role-editor-react-rebuild/src/lib/collab/collabSession.ts#L543-L636)
  - awareness 與 peers 合併：[L676-L736](file:///d:/code/role-editor-react-rebuild/src/lib/collab/collabSession.ts#L676-L736)
  - presence 節流／送出：[L827-L890](file:///d:/code/role-editor-react-rebuild/src/lib/collab/collabSession.ts#L827-L890)
- Y.Doc 結構與 diff：[roleYjsSchema.ts](file:///d:/code/role-editor-react-rebuild/src/lib/collab/roleYjsSchema.ts#L18-L53)（roots）、[投影 L225-L272](file:///d:/code/role-editor-react-rebuild/src/lib/collab/roleYjsSchema.ts#L225-L272)、[LIS L352-L448](file:///d:/code/role-editor-react-rebuild/src/lib/collab/roleYjsSchema.ts#L352-L448)、[applyRoleDiffToYDoc L476-L682](file:///d:/code/role-editor-react-rebuild/src/lib/collab/roleYjsSchema.ts#L476-L682)
- Durable Object：[collabRoom.ts](file:///d:/code/role-editor-react-rebuild/worker/src/collabRoom.ts#L93-L494)（認證 [L356-L390](file:///d:/code/role-editor-react-rebuild/worker/src/collabRoom.ts#L356-L390)；sync [L414-L445](file:///d:/code/role-editor-react-rebuild/worker/src/collabRoom.ts#L414-L445)）
- 協定／密碼工具：[collabProtocol.ts](file:///d:/code/role-editor-react-rebuild/worker/src/collabProtocol.ts#L1-L151)
- Motion 合併：[liveMotionRelay.ts](file:///d:/code/role-editor-react-rebuild/worker/src/liveMotionRelay.ts#L10-L57)

## Y.Doc 結構

| Root | 內容 |
| --- | --- |
| `meta`（Y.Map） | `schemaVersion`（存在即視為已初始化，`isYDocInitialized`）、`name`、`camp`、`gender`、`positionRange`、`updatedAt`、`part.<tab>` / `partFrame.<tab>` / `partScale.<tab>`（tab = head/hand/foot/cape）、`headLayer`（子 Y.Map，含 `orderKey`） |
| `decorations`（Y.Map<Y.Map>） | key 為 decoration id；欄位 `code, assetId, name, x, y, scaleX, scaleY, rotation, visible, opacity, orderKey` |
| `groups`（Y.Map<Y.Map>） | `name, visible, orderKey`，`members` 為 Y.Map（key 由 `memberKey` 產生，value 為成員 orderKey） |

頭部圖層以 `HEAD_LAYER_ID` 參與排序，但存在 `meta.headLayer` 而不在 `decorations`。UndoManager 追蹤這三個 root，只追蹤 origin `local-editor`，`captureTimeout: 0`。

## 陣列與常見陷阱

- **origin 決定行為**：`handleDocUpdate` 只對 origin 不是 `remote-sync` / `idb-cache` 的更新送出；只有 origin 為 `remote-sync` 或 undoManager 時才回呼 `onRemoteRoleChange`。本地編輯不會經此回呼，所以呼叫端自己持有最新 role。
- **先持久化再廣播**：伺服器在 `onUpdate`（僅 `origin === ws`）中先 `persistUpdate` 才 `broadcastToOthers`。改動順序會讓崩潰後遺失已廣播的 update。
- **併發刪除不復活**：快速路徑中若 `decoMap.get(id)` 不是 `Y.Map`（已被刪），會跳過而不重建，避免 stale transform 復活圖層。完整 diff 路徑則會為「before 沒有或 entry 缺失」的項目重新建立 entry。
- **整份快取要失效**：投影快取只處理 decoration 欄位變動；`orderKey` 變更、未知 map 或非 decoration 變更一律整份重建。新增 Y 結構時要確認 `observe` 能判斷。
- **`replaceYDocFromRole` 對每個 decoration 都新建 Y.Map**（覆蓋同 id 的舊 map），會丟失該 entry 上併發的細粒度編輯；僅用於初始化與整份取代，一般編輯請用 `applyRoleDiffToYDoc`。
- **本機模式（`local`）**：以 `BroadcastChannel('tw-collab:<roomId>')` 同步，密碼僅以 `SHA-256(roomId:password)` 存在 localStorage（非伺服器等級保護），無法驗證 meta 時一律拒絕。
- **認證與 token**：`auth-required` 只有在客戶端尚無 token/password 時才轉為 UI 狀態；`auth-error` 會清掉 token 與 password。`submitPassword` 成功後清除明文 password、保留 token。
- **live 模式需全員支援**：`live` 只有在所有已知 peer 的 awareness 都有 `live === 1` 時為真；否則 cursor / dragPreview 退回 awareness 路徑，並在 `publishLocalAwareness` 中帶出。收到 `MSG_LIVE` 時若對方 awareness 同時有 `cursor` 欄位則忽略。
- **伺服器驗證 motion 的 client id**：`MSG_LIVE` 的 varuint id 必須出現在此 socket 以 awareness 宣告過的 `clientClocks`，否則丟棄（防冒用）；單幀超過 1 MiB（1048576 bytes）也丟棄。`QUEUED_LIVE` 只接受已送過 `live-batch-ready` 且 `isQueueableMotion` 的幀。
- **轉播視窗的取捨**：同一 sender 在 16 ms 內只保留最新一筆可取代 motion；可靠事件（SYNC、awareness、非 queueable 的 live）會先 `discard` 該 sender 的待送佇列以維持順序。`enqueue` 的「≤ 2 socket 直送」以 `ctx.getWebSockets().length` 計（含尚未認證者）。
- **awareness 清理**：socket 關閉時，伺服器以記錄的 `clientClocks` 為每個 client 送出 `clock + 1`、狀態 `'null'` 的移除更新；client 端則在斷線時 `removeAwarenessStates` 移除所有他人。
- **重連後的 peers**：awareness 保留已移除 client 的 clock，重連時會是 `updated` 而非 `added`，因此以「可見 peers 是否包含」判斷 `returning`，並重新廣播本地 awareness。
- **訊息排序**：WebSocket 收訊以 Promise 鏈序列化，確保 `auth-ok` 後的快取還原先於之後的 sync 幀；任何例外會關閉 socket。
