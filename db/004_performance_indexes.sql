-- 查詢效能索引、外鍵索引、最小權限加固與 v_explorer_grant 重寫（不變動既有欄位與語意）。

REVOKE ALL ON SCHEMA ddp FROM PUBLIC;

-- 1. 候選查詢與孤兒目標的部分複合索引
CREATE INDEX idx_policy_targets_exact
    ON policy_targets (snapshot_id, vm_id, policy_id)
    WHERE target_match_status = 'matched_exact' AND vm_id IS NOT NULL;

CREATE INDEX idx_policy_targets_orphan
    ON policy_targets (snapshot_id, target_server_key)
    WHERE vm_id IS NULL;

CREATE INDEX idx_policy_targets_server_key
    ON policy_targets (snapshot_id, target_server_key)
    WHERE target_server_key IS NOT NULL;

-- 2. AD 直接成員部分覆蓋索引，避免反覆計算 group_name 並支援 index-only scan
CREATE INDEX idx_rdp_principals_ad_group
    ON rdp_principals (snapshot_id, lower(substring(principal_name from '[^\\]+$')), vm_id)
    INCLUDE (sid, principal_kind, principal_name)
    WHERE principal_source = 'ActiveDirectory';

-- 3. 寫入與反查輔助索引
CREATE INDEX idx_policies_role ON policies (snapshot_id, role_id);
CREATE INDEX idx_vms_hostname_lower ON vms (snapshot_id, lower(hostname));
CREATE INDEX idx_users_username_lower ON users (snapshot_id, lower(username));
CREATE INDEX idx_snapshots_published
    ON snapshots (finished_at DESC, id DESC)
    WHERE status IN ('SUCCESS', 'PARTIAL');

-- 4. SDP 外鍵與工單查詢索引
CREATE INDEX idx_sdp_request_host ON sdp_request (snapshot_id, host_key);
CREATE INDEX idx_sdp_request_req ON sdp_request (snapshot_id, request_id);

-- 5. 重寫 v_explorer_grant：移除重複 JOIN vms／rdp_principals 與全快照 GROUP BY 子查詢，
--    保留原有 25 個欄位名稱、順序、型別與授權交集語意。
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
       CASE
           WHEN m.sid IS NULL THEN NULL::integer
           WHEN m.principal_kind = 'USER' THEN 1
           ELSE (
               SELECT count(*)::integer
               FROM rdp_group_users g
               WHERE g.snapshot_id = m.snapshot_id
                 AND g.vm_id = m.vm_id
                 AND g.group_sid = m.sid
           )
       END AS member_count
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
           rp.principal_source, rp.user_key, u.username, up.policy_id
    FROM rdp_principals rp
    JOIN users u ON (u.snapshot_id, u.account_key) = (rp.snapshot_id, rp.user_key)
    JOIN user_policies up ON (up.snapshot_id, up.user_key) = (rp.snapshot_id, rp.user_key)
    UNION ALL
    SELECT rp.snapshot_id, rp.vm_id, rp.sid, rp.principal_name, rp.principal_kind,
           rp.principal_source, g.user_key, u.username, up.policy_id
    FROM rdp_group_users g
    JOIN rdp_principals rp ON (rp.snapshot_id, rp.vm_id, rp.sid) = (g.snapshot_id, g.vm_id, g.group_sid)
    JOIN users u ON (u.snapshot_id, u.account_key) = (g.snapshot_id, g.user_key)
    JOIN user_policies up ON (up.snapshot_id, up.user_key) = (g.snapshot_id, g.user_key)
) m ON (m.snapshot_id, m.vm_id, m.policy_id) = (t.snapshot_id, t.vm_id, t.policy_id)
UNION ALL
SELECT snapshot_id,
       NULL::text,
       policy_name,
       NULL::text,
       NULL::text,
       NULL::text,
       hostname,
       host_key,
       NULL::varchar,
       NULL::text,
       NULL::text,
       hostname,
       group_name,
       group_name,
       NULL::varchar,
       NULL::text,
       account,
       user_key,
       'sdp_request'::text,
       request_id,
       imported_at,
       NULL::text,
       host_key,
       NULL::integer,
       NULL::integer
FROM v_sdp_request;
