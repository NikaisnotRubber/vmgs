# 待辦事項

- [ ] 確認 zCenter `$Customer.listEndServers` 如何區分在線與離線 VM。取得去識別的在線及離線回傳樣本，核對 API 版本、欄位名稱、值與缺值行為。
- [ ] 套用在線篩選設定後，在內網確認清單只包含在線 VM。核對離線端點的 ACL 在快照中顯示為未對應。若欄位為布林值，可設定 `ZENTERA_ONLINE_VALUE=true` 與 `ZENTERA_OFFLINE_VALUE=false`。遇到無法識別的狀態時，採集會標示失敗並保留先前快照。

確認前保留 `ZENTERA_ONLINE_FIELD` 空白。Explorer 採集 zCenter 回傳中主機名可辨識的 VM，快照會明示尚未篩選在線狀態。
