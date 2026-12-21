-- VMGS 功能測試用合成快照資料（完全虛構，不含任何真實環境資訊）
-- 涵蓋：跨快照切換、PARTIAL 診斷、跨列 VM、多項 Role 明細、Role 未命中上下文、
--       Active/Inactive/Pending 狀態與台北時間、Local/ActiveDirectory/未知來源、
--       orphan/mixed/matched/empty Policy、DDP-IT-ADMIN 與 TRA 排除規則、
--       空群組、SDP 待開通申請與快照擷取工單資訊。

SET search_path TO ddp, pg_catalog;

DO $$
DECLARE
  v_snap_old BIGINT;
  v_snap_new BIGINT;
  v_req1 BIGINT;
  v_req2 BIGINT;
  v_req3 BIGINT;
BEGIN
  -- 若已匯入過相同合成測試時段，則直接跳過，避免重複建立。
  IF EXISTS (SELECT 1 FROM snapshots WHERE scheduled_for = '2026-12-20T07:30:00+08:00') THEN
    RAISE NOTICE '合成測試快照已存在，略過重複建立。';
    RETURN;
  END IF;

  -- =========================================================================
  -- 快照 1（較舊，PARTIAL）：用於測試快照切換與部分完成警示橫幅
  -- =========================================================================
  INSERT INTO snapshots (scheduled_for, started_at, finished_at, status, diagnostics)
  VALUES (
    '2026-12-19T12:30:00+08:00',
    '2026-12-19T12:30:02+08:00',
    '2026-12-19T12:32:18+08:00',
    'PARTIAL',
    jsonb_build_object(
      'scannedScope', 'ONLINE',
      'principalSourceRecorded', true,
      'candidateVms', 3,
      'offlineVms', 1,
      'failedVms', 1,
      'incompleteVms', 0,
      'rejectedVms', 0,
      'normalization', jsonb_build_object('domain', 'EXAMPLE', 'dnsSuffix', 'example.test')
    )
  )
  RETURNING id INTO v_snap_old;

  INSERT INTO vms (snapshot_id, vm_id, hostname, host_key, scan_status, issues) VALUES
    (v_snap_old, 'vm-app-01', 'VM-APP-01', 'vm-app-01', 'SCANNED', '[]'::jsonb),
    (v_snap_old, 'vm-db-02',  'VM-DB-02',  'vm-db-02',  'SCANNED', '[]'::jsonb),
    (v_snap_old, 'vm-web-03', 'VM-WEB-03', 'vm-web-03', 'FAILED',  '["DNS_OR_RPC_FAILED"]'::jsonb);

  INSERT INTO users (snapshot_id, account_key, username) VALUES
    (v_snap_old, 'example\alice.chen', 'alice.chen'),
    (v_snap_old, 'example\bob.lin',    'bob.lin');

  INSERT INTO rdp_principals (snapshot_id, vm_id, sid, principal_name, principal_kind, user_key, principal_source) VALUES
    (v_snap_old, 'vm-app-01', 'S-1-5-21-1000-2001', 'EXAMPLE\G-APP-RDP', 'GROUP', NULL, 'ActiveDirectory'),
    (v_snap_old, 'vm-db-02',  'S-1-5-21-1000-1002', 'EXAMPLE\bob.lin',   'USER',  'example\bob.lin', 'ActiveDirectory');

  INSERT INTO rdp_group_users (snapshot_id, vm_id, group_sid, user_key) VALUES
    (v_snap_old, 'vm-app-01', 'S-1-5-21-1000-2001', 'example\alice.chen');

  INSERT INTO policies (snapshot_id, policy_id, policy_name, role_id, role_name, policy_status) VALUES
    (v_snap_old, 'pol-app-std', 'Role-App-Viewer', 'role-app', 'App Viewer', 'Active'),
    (v_snap_old, 'pol-db-ro',   'Role-DB-Readonly', 'role-db', 'DB Readonly', 'Active');

  INSERT INTO policy_targets (snapshot_id, policy_id, vm_id, target_end_server_id, target_server_raw, target_server_key, target_match_status) VALUES
    (v_snap_old, 'pol-app-std', 'vm-app-01', 'vm-app-01', 'VM-APP-01', 'vm-app-01', 'matched_exact'),
    (v_snap_old, 'pol-db-ro',   'vm-db-02',  'vm-db-02',  'VM-DB-02',  'vm-db-02',  'matched_exact');

  INSERT INTO user_policies (snapshot_id, user_key, policy_id) VALUES
    (v_snap_old, 'example\alice.chen', 'pol-app-std'),
    (v_snap_old, 'example\bob.lin',    'pol-db-ro');

  -- =========================================================================
  -- 快照 2（最新，SUCCESS）：完整覆蓋所有查詢、篩選、報表、SDP 與 API v1 情境
  -- =========================================================================
  INSERT INTO snapshots (scheduled_for, started_at, finished_at, status, diagnostics)
  VALUES (
    '2026-12-20T07:30:00+08:00',
    '2026-12-20T07:30:01+08:00',
    '2026-12-20T07:31:42+08:00',
    'SUCCESS',
    jsonb_build_object(
      'scannedScope', 'ONLINE',
      'principalSourceRecorded', true,
      'candidateVms', 4,
      'offlineVms', 1,
      'failedVms', 0,
      'incompleteVms', 0,
      'rejectedVms', 0,
      'normalization', jsonb_build_object('domain', 'EXAMPLE', 'dnsSuffix', 'example.test')
    )
  )
  RETURNING id INTO v_snap_new;

  -- 4 台 VM（含 FQDN 正規化比對對象 VM-DB-02）
  INSERT INTO vms (snapshot_id, vm_id, hostname, host_key, scan_status, issues) VALUES
    (v_snap_new, 'vm-app-01', 'VM-APP-01', 'vm-app-01', 'SCANNED', '[]'::jsonb),
    (v_snap_new, 'vm-app-02', 'VM-APP-02', 'vm-app-02', 'SCANNED', '[]'::jsonb),
    (v_snap_new, 'vm-db-02',  'VM-DB-02',  'vm-db-02',  'SCANNED', '[]'::jsonb),
    (v_snap_new, 'vm-web-03', 'VM-WEB-03', 'vm-web-03', 'SCANNED', '[]'::jsonb);

  -- 使用者帳號（含 AD 網域帳號與 VM 本機帳號）
  INSERT INTO users (snapshot_id, account_key, username) VALUES
    (v_snap_new, 'example\alice.chen',     'alice.chen'),
    (v_snap_new, 'example\bob.lin',        'bob.lin'),
    (v_snap_new, 'example\carol.wu',       'carol.wu'),
    (v_snap_new, 'example\dave.ho',        'dave.ho'),
    (v_snap_new, 'example\boss.zhang',     'boss.zhang'),
    (v_snap_new, 'local:vm-db-02\ops.loc', 'ops.loc');

  -- 跨快照帳號管理狀態（Active / Pending 附 LOA 起迄台北日期 / Inactive）
  INSERT INTO explorer_user (user_key, status, loa_start_date, loa_end_date) VALUES
    ('example\alice.chen',     'Active',   NULL,         NULL),
    ('example\bob.lin',        'Pending',  '2026-12-20', '2026-12-28'),
    ('example\carol.wu',       'Inactive', '2026-12-15', NULL),
    ('example\dave.ho',        'Active',   NULL,         NULL),
    ('example\boss.zhang',     'Active',   NULL,         NULL),
    ('local:vm-db-02\ops.loc', 'Active',   NULL,         NULL)
  ON CONFLICT (user_key) DO UPDATE
    SET status = EXCLUDED.status,
        loa_start_date = EXCLUDED.loa_start_date,
        loa_end_date = EXCLUDED.loa_end_date;

  -- RDP 直接成員（涵蓋 ActiveDirectory 群組、直接 User、空群組、Local、未知來源）
  INSERT INTO rdp_principals (snapshot_id, vm_id, sid, principal_name, principal_kind, user_key, principal_source) VALUES
    -- VM-APP-01：AD 群組（含巢狀展開）+ 空群組（無成員）
    (v_snap_new, 'vm-app-01', 'S-1-5-21-1000-2001', 'EXAMPLE\G-APP-RDP',     'GROUP', NULL, 'ActiveDirectory'),
    (v_snap_new, 'vm-app-01', 'S-1-5-21-1000-2099', 'EXAMPLE\G-APP-EMPTY',   'GROUP', NULL, 'ActiveDirectory'),
    -- VM-APP-02：AD 群組 + 未知來源直接帳號
    (v_snap_new, 'vm-app-02', 'S-1-5-21-1000-2002', 'EXAMPLE\G-APP-OPS',     'GROUP', NULL, 'ActiveDirectory'),
    (v_snap_new, 'vm-app-02', 'S-1-5-21-1000-9001', 'EXAMPLE\dave.ho',       'USER',  'example\dave.ho', NULL),
    -- VM-DB-02：AD 直接 User + 本機帳號
    (v_snap_new, 'vm-db-02',  'S-1-5-21-1000-2003', 'EXAMPLE\G-DB-READONLY', 'GROUP', NULL, 'ActiveDirectory'),
    (v_snap_new, 'vm-db-02',  'S-1-5-21-2000-5001', 'VM-DB-02\ops.loc',      'USER',  'local:vm-db-02\ops.loc', 'Local'),
    -- VM-WEB-03：AD 群組
    (v_snap_new, 'vm-web-03', 'S-1-5-21-1000-2004', 'EXAMPLE\G-WEB-OPS',     'GROUP', NULL, 'ActiveDirectory');

  -- 群組展開成員（alice.chen 跨 3 台 VM，用於測試跨列合併與 multi_server_members 報表）
  INSERT INTO rdp_group_users (snapshot_id, vm_id, group_sid, user_key) VALUES
    (v_snap_new, 'vm-app-01', 'S-1-5-21-1000-2001', 'example\alice.chen'),
    (v_snap_new, 'vm-app-01', 'S-1-5-21-1000-2001', 'example\bob.lin'),
    (v_snap_new, 'vm-app-01', 'S-1-5-21-1000-2001', 'example\boss.zhang'),
    (v_snap_new, 'vm-app-02', 'S-1-5-21-1000-2002', 'example\alice.chen'),
    (v_snap_new, 'vm-db-02',  'S-1-5-21-1000-2003', 'example\alice.chen'),
    (v_snap_new, 'vm-db-02',  'S-1-5-21-1000-2003', 'example\bob.lin'),
    (v_snap_new, 'vm-web-03', 'S-1-5-21-1000-2004', 'example\carol.wu'),
    (v_snap_new, 'vm-web-03', 'S-1-5-21-1000-2004', 'example\dave.ho');

  -- Policies（涵蓋 matched、mixed、orphan、empty 與 IT-ADMIN / TRA 特殊角色）
  INSERT INTO policies (snapshot_id, policy_id, policy_name, role_id, role_name, policy_status) VALUES
    (v_snap_new, 'pol-app-viewer', 'Role-App-Viewer',    'role-app-v',  'App Viewer',       'Active'),
    (v_snap_new, 'pol-app-deploy', 'Role-App-Deploy',    'role-app-d',  'App Deploy',       'Active'),
    (v_snap_new, 'pol-db-mixed',   'Role-DB-Readonly',   'role-db-r',   'DB Readonly',      'Active'),
    (v_snap_new, 'pol-web-ops',    'Role-Web-Operator',  'role-web-o',  'Web Operator',     'Active'),
    (v_snap_new, 'pol-orphan',     'Role-Legacy-Only',   'role-legacy', 'Legacy Access',    'Active'),
    (v_snap_new, 'pol-empty',      'Role-No-Target',     'role-empty',  'Empty Target',     'Draft'),
    (v_snap_new, 'pol-it-admin',   'DDP-IT-ADMIN',       'role-it',     'IT Administrators','Active'),
    (v_snap_new, 'pol-tra-emg',    'TRA-Emergency-RDP',  'role-tra',    'Emergency Ops',    'Active');

  -- Policy Targets（涵蓋 matched_exact、matched_normalized、orphan；pol-empty 刻意無目標）
  INSERT INTO policy_targets (snapshot_id, policy_id, vm_id, target_end_server_id, target_server_raw, target_server_key, target_match_status) VALUES
    -- Role-App-Viewer：matched（2 台完全吻合）
    (v_snap_new, 'pol-app-viewer', 'vm-app-01', 'vm-app-01', 'VM-APP-01', 'vm-app-01', 'matched_exact'),
    (v_snap_new, 'pol-app-viewer', 'vm-app-02', 'vm-app-02', 'VM-APP-02', 'vm-app-02', 'matched_exact'),
    -- Role-App-Deploy：matched（與上面一起讓 alice.chen 在 VM-APP-01 有 2 項 Role 按鈕）
    (v_snap_new, 'pol-app-deploy', 'vm-app-01', 'vm-app-01', 'VM-APP-01', 'vm-app-01', 'matched_exact'),
    -- Role-DB-Readonly：mixed（1 台 FQDN 正規化吻合 + 1 台孤兒目標）
    (v_snap_new, 'pol-db-mixed',   'vm-db-02',  NULL,        'VM-DB-02.example.test', 'vm-db-02', 'matched_normalized'),
    (v_snap_new, 'pol-db-mixed',   NULL,        'end-old-1', 'VM-OLD-01',             'vm-old-01', 'orphan'),
    -- Role-Web-Operator：matched
    (v_snap_new, 'pol-web-ops',    'vm-web-03', 'vm-web-03', 'VM-WEB-03', 'vm-web-03', 'matched_exact'),
    -- Role-Legacy-Only：orphan（全部目標皆未對應）
    (v_snap_new, 'pol-orphan',     NULL,        'end-old-1', 'VM-OLD-01', 'vm-old-01', 'orphan'),
    (v_snap_new, 'pol-orphan',     NULL,        'end-old-2', 'VM-OLD-02', 'vm-old-02', 'orphan'),
    -- DDP-IT-ADMIN 與 TRA-Emergency-RDP（預設主查詢排除，勾選「包含 DDP-IT-ADMIN 與 TRA 開頭」後可見）
    (v_snap_new, 'pol-it-admin',   'vm-app-01', 'vm-app-01', 'VM-APP-01', 'vm-app-01', 'matched_exact'),
    (v_snap_new, 'pol-tra-emg',    'vm-web-03', 'vm-web-03', 'VM-WEB-03', 'vm-web-03', 'matched_exact');

  -- 帳號與 Policy 關聯（交集規則測試：boss.zhang 僅具 pol-app-viewer，不具 pol-app-deploy）
  INSERT INTO user_policies (snapshot_id, user_key, policy_id) VALUES
    (v_snap_new, 'example\alice.chen',     'pol-app-viewer'),
    (v_snap_new, 'example\alice.chen',     'pol-app-deploy'),
    (v_snap_new, 'example\alice.chen',     'pol-db-mixed'),
    (v_snap_new, 'example\bob.lin',        'pol-app-viewer'),
    (v_snap_new, 'example\bob.lin',        'pol-db-mixed'),
    (v_snap_new, 'example\boss.zhang',     'pol-app-viewer'),
    (v_snap_new, 'example\carol.wu',       'pol-web-ops'),
    (v_snap_new, 'example\dave.ho',        'pol-web-ops'),
    (v_snap_new, 'example\dave.ho',        'pol-app-viewer'),
    (v_snap_new, 'example\boss.zhang',     'pol-it-admin'),
    (v_snap_new, 'example\carol.wu',       'pol-tra-emg'),
    (v_snap_new, 'local:vm-db-02\ops.loc', 'pol-db-mixed');

  -- 快照層 SDP 擷取資訊（顯示於主查詢固定欄）
  INSERT INTO snapshot_user_sdp (snapshot_id, user_key, sdp_request_ids, sdp_updated_at, nb_hostnames, source_bg, source_bu) VALUES
    (v_snap_new, 'example\alice.chen', ARRAY['000101', '000102'], '2026-12-19T16:40:00+08:00', ARRAY['TW-NB-0101', 'TW-NB-0102'], 'CloudInfra', 'SRE-Ops'),
    (v_snap_new, 'example\bob.lin',    ARRAY['000105'],           '2026-12-18T11:20:00+08:00', ARRAY['TW-NB-0205'],               'DataPlat',   'DBA-Team');

  -- 已確認的待開通 SDP 申請（隔離於 v_access_grant 之外，僅出現於 SDP 分頁與 source=all/sdp）
  INSERT INTO sdp_user (snapshot_id, user_key, account, bg, nb_hostnames, updated_at, version) VALUES
    (v_snap_new, 'example\alice.chen', 'alice.chen', 'CloudInfra', ARRAY['TW-NB-0101', 'TW-NB-0102'], '2026-12-19T16:40:00+08:00', 1),
    (v_snap_new, 'example\carol.wu',   'carol.wu',   'WebPlat',    ARRAY['TW-NB-0309'],               '2026-12-20T09:15:00+08:00', 1);

  INSERT INTO sdp_vm (snapshot_id, host_key, hostname) VALUES
    (v_snap_new, 'vm-app-01', 'VM-APP-01'),
    (v_snap_new, 'vm-app-02', 'VM-APP-02'),
    (v_snap_new, 'vm-web-03', 'VM-WEB-03');

  INSERT INTO sdp_request (snapshot_id, request_id, user_key, bg, bu, host_key)
    VALUES (v_snap_new, '000101', 'example\alice.chen', 'CloudInfra', 'SRE-Ops', 'vm-app-01')
    RETURNING id INTO v_req1;
  INSERT INTO sdp_request (snapshot_id, request_id, user_key, bg, bu, host_key)
    VALUES (v_snap_new, '000102', 'example\alice.chen', 'CloudInfra', 'SRE-Ops', 'vm-app-02')
    RETURNING id INTO v_req2;
  INSERT INTO sdp_request (snapshot_id, request_id, user_key, bg, bu, host_key)
    VALUES (v_snap_new, '000203', 'example\carol.wu',   'WebPlat',    'Frontend', 'vm-web-03')
    RETURNING id INTO v_req3;

  INSERT INTO sdp_request_match (request_fk, policy_name, group_name, vm_raw, imported_at, version) VALUES
    (v_req1, 'Role-App-Pending', 'G-APP-TEMP', 'VM-APP-01', '2026-12-20T10:00:00+08:00', 1),
    (v_req2, 'Role-App-Viewer',  'G-APP-OPS',  'VM-APP-02', '2026-12-20T10:05:00+08:00', 1),
    (v_req3, 'Role-Web-Admin',   'G-WEB-ADMIN','VM-WEB-03', '2026-12-20T10:30:00+08:00', 1);

  INSERT INTO sdp_import_state (snapshot_id, confirmed_at)
  VALUES (v_snap_new, '2026-12-20T10:30:00+08:00');

  RAISE NOTICE '已建立合成測試快照：舊快照 ID=%（PARTIAL），最新快照 ID=%（SUCCESS）。', v_snap_old, v_snap_new;
END $$;
