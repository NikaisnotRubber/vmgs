-- 不可變已發布快照之物化授權讀取模型（snapshot_grants）。
-- 將 Policy ∩ VM ∩ Windows RDP 交集與 is_admin 於發布時一次性物化，消除每次查詢掃描 rdp_group_users 的開銷；
-- 同時保留全部原始證據資料表，並為未物化快照保留 fallback 分支以相容歷史資料與直接寫入測試。

-- 1. 於 snapshots 標記該快照是否已完成 snapshot_grants 物化。
ALTER TABLE snapshots
    ADD COLUMN IF NOT EXISTS grants_materialized BOOLEAN NOT NULL DEFAULT false;

-- 2. 不可變快照授權讀取模型資料表（不含跨快照可變之班長／副班長角色）。
CREATE TABLE IF NOT EXISTS snapshot_grants (
    id BIGSERIAL PRIMARY KEY,
    snapshot_id BIGINT NOT NULL REFERENCES snapshots(id) ON DELETE CASCADE,
    policy_id TEXT NOT NULL,
    policy_name TEXT NOT NULL,
    policy_status TEXT NOT NULL,
    access_policy_type TEXT NOT NULL,
    from_role TEXT NOT NULL,
    target_server_raw TEXT,
    target_server_key TEXT,
    target_match_status VARCHAR(20),
    policy_match_status TEXT NOT NULL,
    vm_id TEXT,
    ps_computer_name TEXT,
    group_name TEXT,
    principal_name TEXT,
    object_class VARCHAR(5),
    rdp_id TEXT,
    member_name TEXT,
    user_key TEXT,
    principal_source TEXT,
    resolved_vm_key VARCHAR,
    target_count INTEGER NOT NULL,
    member_count INTEGER,
    is_admin BOOLEAN
);

CREATE INDEX IF NOT EXISTS idx_snapshot_grants_snapshot_user
    ON snapshot_grants (snapshot_id, user_key)
    WHERE user_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_snapshot_grants_snapshot_vm_user
    ON snapshot_grants (snapshot_id, vm_id, user_key)
    WHERE vm_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_snapshot_grants_snapshot_policy
    ON snapshot_grants (snapshot_id, policy_id);

CREATE INDEX IF NOT EXISTS idx_snapshot_grants_snapshot_lower_member
    ON snapshot_grants (snapshot_id, lower(member_name))
    WHERE member_name IS NOT NULL;

-- 3. 單一事實來源物化函式：由原始證據表計算精確授權交集與管理員三態，寫入 snapshot_grants 並標記 grants_materialized。
CREATE OR REPLACE FUNCTION ddp.materialize_snapshot_grants(p_snapshot_id BIGINT)
RETURNS INTEGER
LANGUAGE plpgsql
AS $$
DECLARE
    inserted_count INTEGER;
BEGIN
    DELETE FROM ddp.snapshot_grants WHERE snapshot_id = p_snapshot_id;

    INSERT INTO ddp.snapshot_grants (
        snapshot_id,
        policy_id,
        policy_name,
        policy_status,
        access_policy_type,
        from_role,
        target_server_raw,
        target_server_key,
        target_match_status,
        policy_match_status,
        vm_id,
        ps_computer_name,
        group_name,
        principal_name,
        object_class,
        rdp_id,
        member_name,
        user_key,
        principal_source,
        resolved_vm_key,
        target_count,
        member_count,
        is_admin
    )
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
           m.principal_source,
           COALESCE(vm.host_key, t.target_server_key) AS resolved_vm_key,
           ps.target_count,
           CASE WHEN m.sid IS NULL THEN NULL::integer ELSE m.member_count END AS member_count,
           CASE
               WHEN vm.vm_id IS NULL OR m.user_key IS NULL THEN NULL::boolean
               WHEN (
                   EXISTS (
                       SELECT 1
                       FROM ddp.vm_admin_principals ap
                       WHERE ap.snapshot_id = p.snapshot_id
                         AND ap.vm_id = vm.vm_id
                         AND ap.user_key = m.user_key
                   )
                   OR EXISTS (
                       SELECT 1
                       FROM ddp.vm_admin_group_users ag
                       WHERE ag.snapshot_id = p.snapshot_id
                         AND ag.vm_id = vm.vm_id
                         AND ag.user_key = m.user_key
                   )
               ) THEN true
               WHEN vm.admin_scan_complete THEN false
               ELSE NULL::boolean
           END AS is_admin
    FROM ddp.policies p
    CROSS JOIN LATERAL (
        SELECT count(pt.id)::integer AS target_count,
               CASE
                   WHEN count(pt.id) = 0 THEN 'empty'
                   WHEN count(pt.vm_id) = 0 THEN 'orphan'
                   WHEN count(pt.vm_id) < count(pt.id) THEN 'mixed'
                   ELSE 'matched'
               END AS policy_match_status
        FROM ddp.policy_targets pt
        WHERE pt.snapshot_id = p.snapshot_id AND pt.policy_id = p.policy_id
    ) ps
    LEFT JOIN ddp.policy_targets t ON (t.snapshot_id, t.policy_id) = (p.snapshot_id, p.policy_id)
    LEFT JOIN ddp.vms vm ON (vm.snapshot_id, vm.vm_id) = (t.snapshot_id, t.vm_id)
    LEFT JOIN (
        SELECT rp.snapshot_id, rp.vm_id, rp.sid, rp.principal_name, rp.principal_kind,
               rp.principal_source, rp.member_count, rp.user_key, u.username, up.policy_id
        FROM ddp.rdp_principals rp
        JOIN ddp.users u ON (u.snapshot_id, u.account_key) = (rp.snapshot_id, rp.user_key)
        JOIN ddp.user_policies up ON (up.snapshot_id, up.user_key) = (rp.snapshot_id, rp.user_key)
        WHERE rp.snapshot_id = p_snapshot_id
        UNION ALL
        SELECT rp.snapshot_id, rp.vm_id, rp.sid, rp.principal_name, rp.principal_kind,
               rp.principal_source, rp.member_count, g.user_key, u.username, up.policy_id
        FROM ddp.rdp_group_users g
        JOIN ddp.rdp_principals rp ON (rp.snapshot_id, rp.vm_id, rp.sid) = (g.snapshot_id, g.vm_id, g.group_sid)
        JOIN ddp.users u ON (u.snapshot_id, u.account_key) = (g.snapshot_id, g.user_key)
        JOIN ddp.user_policies up ON (up.snapshot_id, up.user_key) = (g.snapshot_id, g.user_key)
        WHERE g.snapshot_id = p_snapshot_id
    ) m ON (m.snapshot_id, m.vm_id, m.policy_id) = (t.snapshot_id, t.vm_id, t.policy_id)
    WHERE p.snapshot_id = p_snapshot_id;

    GET DIAGNOSTICS inserted_count = ROW_COUNT;

    UPDATE ddp.snapshots
    SET grants_materialized = true
    WHERE id = p_snapshot_id;

    RETURN inserted_count;
END;
$$;

-- 3b. 防禦性快取失效觸發器：正常發布後原始證據表不可變；若測試或緊急修補直接異動證據表，自動切回即時視圖防止讀到過期物化列。
CREATE OR REPLACE FUNCTION ddp.invalidate_snapshot_grants_new()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    UPDATE ddp.snapshots s
    SET grants_materialized = false
    FROM (SELECT DISTINCT snapshot_id FROM changed_rows) c
    WHERE s.id = c.snapshot_id
      AND s.grants_materialized;
    RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION ddp.invalidate_snapshot_grants_old()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    UPDATE ddp.snapshots s
    SET grants_materialized = false
    FROM (SELECT DISTINCT snapshot_id FROM changed_rows) c
    WHERE s.id = c.snapshot_id
      AND s.grants_materialized;
    RETURN NULL;
END;
$$;

DO $$
DECLARE
    tbl text;
BEGIN
    FOREACH tbl IN ARRAY ARRAY[
        'vms', 'users', 'rdp_principals', 'rdp_group_users',
        'policies', 'policy_targets', 'user_policies',
        'vm_admin_principals', 'vm_admin_group_users'
    ]
    LOOP
        EXECUTE format('DROP TRIGGER IF EXISTS trg_%I_inv_grants_ins ON ddp.%I', tbl, tbl);
        EXECUTE format(
            'CREATE TRIGGER trg_%I_inv_grants_ins AFTER INSERT ON ddp.%I REFERENCING NEW TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION ddp.invalidate_snapshot_grants_new()',
            tbl, tbl
        );
        EXECUTE format('DROP TRIGGER IF EXISTS trg_%I_inv_grants_upd ON ddp.%I', tbl, tbl);
        EXECUTE format(
            'CREATE TRIGGER trg_%I_inv_grants_upd AFTER UPDATE ON ddp.%I REFERENCING NEW TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION ddp.invalidate_snapshot_grants_new()',
            tbl, tbl
        );
        EXECUTE format('DROP TRIGGER IF EXISTS trg_%I_inv_grants_del ON ddp.%I', tbl, tbl);
        EXECUTE format(
            'CREATE TRIGGER trg_%I_inv_grants_del AFTER DELETE ON ddp.%I REFERENCING OLD TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION ddp.invalidate_snapshot_grants_old()',
            tbl, tbl
        );
    END LOOP;
END;
$$;

-- 4. 回填既有已發布快照。
DO $$
DECLARE
    rec RECORD;
BEGIN
    FOR rec IN
        SELECT id FROM ddp.snapshots
        WHERE status IN ('SUCCESS', 'PARTIAL') AND NOT grants_materialized
    LOOP
        PERFORM ddp.materialize_snapshot_grants(rec.id);
    END LOOP;
END;
$$;

-- 5. 重寫 v_access_grant 與 v_explorer_grant：
--    已物化快照直接走 snapshot_grants（保留完全相同欄位與順序），僅未物化快照走原始證據 fallback。
--    fallback 分支透過 LATERAL 強制先檢查 snapshots.grants_materialized，避免規劃器對已物化快照預掃 rdp_group_users。
CREATE OR REPLACE VIEW v_access_grant AS
SELECT sg.snapshot_id,
       sg.policy_id,
       sg.policy_name,
       sg.policy_status,
       sg.access_policy_type,
       sg.from_role,
       sg.target_server_raw,
       sg.target_server_key,
       sg.target_match_status,
       sg.policy_match_status,
       sg.vm_id,
       sg.ps_computer_name,
       sg.group_name,
       sg.principal_name,
       sg.object_class,
       sg.rdp_id,
       sg.member_name,
       sg.user_key
FROM snapshot_grants sg
JOIN snapshots s ON s.id = sg.snapshot_id AND s.grants_materialized
UNION ALL
SELECT s.id AS snapshot_id,
       live.policy_id,
       live.policy_name,
       live.policy_status,
       live.access_policy_type,
       live.from_role,
       live.target_server_raw,
       live.target_server_key,
       live.target_match_status,
       live.policy_match_status,
       live.vm_id,
       live.ps_computer_name,
       live.group_name,
       live.principal_name,
       live.object_class,
       live.rdp_id,
       live.member_name,
       live.user_key
FROM snapshots s
CROSS JOIN LATERAL (
    SELECT p.policy_id,
           p.policy_name,
           p.policy_status,
           'Remote Desktop Access'::text AS access_policy_type,
           p.role_name AS from_role,
           t.target_server_raw,
           t.target_server_key,
           t.target_match_status,
           status.policy_match_status,
           vm.vm_id,
           vm.hostname AS ps_computer_name,
           substring(m.principal_name from '[^\\]+$') AS group_name,
           m.principal_name,
           m.principal_kind AS object_class,
           m.sid AS rdp_id,
           m.username AS member_name,
           m.user_key
    FROM policies p
    JOIN v_policy_status status ON (status.snapshot_id, status.policy_id) = (p.snapshot_id, p.policy_id)
    LEFT JOIN policy_targets t ON (t.snapshot_id, t.policy_id) = (p.snapshot_id, p.policy_id)
    LEFT JOIN vms vm ON (vm.snapshot_id, vm.vm_id) = (t.snapshot_id, t.vm_id)
    LEFT JOIN (
        SELECT rp.snapshot_id, rp.vm_id, rp.sid, rp.principal_name, rp.principal_kind,
               rp.user_key, u.username, up.policy_id
        FROM rdp_principals rp
        JOIN users u ON (u.snapshot_id, u.account_key) = (rp.snapshot_id, rp.user_key)
        JOIN user_policies up ON (up.snapshot_id, up.user_key) = (rp.snapshot_id, rp.user_key)
        WHERE rp.snapshot_id = s.id
        UNION ALL
        SELECT rp.snapshot_id, rp.vm_id, rp.sid, rp.principal_name, rp.principal_kind,
               g.user_key, u.username, up.policy_id
        FROM rdp_group_users g
        JOIN rdp_principals rp ON (rp.snapshot_id, rp.vm_id, rp.sid) = (g.snapshot_id, g.vm_id, g.group_sid)
        JOIN users u ON (u.snapshot_id, u.account_key) = (g.snapshot_id, g.user_key)
        JOIN user_policies up ON (up.snapshot_id, up.user_key) = (g.snapshot_id, g.user_key)
        WHERE g.snapshot_id = s.id
    ) m ON (m.snapshot_id, m.vm_id, m.policy_id) = (t.snapshot_id, t.vm_id, t.policy_id)
    WHERE p.snapshot_id = s.id
) live
WHERE NOT s.grants_materialized;

CREATE OR REPLACE VIEW v_explorer_grant AS
SELECT sg.snapshot_id,
       sg.policy_id,
       sg.policy_name,
       sg.policy_status,
       sg.access_policy_type,
       sg.from_role,
       sg.target_server_raw,
       sg.target_server_key,
       sg.target_match_status,
       sg.policy_match_status,
       sg.vm_id,
       sg.ps_computer_name,
       sg.group_name,
       sg.principal_name,
       sg.object_class,
       sg.rdp_id,
       sg.member_name,
       sg.user_key,
       'snapshot'::text AS record_source,
       NULL::text AS request_id,
       NULL::timestamptz AS imported_at,
       sg.principal_source,
       sg.resolved_vm_key,
       sg.target_count,
       sg.member_count,
       COALESCE(vra.role = 'leader', false) AS is_leader,
       COALESCE(vra.role = 'deputy', false) AS is_deputy,
       sg.is_admin
FROM snapshot_grants sg
JOIN snapshots s ON s.id = sg.snapshot_id AND s.grants_materialized
LEFT JOIN vm_role_assignments vra
  ON vra.host_key = sg.resolved_vm_key AND vra.user_key = sg.user_key
UNION ALL
SELECT s.id AS snapshot_id,
       live.policy_id,
       live.policy_name,
       live.policy_status,
       live.access_policy_type,
       live.from_role,
       live.target_server_raw,
       live.target_server_key,
       live.target_match_status,
       live.policy_match_status,
       live.vm_id,
       live.ps_computer_name,
       live.group_name,
       live.principal_name,
       live.object_class,
       live.rdp_id,
       live.member_name,
       live.user_key,
       'snapshot'::text AS record_source,
       NULL::text AS request_id,
       NULL::timestamptz AS imported_at,
       live.principal_source,
       live.resolved_vm_key,
       live.target_count,
       live.member_count,
       COALESCE(vra.role = 'leader', false) AS is_leader,
       COALESCE(vra.role = 'deputy', false) AS is_deputy,
       live.is_admin
FROM snapshots s
CROSS JOIN LATERAL (
    SELECT p.policy_id,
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
           m.principal_source,
           COALESCE(vm.host_key, t.target_server_key)::varchar AS resolved_vm_key,
           ps.target_count,
           CASE WHEN m.sid IS NULL THEN NULL::integer ELSE m.member_count END AS member_count,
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
        WHERE rp.snapshot_id = s.id
        UNION ALL
        SELECT rp.snapshot_id, rp.vm_id, rp.sid, rp.principal_name, rp.principal_kind,
               rp.principal_source, rp.member_count, g.user_key, u.username, up.policy_id
        FROM rdp_group_users g
        JOIN rdp_principals rp ON (rp.snapshot_id, rp.vm_id, rp.sid) = (g.snapshot_id, g.vm_id, g.group_sid)
        JOIN users u ON (u.snapshot_id, u.account_key) = (g.snapshot_id, g.user_key)
        JOIN user_policies up ON (up.snapshot_id, up.user_key) = (g.snapshot_id, g.user_key)
        WHERE g.snapshot_id = s.id
    ) m ON (m.snapshot_id, m.vm_id, m.policy_id) = (t.snapshot_id, t.vm_id, t.policy_id)
    WHERE p.snapshot_id = s.id
) live
LEFT JOIN vm_role_assignments vra
  ON vra.host_key = live.resolved_vm_key AND vra.user_key = live.user_key
WHERE NOT s.grants_materialized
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

-- 6. 優雅建立 snapshot_grants 的 pg_trgm GIN 索引（受限託管環境自動跳過）。
DO $$
DECLARE
    ext_schema text;
BEGIN
    SELECT n.nspname INTO ext_schema
    FROM pg_extension e
    JOIN pg_namespace n ON n.oid = e.extnamespace
    WHERE e.extname = 'pg_trgm';

    IF ext_schema IS NULL THEN
        RETURN;
    END IF;

    EXECUTE format('CREATE INDEX IF NOT EXISTS idx_snapshot_grants_policy_trgm ON ddp.snapshot_grants USING gin (policy_name %I.gin_trgm_ops)', ext_schema);
    EXECUTE format('CREATE INDEX IF NOT EXISTS idx_snapshot_grants_ps_trgm ON ddp.snapshot_grants USING gin (ps_computer_name %I.gin_trgm_ops)', ext_schema);
    EXECUTE format('CREATE INDEX IF NOT EXISTS idx_snapshot_grants_group_trgm ON ddp.snapshot_grants USING gin (group_name %I.gin_trgm_ops)', ext_schema);
    EXECUTE format('CREATE INDEX IF NOT EXISTS idx_snapshot_grants_member_trgm ON ddp.snapshot_grants USING gin (member_name %I.gin_trgm_ops)', ext_schema);
EXCEPTION
    WHEN insufficient_privilege OR undefined_file OR feature_not_supported OR undefined_object THEN
        RAISE NOTICE 'pg_trgm GIN indexes on snapshot_grants skipped for current role';
END;
$$;
