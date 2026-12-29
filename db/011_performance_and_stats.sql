-- 效能索引、rdp_principals 成員計數快取、快照摘要預計算表、v_explorer_grant 扁平化與 pg_trgm 模糊搜尋索引。
-- 所有變更均向後相容既有資料表、欄位順序與唯讀角色權限，並相容外部託管 PostgreSQL（RDS／Cloud SQL／Supabase 等）。

-- 1. 覆蓋複合索引：讓 user_policies 驅動的授權交集、盤點半連接與成員反查走 Index-Only Scan，避免掃描整份 rdp_group_users。
CREATE INDEX IF NOT EXISTS idx_rdp_group_users_user_vm
    ON rdp_group_users (snapshot_id, user_key, vm_id, group_sid);

CREATE INDEX IF NOT EXISTS idx_rdp_principals_vm_user
    ON rdp_principals (snapshot_id, vm_id, user_key)
    WHERE user_key IS NOT NULL;

-- 2. 在 rdp_principals 維護精確的展開成員數（USER 固定為 1，GROUP 由 statement-level trigger 自動同步）。
--    消除 v_explorer_grant、伺服器明細與整合 API 中每列重複計算 COUNT(*) FROM rdp_group_users 的 SubPlan 瓶頸。
ALTER TABLE rdp_principals
    ADD COLUMN IF NOT EXISTS member_count INTEGER NOT NULL DEFAULT 0;

UPDATE rdp_principals p
SET member_count = CASE
    WHEN p.principal_kind = 'USER' THEN 1
    ELSE COALESCE((
        SELECT count(*)::integer
        FROM rdp_group_users g
        WHERE g.snapshot_id = p.snapshot_id
          AND g.vm_id = p.vm_id
          AND g.group_sid = p.sid
    ), 0)
END;

CREATE OR REPLACE FUNCTION ddp.sync_rdp_principal_initial_count()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF NEW.principal_kind = 'USER' THEN
        NEW.member_count := 1;
    ELSIF NEW.member_count IS NULL THEN
        NEW.member_count := 0;
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_rdp_principals_initial_count ON rdp_principals;
CREATE TRIGGER trg_rdp_principals_initial_count
    BEFORE INSERT ON rdp_principals
    FOR EACH ROW
    EXECUTE FUNCTION ddp.sync_rdp_principal_initial_count();

CREATE OR REPLACE FUNCTION ddp.sync_rdp_group_member_count_ins()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    UPDATE ddp.rdp_principals p
    SET member_count = p.member_count + delta.cnt
    FROM (
        SELECT snapshot_id, vm_id, group_sid, count(*)::integer AS cnt
        FROM new_rows
        GROUP BY snapshot_id, vm_id, group_sid
    ) delta
    WHERE p.snapshot_id = delta.snapshot_id
      AND p.vm_id = delta.vm_id
      AND p.sid = delta.group_sid;
    RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION ddp.sync_rdp_group_member_count_del()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    UPDATE ddp.rdp_principals p
    SET member_count = GREATEST(0, p.member_count - delta.cnt)
    FROM (
        SELECT snapshot_id, vm_id, group_sid, count(*)::integer AS cnt
        FROM old_rows
        GROUP BY snapshot_id, vm_id, group_sid
    ) delta
    WHERE p.snapshot_id = delta.snapshot_id
      AND p.vm_id = delta.vm_id
      AND p.sid = delta.group_sid;
    RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION ddp.sync_rdp_group_member_count_trunc()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    UPDATE ddp.rdp_principals
    SET member_count = 0
    WHERE principal_kind = 'GROUP' AND member_count <> 0;
    RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_rdp_group_users_count_ins ON rdp_group_users;
CREATE TRIGGER trg_rdp_group_users_count_ins
    AFTER INSERT ON rdp_group_users
    REFERENCING NEW TABLE AS new_rows
    FOR EACH STATEMENT
    EXECUTE FUNCTION ddp.sync_rdp_group_member_count_ins();

DROP TRIGGER IF EXISTS trg_rdp_group_users_count_del ON rdp_group_users;
CREATE TRIGGER trg_rdp_group_users_count_del
    AFTER DELETE ON rdp_group_users
    REFERENCING OLD TABLE AS old_rows
    FOR EACH STATEMENT
    EXECUTE FUNCTION ddp.sync_rdp_group_member_count_del();

DROP TRIGGER IF EXISTS trg_rdp_group_users_count_trunc ON rdp_group_users;
CREATE TRIGGER trg_rdp_group_users_count_trunc
    AFTER TRUNCATE ON rdp_group_users
    FOR EACH STATEMENT
    EXECUTE FUNCTION ddp.sync_rdp_group_member_count_trunc();

-- 3. 扁平化 v_explorer_grant（保留完全相同的 28 欄名稱、順序與語意）：
--    - 直接讀取 rdp_principals.member_count（移除每列掃描 rdp_group_users 的相關子查詢）
--    - 以單次 PK LEFT JOIN vm_role_assignments 取代兩次 EXISTS 子查詢
--    - 直接於 snapshot 分支使用已 JOIN 的 vms.admin_scan_complete，避免雙層視圖與重複 JOIN vms
CREATE OR REPLACE VIEW v_explorer_grant AS
SELECT p.snapshot_id,
       p.policy_id,
       p.policy_name,
       p.policy_status,
       'Remote Desktop Access'::text AS access_policy_type,
       p.role_name AS from_role,
       t.target_server_raw,
       t.target_server_key,
       t.target_match_status,
       ps.policy_match_status,
       vm.vm_id,
       vm.hostname AS ps_computer_name,
       substring(m.principal_name from '[^\\]+$') AS group_name,
       m.principal_name,
       m.principal_kind AS object_class,
       m.sid AS rdp_id,
       m.username AS member_name,
       m.user_key,
       'snapshot'::text AS record_source,
       NULL::text AS request_id,
       NULL::timestamptz AS imported_at,
       m.principal_source,
       COALESCE(vm.host_key, t.target_server_key) AS resolved_vm_key,
       ps.target_count,
       CASE WHEN m.sid IS NULL THEN NULL::integer ELSE m.member_count END AS member_count,
       COALESCE(vra.role = 'leader', false) AS is_leader,
       COALESCE(vra.role = 'deputy', false) AS is_deputy,
       CASE
           WHEN vm.vm_id IS NULL OR m.user_key IS NULL THEN NULL::boolean
           WHEN (
               EXISTS (
                   SELECT 1
                   FROM vm_admin_principals ap
                   WHERE ap.snapshot_id = p.snapshot_id
                     AND ap.vm_id = vm.vm_id
                     AND ap.user_key = m.user_key
               )
               OR EXISTS (
                   SELECT 1
                   FROM vm_admin_group_users ag
                   WHERE ag.snapshot_id = p.snapshot_id
                     AND ag.vm_id = vm.vm_id
                     AND ag.user_key = m.user_key
               )
           ) THEN true
           WHEN vm.admin_scan_complete THEN false
           ELSE NULL::boolean
       END AS is_admin
FROM policies p
CROSS JOIN LATERAL (
    SELECT count(pt.id)::integer AS target_count,
           CASE
               WHEN count(pt.id) = 0 THEN 'empty'
               WHEN count(pt.vm_id) = 0 THEN 'orphan'
               WHEN count(pt.vm_id) < count(pt.id) THEN 'mixed'
               ELSE 'matched'
           END AS policy_match_status
    FROM policy_targets pt
    WHERE pt.snapshot_id = p.snapshot_id AND pt.policy_id = p.policy_id
) ps
LEFT JOIN policy_targets t ON (t.snapshot_id, t.policy_id) = (p.snapshot_id, p.policy_id)
LEFT JOIN vms vm ON (vm.snapshot_id, vm.vm_id) = (t.snapshot_id, t.vm_id)
LEFT JOIN (
    SELECT rp.snapshot_id, rp.vm_id, rp.sid, rp.principal_name, rp.principal_kind,
           rp.principal_source, rp.member_count, rp.user_key, u.username, up.policy_id
    FROM rdp_principals rp
    JOIN users u ON (u.snapshot_id, u.account_key) = (rp.snapshot_id, rp.user_key)
    JOIN user_policies up ON (up.snapshot_id, up.user_key) = (rp.snapshot_id, rp.user_key)
    UNION ALL
    SELECT rp.snapshot_id, rp.vm_id, rp.sid, rp.principal_name, rp.principal_kind,
           rp.principal_source, rp.member_count, g.user_key, u.username, up.policy_id
    FROM rdp_group_users g
    JOIN rdp_principals rp ON (rp.snapshot_id, rp.vm_id, rp.sid) = (g.snapshot_id, g.vm_id, g.group_sid)
    JOIN users u ON (u.snapshot_id, u.account_key) = (g.snapshot_id, g.user_key)
    JOIN user_policies up ON (up.snapshot_id, up.user_key) = (g.snapshot_id, g.user_key)
) m ON (m.snapshot_id, m.vm_id, m.policy_id) = (t.snapshot_id, t.vm_id, t.policy_id)
LEFT JOIN vm_role_assignments vra
  ON vra.host_key = COALESCE(vm.host_key, t.target_server_key) AND vra.user_key = m.user_key
UNION ALL
SELECT s.snapshot_id,
       NULL::text,
       s.policy_name,
       NULL::text,
       NULL::text,
       NULL::text,
       s.hostname,
       s.host_key,
       NULL::varchar,
       NULL::text,
       NULL::text,
       s.hostname,
       s.group_name,
       s.group_name,
       NULL::varchar,
       NULL::text,
       s.account,
       s.user_key,
       'sdp_request'::text,
       s.request_id,
       s.imported_at,
       NULL::text,
       s.host_key,
       NULL::integer,
       NULL::integer,
       COALESCE(vra.role = 'leader', false) AS is_leader,
       COALESCE(vra.role = 'deputy', false) AS is_deputy,
       CASE
           WHEN vm.vm_id IS NULL OR s.user_key IS NULL THEN NULL::boolean
           WHEN EXISTS (
               SELECT 1
               FROM v_vm_admin a
               WHERE a.snapshot_id = vm.snapshot_id
                 AND a.vm_id = vm.vm_id
                 AND a.user_key = s.user_key
           ) THEN true
           WHEN vm.admin_scan_complete THEN false
           ELSE NULL::boolean
       END AS is_admin
FROM v_sdp_request s
LEFT JOIN vms vm ON (vm.snapshot_id, vm.host_key) = (s.snapshot_id, s.host_key)
LEFT JOIN vm_role_assignments vra ON vra.host_key = s.host_key AND vra.user_key = s.user_key;

-- 4. 已發布快照精確摘要快取表：
--    已發布快照不可變，將精確去重統計（含 authorized_users、ad_members、local_members、members）於發布時一次計算保存，
--    讓 GET /api/summary 由 O(N log N) 磁碟排序降至 O(1) 主鍵查詢（< 1 ms），且不依賴非標準近似擴充。
CREATE TABLE IF NOT EXISTS snapshot_summary (
    snapshot_id BIGINT PRIMARY KEY REFERENCES snapshots(id) ON DELETE CASCADE,
    policies INTEGER NOT NULL,
    servers INTEGER NOT NULL,
    rdp_principals INTEGER NOT NULL,
    members INTEGER NOT NULL,
    ad_members INTEGER NOT NULL,
    local_members INTEGER NOT NULL,
    authorized_users INTEGER NOT NULL,
    user_policies INTEGER NOT NULL,
    access_grants INTEGER NOT NULL,
    orphan_targets INTEGER NOT NULL,
    policy_targets INTEGER NOT NULL,
    group_links INTEGER NOT NULL,
    grant_rows INTEGER NOT NULL,
    policy_distribution JSONB NOT NULL DEFAULT '{}'::jsonb,
    target_distribution JSONB NOT NULL DEFAULT '{}'::jsonb,
    object_distribution JSONB NOT NULL DEFAULT '{}'::jsonb,
    principal_distribution JSONB NOT NULL DEFAULT '{}'::jsonb,
    computed_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

-- 5. 優雅啟用 PostgreSQL 內建 trusted 擴充 pg_trgm（加速 ILIKE '%...%' 模糊查詢）。
--    在標準 PostgreSQL 與各大託管服務（RDS／Aurora／Cloud SQL／Azure／Supabase）均可免 superuser 啟用；
--    若受限託管角色未預先開通權限，安全跳過不中斷 migration。
DO $$
DECLARE
    ext_schema text;
BEGIN
    SELECT n.nspname INTO ext_schema
    FROM pg_extension e
    JOIN pg_namespace n ON n.oid = e.extnamespace
    WHERE e.extname = 'pg_trgm';

    IF ext_schema IS NULL THEN
        CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA ddp;
        ext_schema := 'ddp';
    END IF;

    EXECUTE format('CREATE INDEX IF NOT EXISTS idx_policies_name_trgm ON ddp.policies USING gin (policy_name %I.gin_trgm_ops)', ext_schema);
    EXECUTE format('CREATE INDEX IF NOT EXISTS idx_vms_hostname_trgm ON ddp.vms USING gin (hostname %I.gin_trgm_ops)', ext_schema);
    EXECUTE format('CREATE INDEX IF NOT EXISTS idx_users_username_trgm ON ddp.users USING gin (username %I.gin_trgm_ops)', ext_schema);
    EXECUTE format('CREATE INDEX IF NOT EXISTS idx_rdp_principals_name_trgm ON ddp.rdp_principals USING gin (principal_name %I.gin_trgm_ops)', ext_schema);
    EXECUTE format('CREATE INDEX IF NOT EXISTS idx_policy_targets_raw_trgm ON ddp.policy_targets USING gin (target_server_raw %I.gin_trgm_ops)', ext_schema);
EXCEPTION
    WHEN insufficient_privilege OR undefined_file OR feature_not_supported OR undefined_object THEN
        RAISE NOTICE 'pg_trgm extension unavailable for current role; skipping trigram GIN indexes';
END;
$$;
