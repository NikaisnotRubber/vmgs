-- 帳號狀態跨快照保留；快照本身只保存當時擷取的人員申請資料。
CREATE TABLE explorer_user (
    user_key TEXT PRIMARY KEY,
    status TEXT NOT NULL DEFAULT 'Active' CHECK (status IN ('Active', 'Inactive', 'Pending')),
    reinstated_time TIMESTAMPTZ,
    CHECK (status <> 'Active' OR reinstated_time IS NULL)
);

INSERT INTO explorer_user (user_key) SELECT DISTINCT account_key FROM users;

-- RPC SID 可確認的成員來源。歷史群組缺少網域 SID 證據時保留 NULL。
ALTER TABLE rdp_principals ADD COLUMN principal_source TEXT CHECK (principal_source IN ('ActiveDirectory', 'Local'));
UPDATE rdp_principals SET principal_source=CASE
    WHEN user_key LIKE 'local:%' OR sid LIKE 'S-1-5-32-%' THEN 'Local'
    ELSE NULL END;

CREATE TABLE snapshot_user_sdp (
    snapshot_id BIGINT NOT NULL,
    user_key TEXT NOT NULL,
    sdp_request_ids TEXT[] NOT NULL DEFAULT '{}',
    sdp_updated_at TIMESTAMPTZ,
    nb_hostnames TEXT[] NOT NULL DEFAULT '{}',
    source_bg TEXT,
    source_bu TEXT,
    PRIMARY KEY (snapshot_id, user_key),
    FOREIGN KEY (snapshot_id, user_key) REFERENCES users(snapshot_id, account_key) ON DELETE CASCADE
);

-- 已確認工單與真實授權快照隔離，不寫入 v_access_grant 的底層資料。
CREATE TABLE sdp_user (
    snapshot_id BIGINT NOT NULL REFERENCES snapshots(id) ON DELETE CASCADE,
    user_key TEXT NOT NULL,
    account TEXT NOT NULL,
    bg TEXT NOT NULL,
    nb_hostnames TEXT[] NOT NULL DEFAULT '{}',
    updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    version INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (snapshot_id, user_key, bg)
);

CREATE TABLE sdp_vm (
    snapshot_id BIGINT NOT NULL REFERENCES snapshots(id) ON DELETE CASCADE,
    host_key TEXT NOT NULL,
    hostname TEXT NOT NULL,
    PRIMARY KEY (snapshot_id, host_key)
);

CREATE TABLE sdp_request (
    id BIGSERIAL PRIMARY KEY,
    snapshot_id BIGINT NOT NULL,
    request_id TEXT NOT NULL,
    user_key TEXT NOT NULL,
    bg TEXT NOT NULL,
    bu TEXT NOT NULL,
    host_key TEXT NOT NULL,
    FOREIGN KEY (snapshot_id, user_key, bg) REFERENCES sdp_user(snapshot_id, user_key, bg) ON DELETE CASCADE,
    FOREIGN KEY (snapshot_id, host_key) REFERENCES sdp_vm(snapshot_id, host_key),
    UNIQUE (snapshot_id, request_id, user_key, bg, host_key)
);

CREATE TABLE sdp_request_match (
    id BIGSERIAL PRIMARY KEY,
    request_fk BIGINT NOT NULL REFERENCES sdp_request(id) ON DELETE CASCADE,
    policy_name TEXT NOT NULL,
    group_name TEXT NOT NULL,
    vm_raw TEXT,
    imported_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    version INTEGER NOT NULL DEFAULT 0
);

CREATE UNIQUE INDEX uk_sdp_request_pair ON sdp_request_match(request_fk, lower(policy_name), lower(group_name));
CREATE INDEX idx_sdp_request_user ON sdp_request(snapshot_id, user_key, bg);

-- 即使確認為零筆，仍保留最近一次成功確認的來源。
CREATE TABLE sdp_import_state (
    snapshot_id BIGINT PRIMARY KEY REFERENCES snapshots(id) ON DELETE CASCADE,
    confirmed_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE VIEW v_sdp_request AS
SELECT r.snapshot_id, r.request_id, u.user_key, u.account, u.bg, r.bu,
       coalesce(m.vm_raw,v.hostname) AS hostname, v.host_key, m.policy_name, m.group_name,
       u.nb_hostnames, u.updated_at, m.imported_at, m.id AS match_id,
       m.version, u.version AS user_version
FROM sdp_request r JOIN sdp_user u USING (snapshot_id, user_key, bg)
JOIN sdp_vm v USING (snapshot_id, host_key)
JOIN sdp_request_match m ON m.request_fk = r.id;

-- 只有主查詢與匯出使用此 view，授權查核仍走原 v_access_grant。
CREATE VIEW v_explorer_grant AS
SELECT g.*, 'snapshot'::text AS record_source, NULL::text AS request_id, NULL::timestamptz AS imported_at,
       p.principal_source, COALESCE(vm.host_key,g.target_server_key) AS resolved_vm_key,
       coalesce(t.target_count,0) AS target_count, members.member_count
FROM v_access_grant g
LEFT JOIN vms vm USING (snapshot_id,vm_id)
LEFT JOIN rdp_principals p ON (p.snapshot_id,p.vm_id,p.sid)=(g.snapshot_id,g.vm_id,g.rdp_id)
LEFT JOIN (SELECT snapshot_id,policy_id,count(*)::int AS target_count FROM policy_targets GROUP BY snapshot_id,policy_id) t
  ON (t.snapshot_id,t.policy_id)=(g.snapshot_id,g.policy_id)
LEFT JOIN (SELECT snapshot_id,vm_id,sid,count(*)::int AS member_count FROM v_vm_user GROUP BY snapshot_id,vm_id,sid) members
  ON (members.snapshot_id,members.vm_id,members.sid)=(g.snapshot_id,g.vm_id,g.rdp_id)
UNION ALL
SELECT snapshot_id, NULL::text, policy_name, NULL::text,
       NULL::text, NULL::text, hostname, host_key, NULL::varchar, NULL::text,
       NULL::text, hostname, group_name, group_name, NULL::varchar, NULL::text,
       account, user_key, 'sdp_request'::text, request_id, imported_at,
       NULL::text, host_key, NULL::integer, NULL::integer
FROM v_sdp_request;
