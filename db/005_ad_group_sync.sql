-- 追蹤帳號狀態樂觀鎖版本、停用時移除的 AD 群組清單與更新時間。
ALTER TABLE explorer_user
    ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS removed_ad_groups TEXT[] NOT NULL DEFAULT '{}',
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp();

-- 加速每日 00:00 與服務啟動時掃描到期須恢復的帳號。
CREATE INDEX IF NOT EXISTS idx_explorer_user_reinstated_due
    ON explorer_user (reinstated_time)
    WHERE status IN ('Inactive', 'Pending') AND reinstated_time IS NOT NULL;
