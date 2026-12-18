CREATE TABLE snapshots (
    id BIGSERIAL PRIMARY KEY,
    scheduled_for TIMESTAMPTZ UNIQUE,
    started_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    finished_at TIMESTAMPTZ,
    status VARCHAR(16) NOT NULL CHECK (status IN ('RUNNING', 'SUCCESS', 'PARTIAL', 'FAILED')),
    diagnostics JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE TABLE vms (
    snapshot_id BIGINT NOT NULL REFERENCES snapshots(id) ON DELETE CASCADE,
    vm_id TEXT NOT NULL,
    hostname TEXT NOT NULL,
    host_key VARCHAR(63) NOT NULL,
    scan_status VARCHAR(16) NOT NULL CHECK (scan_status IN ('PENDING', 'SCANNED', 'PARTIAL', 'FAILED')),
    issues JSONB NOT NULL DEFAULT '[]'::jsonb,
    PRIMARY KEY (snapshot_id, vm_id),
    CONSTRAINT uk_vms_snapshot_host UNIQUE (snapshot_id, host_key)
);

CREATE TABLE users (
    snapshot_id BIGINT NOT NULL REFERENCES snapshots(id) ON DELETE CASCADE,
    account_key TEXT NOT NULL,
    username TEXT NOT NULL,
    PRIMARY KEY (snapshot_id, account_key)
);

-- SID 在 VM 內識別 RDP 直接成員。直接使用者的帳號存在此表，只有群組才有展開成員。
CREATE TABLE rdp_principals (
    snapshot_id BIGINT NOT NULL,
    vm_id TEXT NOT NULL,
    sid TEXT NOT NULL,
    principal_name TEXT NOT NULL,
    principal_kind VARCHAR(5) NOT NULL,
    user_key TEXT,
    PRIMARY KEY (snapshot_id, vm_id, sid),
    CONSTRAINT uk_rdp_principals_kind UNIQUE (snapshot_id, vm_id, sid, principal_kind),
    FOREIGN KEY (snapshot_id, vm_id) REFERENCES vms(snapshot_id, vm_id) ON DELETE CASCADE,
    FOREIGN KEY (snapshot_id, user_key) REFERENCES users(snapshot_id, account_key),
    CONSTRAINT ck_rdp_principals_kind CHECK (
        (principal_kind = 'GROUP' AND user_key IS NULL) OR
        (principal_kind = 'USER' AND user_key IS NOT NULL)
    )
);

CREATE TABLE rdp_group_users (
    snapshot_id BIGINT NOT NULL,
    vm_id TEXT NOT NULL,
    group_sid TEXT NOT NULL,
    group_kind VARCHAR(5) GENERATED ALWAYS AS ('GROUP') STORED,
    user_key TEXT NOT NULL,
    PRIMARY KEY (snapshot_id, vm_id, group_sid, user_key),
    FOREIGN KEY (snapshot_id, vm_id, group_sid, group_kind)
        REFERENCES rdp_principals(snapshot_id, vm_id, sid, principal_kind) ON DELETE CASCADE,
    FOREIGN KEY (snapshot_id, user_key) REFERENCES users(snapshot_id, account_key)
);

CREATE INDEX idx_rdp_principals_user ON rdp_principals(snapshot_id, user_key);
CREATE INDEX idx_rdp_group_users_user ON rdp_group_users(snapshot_id, user_key);

CREATE TABLE policies (
    snapshot_id BIGINT NOT NULL REFERENCES snapshots(id) ON DELETE CASCADE,
    policy_id TEXT NOT NULL,
    policy_name TEXT NOT NULL,
    role_id TEXT NOT NULL,
    role_name TEXT NOT NULL,
    policy_status TEXT NOT NULL,
    PRIMARY KEY (snapshot_id, policy_id)
);

CREATE TABLE policy_targets (
    id BIGSERIAL PRIMARY KEY,
    snapshot_id BIGINT NOT NULL,
    policy_id TEXT NOT NULL,
    vm_id TEXT,
    target_end_server_id TEXT,
    target_server_raw TEXT NOT NULL,
    target_server_key TEXT,
    target_match_status VARCHAR(20) NOT NULL,
    FOREIGN KEY (snapshot_id, policy_id) REFERENCES policies(snapshot_id, policy_id) ON DELETE CASCADE,
    FOREIGN KEY (snapshot_id, vm_id) REFERENCES vms(snapshot_id, vm_id),
    CONSTRAINT ck_policy_targets_match CHECK (
        (vm_id IS NULL AND target_match_status = 'orphan') OR
        (vm_id IS NOT NULL AND target_match_status IN ('matched_exact', 'matched_normalized'))
    )
);

CREATE INDEX idx_policy_targets_policy ON policy_targets(snapshot_id, policy_id);
CREATE INDEX idx_policy_targets_vm ON policy_targets(snapshot_id, vm_id);

CREATE TABLE user_policies (
    snapshot_id BIGINT NOT NULL,
    user_key TEXT NOT NULL,
    policy_id TEXT NOT NULL,
    PRIMARY KEY (snapshot_id, user_key, policy_id),
    FOREIGN KEY (snapshot_id, user_key) REFERENCES users(snapshot_id, account_key) ON DELETE CASCADE,
    FOREIGN KEY (snapshot_id, policy_id) REFERENCES policies(snapshot_id, policy_id) ON DELETE CASCADE
);

CREATE INDEX idx_user_policies_policy ON user_policies(snapshot_id, policy_id);

CREATE VIEW v_vm_user AS
SELECT p.snapshot_id, p.vm_id, p.sid, p.principal_name, p.principal_kind, p.user_key, u.username
FROM rdp_principals p JOIN users u
  ON (u.snapshot_id, u.account_key) = (p.snapshot_id, p.user_key)
UNION ALL
SELECT p.snapshot_id, p.vm_id, p.sid, p.principal_name, p.principal_kind, g.user_key, u.username
FROM rdp_group_users g JOIN rdp_principals p
  ON (p.snapshot_id, p.vm_id, p.sid) = (g.snapshot_id, g.vm_id, g.group_sid)
JOIN users u ON (u.snapshot_id, u.account_key) = (g.snapshot_id, g.user_key);

CREATE VIEW v_policy_status AS
SELECT p.snapshot_id, p.policy_id,
       CASE WHEN count(t.id) = 0 THEN 'empty'
            WHEN count(t.vm_id) = 0 THEN 'orphan'
            WHEN count(t.vm_id) < count(t.id) THEN 'mixed'
            ELSE 'matched' END AS policy_match_status
FROM policies p LEFT JOIN policy_targets t USING (snapshot_id, policy_id)
GROUP BY p.snapshot_id, p.policy_id;

-- 同一列必須具備 Windows 授權與該 Policy 的 zCenter 帳號關聯。
CREATE VIEW v_access_grant AS
SELECT p.snapshot_id, p.policy_id, p.policy_name, p.policy_status,
       'Remote Desktop Access'::text AS access_policy_type, p.role_name AS from_role,
       t.target_server_raw, t.target_server_key, t.target_match_status, status.policy_match_status,
       vm.vm_id, vm.hostname AS ps_computer_name,
       substring(m.principal_name from '[^\\]+$') AS group_name,
       m.principal_name, m.principal_kind AS object_class, m.sid AS rdp_id,
       m.username AS member_name, m.user_key
FROM policies p JOIN v_policy_status status USING (snapshot_id, policy_id)
LEFT JOIN policy_targets t USING (snapshot_id, policy_id)
LEFT JOIN vms vm ON (vm.snapshot_id, vm.vm_id) = (t.snapshot_id, t.vm_id)
LEFT JOIN (
    SELECT m.*, up.policy_id
    FROM v_vm_user m JOIN user_policies up
      ON (up.snapshot_id, up.user_key) = (m.snapshot_id, m.user_key)
) m ON (m.snapshot_id, m.vm_id, m.policy_id) = (t.snapshot_id, t.vm_id, t.policy_id);
