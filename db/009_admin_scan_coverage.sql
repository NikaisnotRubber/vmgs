-- 舊快照無法證明 Administrators 已完整採集。保留已取得的正向證據，只有完整掃描才可判為否。
ALTER TABLE vms ADD COLUMN admin_scan_complete boolean NOT NULL DEFAULT false;

-- 沿用 007 的授權交集及 SDP 投影，不複製授權查詢。每個快照的 host_key 唯一。
ALTER VIEW v_explorer_grant RENAME TO v_explorer_grant_evidence;
CREATE VIEW v_explorer_grant AS
SELECT g.snapshot_id, g.policy_id, g.policy_name, g.policy_status, g.access_policy_type,
       g.from_role, g.target_server_raw, g.target_server_key, g.target_match_status,
       g.policy_match_status, g.vm_id, g.ps_computer_name, g.group_name, g.principal_name,
       g.object_class, g.rdp_id, g.member_name, g.user_key, g.record_source, g.request_id,
       g.imported_at, g.principal_source, g.resolved_vm_key, g.target_count, g.member_count,
       g.is_leader, g.is_deputy,
       CASE WHEN g.is_admin THEN true
            WHEN g.user_key IS NOT NULL AND vm.admin_scan_complete THEN false
            ELSE NULL END AS is_admin
FROM v_explorer_grant_evidence g
LEFT JOIN vms vm ON (vm.snapshot_id, vm.host_key) = (g.snapshot_id, g.resolved_vm_key);
