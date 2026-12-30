-- 單一即時快照（Single Live Snapshot）與每次同步變更紀錄（sync_runs / sync_changes）。
-- 1. snapshots 僅保留單一即時快照（is_live = true），後續同步以增量更新（diff + upsert + delete）原地更新，
--    避免每次同步複製整份 9 張證據表造成儲存膨脹、WAL 放大與索引劣化。
-- 2. sync_runs 紀錄每次同步執行結果（含排程去重與失敗紀錄）；sync_changes 紀錄每次同步之結構化變更明細。
-- 3. 將 vms.uk_vms_snapshot_host 調整為 DEFERRABLE，讓兩台 VM 互換主機名時可在單一交易內原子完成。

-- 1. 擴充 snapshots 欄位以支援單一即時快照語意。
ALTER TABLE snapshots
    ADD COLUMN IF NOT EXISTS is_live BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE snapshots
    ADD COLUMN IF NOT EXISTS last_sync_run_id BIGINT;

CREATE UNIQUE INDEX IF NOT EXISTS uk_snapshots_single_live
    ON snapshots (is_live)
    WHERE is_live;

-- 2. 調整 vms(snapshot_id, host_key) 為可延後檢查約束，支援同步更新時 VM 主機名互換。
ALTER TABLE vms
    DROP CONSTRAINT IF EXISTS uk_vms_snapshot_host;
ALTER TABLE vms
    ADD CONSTRAINT uk_vms_snapshot_host UNIQUE (snapshot_id, host_key) DEFERRABLE INITIALLY IMMEDIATE;

-- 3. 同步執行紀錄表（保留完整歷史執行狀態、排程去重鍵、版本號、診斷資訊與變更統計摘要）。
CREATE TABLE IF NOT EXISTS sync_runs (
    id BIGSERIAL PRIMARY KEY,
    snapshot_id BIGINT REFERENCES snapshots(id) ON DELETE SET NULL,
    scheduled_for TIMESTAMPTZ UNIQUE,
    started_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    finished_at TIMESTAMPTZ,
    status VARCHAR(16) NOT NULL CHECK (status IN ('RUNNING', 'SUCCESS', 'PARTIAL', 'FAILED')),
    revision UUID,
    diagnostics JSONB NOT NULL DEFAULT '{}'::jsonb,
    change_summary JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS idx_sync_runs_id_desc
    ON sync_runs (id DESC);

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'fk_snapshots_last_sync_run'
          AND connamespace = 'ddp'::regnamespace
    ) THEN
        ALTER TABLE ddp.snapshots
            ADD CONSTRAINT fk_snapshots_last_sync_run
            FOREIGN KEY (last_sync_run_id)
            REFERENCES ddp.sync_runs(id)
            ON DELETE SET NULL;
    END IF;
END;
$$;

-- 4. 每次同步之結構化變更明細表（實體類型、新增／更新／移除、鍵值與變更前後內容）。
CREATE TABLE IF NOT EXISTS sync_changes (
    id BIGSERIAL PRIMARY KEY,
    run_id BIGINT NOT NULL REFERENCES sync_runs(id) ON DELETE CASCADE,
    entity_type VARCHAR(32) NOT NULL CHECK (entity_type IN (
        'vm', 'user', 'policy', 'policy_target', 'rdp_principal', 'grant'
    )),
    change_type VARCHAR(16) NOT NULL CHECK (change_type IN ('added', 'updated', 'removed')),
    entity_key TEXT NOT NULL,
    display_name TEXT NOT NULL,
    before_data JSONB,
    after_data JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS idx_sync_changes_run_id
    ON sync_changes (run_id, id);

CREATE INDEX IF NOT EXISTS idx_sync_changes_entity_run
    ON sync_changes (entity_type, change_type, run_id DESC);

-- 5. 既有資料庫升級遷移：
--    - 將歷史 snapshots 轉存至 sync_runs 保留紀錄
--    - 選定最新一筆已發布快照為唯一 is_live = true 快照
--    - 若較舊快照存有最新已確認 SDP 資料而最新快照尚未持有，先安全搬移至即時快照
--    - 清除其餘舊快照副本，僅保留唯一即時快照
DO $$
DECLARE
    v_live_id BIGINT;
    v_latest_run_id BIGINT;
    v_sdp_source_id BIGINT;
BEGIN
    IF EXISTS (SELECT 1 FROM ddp.snapshots) AND NOT EXISTS (SELECT 1 FROM ddp.sync_runs) THEN
        INSERT INTO ddp.sync_runs (
            snapshot_id, scheduled_for, started_at, finished_at, status, revision, diagnostics, change_summary
        )
        SELECT s.id,
               s.scheduled_for,
               s.started_at,
               s.finished_at,
               s.status,
               s.revision,
               s.diagnostics,
               '{"migrated":true,"total_changes":0}'::jsonb
        FROM ddp.snapshots s
        ORDER BY s.id ASC;
    END IF;

    SELECT id INTO v_live_id
    FROM ddp.snapshots
    WHERE status IN ('SUCCESS', 'PARTIAL')
    ORDER BY is_live DESC, id DESC
    LIMIT 1;

    IF v_live_id IS NOT NULL THEN
        UPDATE ddp.snapshots SET is_live = false WHERE is_live AND id <> v_live_id;
        SELECT id INTO v_latest_run_id
        FROM ddp.sync_runs
        WHERE snapshot_id = v_live_id
        ORDER BY id DESC
        LIMIT 1;

        UPDATE ddp.snapshots
        SET is_live = true,
            last_sync_run_id = COALESCE(last_sync_run_id, v_latest_run_id)
        WHERE id = v_live_id;

        -- 若即時快照沒有 sdp_import_state 與 sdp_request，檢查是否有較舊快照保存最新已確認 SDP。
        IF NOT EXISTS (SELECT 1 FROM ddp.sdp_import_state WHERE snapshot_id = v_live_id)
           AND NOT EXISTS (SELECT 1 FROM ddp.sdp_request WHERE snapshot_id = v_live_id) THEN
            SELECT snapshot_id INTO v_sdp_source_id
            FROM (
                SELECT snapshot_id, confirmed_at FROM ddp.sdp_import_state
                UNION ALL
                SELECT snapshot_id, max(imported_at)
                FROM ddp.v_sdp_request
                WHERE NOT EXISTS (SELECT 1 FROM ddp.sdp_import_state)
                GROUP BY snapshot_id
            ) origins
            WHERE snapshot_id <> v_live_id
            ORDER BY confirmed_at DESC, snapshot_id DESC
            LIMIT 1;

            IF v_sdp_source_id IS NOT NULL THEN
                INSERT INTO ddp.sdp_user (snapshot_id, user_key, account, bg, nb_hostnames, updated_at, version)
                SELECT v_live_id, user_key, account, bg, nb_hostnames, updated_at, version
                FROM ddp.sdp_user WHERE snapshot_id = v_sdp_source_id
                ON CONFLICT DO NOTHING;

                INSERT INTO ddp.sdp_vm (snapshot_id, host_key, hostname)
                SELECT v_live_id, host_key, hostname
                FROM ddp.sdp_vm WHERE snapshot_id = v_sdp_source_id
                ON CONFLICT DO NOTHING;

                WITH moved_req AS (
                    SELECT r.id AS old_id, r.request_id, r.user_key, r.bg, r.bu, r.host_key
                    FROM ddp.sdp_request r
                    WHERE r.snapshot_id = v_sdp_source_id
                ), inserted_req AS (
                    INSERT INTO ddp.sdp_request (snapshot_id, request_id, user_key, bg, bu, host_key)
                    SELECT v_live_id, request_id, user_key, bg, bu, host_key FROM moved_req
                    ON CONFLICT DO NOTHING
                    RETURNING id, request_id, user_key, bg, host_key
                )
                INSERT INTO ddp.sdp_request_match (request_fk, policy_name, group_name, vm_raw, imported_at, version)
                SELECT ir.id, m.policy_name, m.group_name, m.vm_raw, m.imported_at, m.version
                FROM moved_req mr
                JOIN inserted_req ir
                  ON (ir.request_id, ir.user_key, ir.bg, ir.host_key) = (mr.request_id, mr.user_key, mr.bg, mr.host_key)
                JOIN ddp.sdp_request_match m ON m.request_fk = mr.old_id
                ON CONFLICT DO NOTHING;

                INSERT INTO ddp.sdp_import_state (snapshot_id, confirmed_at)
                SELECT v_live_id, confirmed_at
                FROM ddp.sdp_import_state WHERE snapshot_id = v_sdp_source_id
                ON CONFLICT DO NOTHING;
            END IF;
        END IF;

        -- 將所有歷史 sync_runs 指向唯一的即時快照，先清跨表無 CASCADE 之子表再移除多餘舊快照副本。
        UPDATE ddp.sync_runs SET snapshot_id = v_live_id WHERE snapshot_id IS DISTINCT FROM v_live_id;
        DELETE FROM ddp.sdp_request WHERE snapshot_id <> v_live_id;
        DELETE FROM ddp.policy_targets WHERE snapshot_id <> v_live_id;
        DELETE FROM ddp.rdp_group_users WHERE snapshot_id <> v_live_id;
        DELETE FROM ddp.rdp_principals WHERE snapshot_id <> v_live_id;
        DELETE FROM ddp.vm_admin_group_users WHERE snapshot_id <> v_live_id;
        DELETE FROM ddp.vm_admin_principals WHERE snapshot_id <> v_live_id;
        DELETE FROM ddp.snapshots WHERE id <> v_live_id;
    ELSE
        -- 僅存在未完成或失敗快照時，已轉存至 sync_runs，清理空殼 snapshots。
        DELETE FROM ddp.sdp_request WHERE snapshot_id IN (SELECT id FROM ddp.snapshots WHERE status NOT IN ('SUCCESS', 'PARTIAL'));
        DELETE FROM ddp.policy_targets WHERE snapshot_id IN (SELECT id FROM ddp.snapshots WHERE status NOT IN ('SUCCESS', 'PARTIAL'));
        DELETE FROM ddp.rdp_group_users WHERE snapshot_id IN (SELECT id FROM ddp.snapshots WHERE status NOT IN ('SUCCESS', 'PARTIAL'));
        DELETE FROM ddp.rdp_principals WHERE snapshot_id IN (SELECT id FROM ddp.snapshots WHERE status NOT IN ('SUCCESS', 'PARTIAL'));
        DELETE FROM ddp.vm_admin_group_users WHERE snapshot_id IN (SELECT id FROM ddp.snapshots WHERE status NOT IN ('SUCCESS', 'PARTIAL'));
        DELETE FROM ddp.vm_admin_principals WHERE snapshot_id IN (SELECT id FROM ddp.snapshots WHERE status NOT IN ('SUCCESS', 'PARTIAL'));
        DELETE FROM ddp.snapshots WHERE status NOT IN ('SUCCESS', 'PARTIAL');
    END IF;
END;
$$;
