# VMGS Explorer 用語

| 用語 | 判讀方式 |
| --- | --- |
| 同步執行 | 一次手動或排程採集。使用 `runId` 查閱這次的狀態與異動。 |
| 即時快照 | 最近一次成功或部分完成的發布結果。多次同步可沿用同一個快照 ID，資料版本由 `revision` 識別。 |
| Windows RDP 成員 | VM 上直接加入 Remote Desktop Users 的使用者及群組展開後的使用者。 |
| 已授權使用者 | 在同一快照、同一 VM 上，同時具備 Windows RDP 成員證據與指向該 VM 的 Policy 帳號角色證據。 |
| SDP 申請 | 待開通的帳號與 VM 配對。主查詢可顯示此來源，統計已授權使用者時排除。 |
| Windows 管理員 | 依 VM 的 Administrators 證據判定。已確認的成員為「是」，完整採集且未命中為「否」，其餘為「未知」。 |

Explorer 應用程式角色決定操作權限。VM 班長、副班長是業務指派，與 Windows 管理員分開管理。資料表與發布交易見[資料模型](docs/architecture.md)。
