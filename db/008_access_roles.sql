-- 應用程式權限以登入網域與 AD 短帳號為準，獨立於快照、Windows Administrator 和 VM 幹部。
-- 只保存明確授予的管理權，沒有紀錄即 users。部署指定的系統管理員由環境變數保護。
CREATE TABLE app_access_roles (
    domain text NOT NULL CHECK (domain = lower(domain) AND domain <> ''),
    username text NOT NULL CHECK (username ~ '^[a-z0-9_.-]{1,64}$'),
    role text NOT NULL CHECK (role IN ('system_admin', 'administrator')),
    updated_by text NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (domain, username)
);
