-- 將 reinstated_time (TIMESTAMPTZ) 轉為 loa_end_date (DATE)，並新增 loa_start_date 與 loa_start_applied_date。
DROP INDEX IF EXISTS idx_explorer_user_reinstated_due;

ALTER TABLE explorer_user
    ADD COLUMN IF NOT EXISTS loa_start_date DATE,
    ADD COLUMN IF NOT EXISTS loa_end_date DATE,
    ADD COLUMN IF NOT EXISTS loa_start_applied_date DATE;

-- 將既有 reinstated_time 依台北時區轉為日曆日期後移除舊欄位（一併移除舊 CHECK 約束）。
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = 'explorer_user'
          AND column_name = 'reinstated_time'
    ) THEN
        UPDATE explorer_user
        SET loa_end_date = (reinstated_time AT TIME ZONE 'Asia/Taipei')::date
        WHERE reinstated_time IS NOT NULL AND loa_end_date IS NULL;

        ALTER TABLE explorer_user DROP COLUMN reinstated_time;
    END IF;
END $$;

-- Active 狀態不允許保留 LOA 日期；兩者皆有值時須滿足 loa_start_date <= loa_end_date。
ALTER TABLE explorer_user
    ADD CONSTRAINT chk_explorer_user_active_no_loa
        CHECK (status <> 'Active' OR (loa_start_date IS NULL AND loa_end_date IS NULL)),
    ADD CONSTRAINT chk_explorer_user_loa_range
        CHECK (loa_start_date IS NULL OR loa_end_date IS NULL OR loa_start_date <= loa_end_date);

-- 加速每日 00:00 與服務重啟時掃描到期須恢復或移除 AD 群組的帳號。
CREATE INDEX IF NOT EXISTS idx_explorer_user_loa_end_due
    ON explorer_user (loa_end_date)
    WHERE status IN ('Inactive', 'Pending') AND loa_end_date IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_explorer_user_loa_start_due
    ON explorer_user (loa_start_date)
    WHERE status IN ('Inactive', 'Pending') AND loa_start_date IS NOT NULL;
