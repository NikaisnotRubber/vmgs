-- 既有快照一次回填，新採集使用獨立且穩定的版本。
ALTER TABLE snapshots ADD COLUMN revision UUID NOT NULL DEFAULT gen_random_uuid();
