-- 新增跨快照 VM 幹部（班長／副班長）指派表、快照內 VM Administrators 成員表，並於 v_explorer_grant 補上布林欄位。

-- 1. 跨快照 VM 幹部表：同一台 VM（host_key）同一帳號互斥（不可同時為班長與副班長），允許多位班長／多位副班長。
CREATE TABLE vm_role_assignments (
    host_key TEXT NOT NULL,
    user_key TEXT NOT NULL REFERENCES explorer_user(user_key) ON DELETE RESTRICT,
    role TEXT NOT NULL CHECK (role IN ('leader', 'deputy')),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (host_key, user_key)
);

CREATE INDEX idx_vm_role_assignments_user ON vm_role_assignments (user_key);
CREATE INDEX idx_vm_role_assignments_host_role ON vm_role_assignments (host_key, role);

-- 2. 快照內 VM BUILTIN\Administrators 直接成員與展開群組成員表（比照 rdp_principals / rdp_group_users）。
CREATE TABLE vm_admin_principals (
    snapshot_id BIGINT NOT NULL,
    vm_id TEXT NOT NULL,
    sid TEXT NOT NULL,
    principal_name TEXT NOT NULL,
    principal_kind VARCHAR(5) NOT NULL,
    user_key TEXT,
    principal_source TEXT CHECK (principal_source IN ('ActiveDirectory', 'Local')),
    PRIMARY KEY (snapshot_id, vm_id, sid),
    CONSTRAINT uk_vm_admin_principals_kind UNIQUE (snapshot_id, vm_id, sid, principal_kind),
    FOREIGN KEY (snapshot_id, vm_id) REFERENCES vms(snapshot_id, vm_id) ON DELETE CASCADE,
    FOREIGN KEY (snapshot_id, user_key) REFERENCES users(snapshot_id, account_key),
    CONSTRAINT ck_vm_admin_principals_kind CHECK (
        (principal_kind = 'GROUP' AND user_key IS NULL) OR
        (principal_kind = 'USER' AND user_key IS NOT NULL)
    )
);

CREATE TABLE vm_admin_group_users (
    snapshot_id BIGINT NOT NULL,
    vm_id TEXT NOT NULL,
    group_sid TEXT NOT NULL,
    group_kind VARCHAR(5) GENERATED ALWAYS AS ('GROUP') STORED,
    user_key TEXT NOT NULL,
    PRIMARY KEY (snapshot_id, vm_id, group_sid, user_key),
    FOREIGN KEY (snapshot_id, vm_id, group_sid, group_kind)
        REFERENCES vm_admin_principals(snapshot_id, vm_id, sid, principal_kind) ON DELETE CASCADE,
    FOREIGN KEY (snapshot_id, user_key) REFERENCES users(snapshot_id, account_key)
);

CREATE INDEX idx_vm_admin_principals_user
    ON vm_admin_principals (snapshot_id, vm_id, user_key)
    WHERE user_key IS NOT NULL;

CREATE INDEX idx_vm_admin_group_users_user
    ON vm_admin_group_users (snapshot_id, vm_id, user_key);

CREATE VIEW v_vm_admin AS
SELECT p.snapshot_id, p.vm_id, p.sid, p.principal_name, p.principal_kind, p.principal_source, p.user_key, u.username
FROM vm_admin_principals p
JOIN users u ON (u.snapshot_id, u.account_key) = (p.snapshot_id, p.user_key)
UNION ALL
SELECT p.snapshot_id, p.vm_id, p.sid, p.principal_name, p.principal_kind, p.principal_source, g.user_key, u.username
FROM vm_admin_group_users g
JOIN vm_admin_principals p ON (p.snapshot_id, p.vm_id, p.sid) = (g.snapshot_id, g.vm_id, g.group_sid)
JOIN users u ON (u.snapshot_id, u.account_key) = (g.snapshot_id, g.user_key);

-- 3. 擴充 v_explorer_grant：保留既有 25 個欄位名稱、順序與型別，於尾端新增 is_leader、is_deputy、is_admin。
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
       END AS member_count,
       CASE
           WHEN m.user_key IS NULL OR COALESCE(vm.host_key, t.target_server_key) IS NULL THEN false
           ELSE EXISTS (
               SELECT 1
               FROM vm_role_assignments r
               WHERE r.host_key = COALESCE(vm.host_key, t.target_server_key)
                 AND r.user_key = m.user_key
                 AND r.role = 'leader'
           )
       END AS is_leader,
       CASE
           WHEN m.user_key IS NULL OR COALESCE(vm.host_key, t.target_server_key) IS NULL THEN false
           ELSE EXISTS (
               SELECT 1
               FROM vm_role_assignments r
               WHERE r.host_key = COALESCE(vm.host_key, t.target_server_key)
                 AND r.user_key = m.user_key
                 AND r.role = 'deputy'
           )
       END AS is_deputy,
       CASE
           WHEN vm.vm_id IS NULL OR m.user_key IS NULL THEN false
           ELSE (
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
           )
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
       NULL::integer,
       EXISTS (
           SELECT 1
           FROM vm_role_assignments r
           WHERE r.host_key = v_sdp_request.host_key
             AND r.user_key = v_sdp_request.user_key
             AND r.role = 'leader'
       ) AS is_leader,
       EXISTS (
           SELECT 1
           FROM vm_role_assignments r
           WHERE r.host_key = v_sdp_request.host_key
             AND r.user_key = v_sdp_request.user_key
             AND r.role = 'deputy'
       ) AS is_deputy,
       EXISTS (
           SELECT 1
           FROM vms vm
           JOIN v_vm_admin a ON (a.snapshot_id, a.vm_id) = (vm.snapshot_id, vm.vm_id)
           WHERE vm.snapshot_id = v_sdp_request.snapshot_id
             AND vm.host_key = v_sdp_request.host_key
             AND a.user_key = v_sdp_request.user_key
       ) AS is_admin
FROM v_sdp_request;
