-- 跨快照共用職系設定。VM 職系及使用率均由所選快照即時計算。
CREATE TABLE vm_job_limits (
    job text PRIMARY KEY CHECK (length(job) <= 64 AND job ~ '^[A-Z0-9]+(-[A-Z0-9]+)*$'),
    user_limit integer NOT NULL CHECK (user_limit > 0)
);
