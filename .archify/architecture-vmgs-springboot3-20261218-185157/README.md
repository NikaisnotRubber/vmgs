# VMGS Explorer 正式版目標架構圖（簡報三層精簡版）

以現行 VMGS Explorer 的業務行為、PostgreSQL 資料模型與外部整合契約為基礎，規劃 Java 21、Spring Boot 3、Spring MVC、Spring Security、Spring JDBC、PostgreSQL 16 與 Ubuntu Docker Compose 的正式版部署。前端沿用原生 HTML、CSS、JavaScript，Windows 資料收集及 AD 登入沿用 Samba RPC 契約。

開啟 [L1 系統全貌](context.html) 即可開始瀏覽。所有 HTML 皆可離線開啟，支援**簡報模式（按 `F` 鍵）**、**動態流動預覽**、明暗主題切換、縮放，以及點擊區塊彈出的**大字詳情卡片**。

## PowerPoint 簡報與動畫匯出

- **現成原生 PowerPoint 簡報檔**：[vmgs-springboot3-architecture.pptx](vmgs-springboot3-architecture.pptx)（8 頁 16:9 寬螢幕，全頁採 PowerPoint 原生可編輯形狀／文字／箭頭，並內建分組淡入進場動畫與投影片淡出切換）。
- **網頁端即時匯出（點右上角「匯出 PPT 素材」）**：
  - **高解析 PNG（2x · 2560px）**：直接貼進 PowerPoint，字體銳利不變色。
  - **PPT 相容 SVG（純實色向量）**：自動去除 CSS 變數，插入 PowerPoint 後可直接「轉換成圖形」個別微調。
  - **6 秒架構動畫影片（1080p WebM / MP4）**：自動錄製區塊進場 + 連線資料流光點動畫，可直接插入 PowerPoint 設為自動循環播放。

## 三層扁平架構導覽（嚴格不超過第三層）

| 層級 | 架構圖 | 互動 HTML | 靜態 SVG | 本層職責分野 |
| --- | --- | --- | --- | --- |
| **L1** | 系統全貌 | [context.html](context.html) | [context.svg](svg/context.svg) | 系統邊界、使用端、VMGS Explorer 核心、PostgreSQL 與外部依賴 |
| **L2** | 應用與安全架構 | [application.html](application.html) | [application.svg](svg/application.svg) | GUI／API v1 雙授權鏈、Spring MVC／Service 分層、JDBC 與外部轉接 |
| **L2** | 資料與授權交集架構 | [data.html](data.html) | [data.svg](svg/data.svg) | 三類原始證據來源、SQL View 授權交集（`v_access_grant`）與 SDP 來源投影 |
| **L2** | Snapshot 收集流程 | [collection.html](collection.html) | [collection.svg](svg/collection.svg) | 手動／排程觸發、資料收集鎖、掃描與群組展開、交易發布及失敗一致性 |
| **L2** | 部署、設定與交付架構 | [deployment.html](deployment.html) | [deployment.svg](svg/deployment.svg) | Ubuntu Docker Compose 拓撲、外部化設定／唯讀掛載、雙模式與離線交付 |
| **L3** | 對外唯讀 API v1 規格 | [api-docs.html](api-docs.html) | — | 類 Swagger 互動規格頁（9 個Endpoint、Scope、欄位與 curl 範例） |
| **L3** | Snapshot 權限證據 ERD | [erd-access.html](erd-access.html) | [erd-access.svg](svg/erd-access.svg) | `snapshots`、`vms`、`users`、`rdp_*`、`policies*` 共 8 張證據表明細 |
| **L3** | 人員與 SDP 申請 ERD | [erd-sdp.html](erd-sdp.html) | [erd-sdp.svg](svg/erd-sdp.svg) | `explorer_user`、`snapshot_user_sdp` 與 `sdp_*` 等 10 張表明細 |

## 設計基線

- 正式版目標技術棧為 Java 21、Spring Boot 3（MVC / Security / JDBC / Scheduling）與 PostgreSQL 16；CI/CD 平台、Maven／Gradle、migration 工具及 OA／RD 正式主機資源仍待後續確認。
- 授權證據嚴格保留原始 Policy、VM、Windows 成員與帳號角色的交集；SDP 已確認申請代表待開通配對，只進入專用表與主查詢之來源投影，不汙染真實 Snapshot反查。
- `*.candidate.json` 為本組圖表的結構來源；`svg/*.svg` 可直接貼入簡報或設計文件。請將同目錄內的 HTML 檔案保持在同一資料夾以維持三層導覽連結。
