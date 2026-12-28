-- runko 持久化的参考 DDL —— 八张表，三个方言各一份。
--
-- 两条路都留（见 docs/host/contract/tech/persistence.md §7）：
--   ① 直接调包导出的 `migrate(db, { flavor })`，它跑的就是下面这些；
--   ② 想并进自己的迁移体系（drizzle / prisma / flyway / 手写），照抄本文件。
--
-- ⚠️ **`migrate()` 只做首建，不做 schema 演进**：八张表都是 `IF NOT EXISTS`，表已经
-- 存在时它是彻底的 no-op，不会改列、加列或改排序规则。后续版本若动了 schema，老库
-- 必须由宿主自己出一次迁移——本包不带版本表、不记 migration 历史。
--
-- `agent_handover` 独立于 `agent_leases`（不给租约表加列）：`migrate()` 的承诺是只建表
-- 不改表，老库上的租约表永远补不上新列，新建一张表就没有这个问题。
--
-- ⚠️ **不能并发调**：Postgres 上多个实例同时跑 `CREATE TABLE IF NOT EXISTS` 会撞
-- `pg_type` 的唯一索引报重复键（Postgres 已知行为）。幂等 ≠ 可并发。

-- ===========================================================================
-- SQLite
-- ===========================================================================
CREATE TABLE IF NOT EXISTS agent_ledger (
  conversation_id varchar(255) NOT NULL,
  seq             integer      NOT NULL,
  payload         text         NOT NULL,
  ts              integer      NOT NULL,
  CONSTRAINT agent_ledger_pk PRIMARY KEY (conversation_id, seq)
);

CREATE TABLE IF NOT EXISTS agent_decisions (
  conversation_id varchar(255) NOT NULL,
  tool_call_id    varchar(255) NOT NULL,
  kind            varchar(32)  NOT NULL,
  tool_name       varchar(255),
  payload         text,
  outcome         varchar(32),
  scope           varchar(32),
  decided_by      varchar(255),
  message         text,
  requested_at    integer      NOT NULL,
  decided_at      integer,
  CONSTRAINT agent_decisions_pk PRIMARY KEY (conversation_id, tool_call_id)
);

CREATE TABLE IF NOT EXISTS agent_queue (
  conversation_id varchar(255) NOT NULL,
  id              varchar(255) NOT NULL,
  seq             integer      NOT NULL,
  input           text         NOT NULL,
  created_at      integer      NOT NULL,
  CONSTRAINT agent_queue_pk PRIMARY KEY (conversation_id, id),
  -- seq 的唯一性交给数据库：应用层「先查最大值再插」在并发下必然有窗口。
  CONSTRAINT agent_queue_seq_uk UNIQUE (conversation_id, seq)
);

CREATE TABLE IF NOT EXISTS agent_leases (
  conversation_id varchar(255) NOT NULL,
  holder          varchar(255),
  lease_token     varchar(255),
  seq_watermark   integer       NOT NULL,
  heartbeat_at    integer       NOT NULL,
  acquired_at     integer       NOT NULL,
  CONSTRAINT agent_leases_pk PRIMARY KEY (conversation_id)
);

CREATE TABLE IF NOT EXISTS agent_handover (
  conversation_id   varchar(255) NOT NULL,
  reserved_for      varchar(255),
  reserved_until    integer,
  awaiting_takeover integer      NOT NULL DEFAULT 0,
  updated_at        integer      NOT NULL,
  CONSTRAINT agent_handover_pk PRIMARY KEY (conversation_id)
);

CREATE TABLE IF NOT EXISTS agent_nodes (
  node         varchar(255) NOT NULL,
  release_seq  integer      NOT NULL,
  state        varchar(32)  NOT NULL,
  heartbeat_at integer      NOT NULL,
  started_at   integer      NOT NULL,
  CONSTRAINT agent_nodes_pk PRIMARY KEY (node)
);

CREATE TABLE IF NOT EXISTS agent_tool_tails (
  conversation_id varchar(255) NOT NULL,
  tool_call_id    varchar(255) NOT NULL,
  tool_name       varchar(255) NOT NULL,
  runner          varchar(255) NOT NULL,
  started_at      integer      NOT NULL,
  deadline        integer      NOT NULL,
  outcome         text,
  settled_at      integer,
  stop_requested  integer      NOT NULL DEFAULT 0,
  CONSTRAINT agent_tool_tails_pk PRIMARY KEY (conversation_id, tool_call_id)
);

CREATE TABLE IF NOT EXISTS agent_subagent_links (
  child_conversation_id  varchar(255) NOT NULL,
  parent_conversation_id varchar(255) NOT NULL,
  root_conversation_id   varchar(255) NOT NULL,
  parent_call_id         varchar(255) NOT NULL,
  agent_name             varchar(255) NOT NULL,
  depth                  integer      NOT NULL,
  status                 varchar(32)  NOT NULL,
  escalation             text,
  usage                  text,
  summary                text,
  created_at             integer      NOT NULL,
  settled_at             integer,
  CONSTRAINT agent_subagent_links_pk PRIMARY KEY (child_conversation_id)
);

CREATE INDEX IF NOT EXISTS agent_subagent_links_parent_call_idx
  ON agent_subagent_links (parent_conversation_id, parent_call_id);
CREATE INDEX IF NOT EXISTS agent_subagent_links_parent_created_idx
  ON agent_subagent_links (parent_conversation_id, created_at);
CREATE INDEX IF NOT EXISTS agent_subagent_links_root_status_idx
  ON agent_subagent_links (root_conversation_id, status);

-- ===========================================================================
-- PostgreSQL
-- ===========================================================================
CREATE TABLE IF NOT EXISTS agent_ledger (
  conversation_id varchar(255) NOT NULL,
  seq             bigint       NOT NULL,
  payload         jsonb        NOT NULL,
  ts              bigint       NOT NULL,
  CONSTRAINT agent_ledger_pk PRIMARY KEY (conversation_id, seq)
);

CREATE TABLE IF NOT EXISTS agent_decisions (
  conversation_id varchar(255) NOT NULL,
  tool_call_id    varchar(255) NOT NULL,
  kind            varchar(32)  NOT NULL,
  tool_name       varchar(255),
  payload         jsonb,
  outcome         varchar(32),
  scope           varchar(32),
  decided_by      varchar(255),
  message         text,
  requested_at    bigint       NOT NULL,
  decided_at      bigint,
  CONSTRAINT agent_decisions_pk PRIMARY KEY (conversation_id, tool_call_id)
);

CREATE TABLE IF NOT EXISTS agent_queue (
  conversation_id varchar(255) NOT NULL,
  id              varchar(255) NOT NULL,
  seq             bigint       NOT NULL,
  input           jsonb        NOT NULL,
  created_at      bigint       NOT NULL,
  CONSTRAINT agent_queue_pk PRIMARY KEY (conversation_id, id),
  CONSTRAINT agent_queue_seq_uk UNIQUE (conversation_id, seq)
);

CREATE TABLE IF NOT EXISTS agent_leases (
  conversation_id varchar(255) NOT NULL,
  holder          varchar(255),
  lease_token     varchar(255),
  seq_watermark   bigint       NOT NULL,
  heartbeat_at    bigint       NOT NULL,
  acquired_at     bigint       NOT NULL,
  CONSTRAINT agent_leases_pk PRIMARY KEY (conversation_id)
);

CREATE TABLE IF NOT EXISTS agent_handover (
  conversation_id   varchar(255) NOT NULL,
  reserved_for      varchar(255),
  reserved_until    bigint,
  awaiting_takeover bigint       NOT NULL DEFAULT 0,
  updated_at        bigint       NOT NULL,
  CONSTRAINT agent_handover_pk PRIMARY KEY (conversation_id)
);

CREATE TABLE IF NOT EXISTS agent_nodes (
  node         varchar(255) NOT NULL,
  release_seq  bigint       NOT NULL,
  state        varchar(32)  NOT NULL,
  heartbeat_at bigint       NOT NULL,
  started_at   bigint       NOT NULL,
  CONSTRAINT agent_nodes_pk PRIMARY KEY (node)
);

CREATE TABLE IF NOT EXISTS agent_tool_tails (
  conversation_id varchar(255) NOT NULL,
  tool_call_id    varchar(255) NOT NULL,
  tool_name       varchar(255) NOT NULL,
  runner          varchar(255) NOT NULL,
  started_at      bigint       NOT NULL,
  deadline        bigint       NOT NULL,
  outcome         jsonb,
  settled_at      bigint,
  stop_requested  bigint       NOT NULL DEFAULT 0,
  CONSTRAINT agent_tool_tails_pk PRIMARY KEY (conversation_id, tool_call_id)
);

CREATE TABLE IF NOT EXISTS agent_subagent_links (
  child_conversation_id  varchar(255) NOT NULL,
  parent_conversation_id varchar(255) NOT NULL,
  root_conversation_id   varchar(255) NOT NULL,
  parent_call_id         varchar(255) NOT NULL,
  agent_name             varchar(255) NOT NULL,
  depth                  bigint       NOT NULL,
  status                 varchar(32)  NOT NULL,
  escalation             jsonb,
  usage                  jsonb,
  summary                text,
  created_at             bigint       NOT NULL,
  settled_at             bigint,
  CONSTRAINT agent_subagent_links_pk PRIMARY KEY (child_conversation_id)
);

CREATE INDEX IF NOT EXISTS agent_subagent_links_parent_call_idx
  ON agent_subagent_links (parent_conversation_id, parent_call_id);
CREATE INDEX IF NOT EXISTS agent_subagent_links_parent_created_idx
  ON agent_subagent_links (parent_conversation_id, created_at);
CREATE INDEX IF NOT EXISTS agent_subagent_links_root_status_idx
  ON agent_subagent_links (root_conversation_id, status);

-- ===========================================================================
-- MySQL
-- ===========================================================================
-- ⚠️ **主键上的字符串列必须显式 `COLLATE utf8mb4_bin`。** MySQL 8 的默认排序规则
-- `utf8mb4_0900_ai_ci` 大小写与重音都不敏感，而 SQLite 与 Postgres 都区分大小写。
-- 不带它的话 `AbC` 和 `abc` 会被当成同一个 conversationId——跨会话读到别人的账本，
-- 主键上还会撞键；`tool_call_id` 更要紧（各家模型的 call id 本来就是混合大小写）。
CREATE TABLE IF NOT EXISTS agent_ledger (
  conversation_id varchar(255) COLLATE utf8mb4_bin NOT NULL,
  seq             bigint       NOT NULL,
  payload         json         NOT NULL,
  ts              bigint       NOT NULL,
  CONSTRAINT agent_ledger_pk PRIMARY KEY (conversation_id, seq)
);

CREATE TABLE IF NOT EXISTS agent_decisions (
  conversation_id varchar(255) COLLATE utf8mb4_bin NOT NULL,
  tool_call_id    varchar(255) COLLATE utf8mb4_bin NOT NULL,
  kind            varchar(32)  NOT NULL,
  tool_name       varchar(255),
  payload         json,
  outcome         varchar(32),
  scope           varchar(32),
  decided_by      varchar(255),
  message         text,
  requested_at    bigint       NOT NULL,
  decided_at      bigint,
  CONSTRAINT agent_decisions_pk PRIMARY KEY (conversation_id, tool_call_id)
);

CREATE TABLE IF NOT EXISTS agent_queue (
  conversation_id varchar(255) COLLATE utf8mb4_bin NOT NULL,
  id              varchar(255) COLLATE utf8mb4_bin NOT NULL,
  seq             bigint       NOT NULL,
  input           json         NOT NULL,
  created_at      bigint       NOT NULL,
  CONSTRAINT agent_queue_pk PRIMARY KEY (conversation_id, id),
  CONSTRAINT agent_queue_seq_uk UNIQUE (conversation_id, seq)
);

CREATE TABLE IF NOT EXISTS agent_leases (
  conversation_id varchar(255) COLLATE utf8mb4_bin NOT NULL,
  holder          varchar(255),
  lease_token     varchar(255) COLLATE utf8mb4_bin,
  seq_watermark   bigint       NOT NULL,
  heartbeat_at    bigint       NOT NULL,
  acquired_at     bigint       NOT NULL,
  CONSTRAINT agent_leases_pk PRIMARY KEY (conversation_id)
);

CREATE TABLE IF NOT EXISTS agent_handover (
  conversation_id   varchar(255) COLLATE utf8mb4_bin NOT NULL,
  reserved_for      varchar(255),
  reserved_until    bigint,
  awaiting_takeover bigint       NOT NULL DEFAULT 0,
  updated_at        bigint       NOT NULL,
  CONSTRAINT agent_handover_pk PRIMARY KEY (conversation_id)
);

CREATE TABLE IF NOT EXISTS agent_nodes (
  node         varchar(255) COLLATE utf8mb4_bin NOT NULL,
  release_seq  bigint       NOT NULL,
  state        varchar(32)  NOT NULL,
  heartbeat_at bigint       NOT NULL,
  started_at   bigint       NOT NULL,
  CONSTRAINT agent_nodes_pk PRIMARY KEY (node)
);

CREATE TABLE IF NOT EXISTS agent_tool_tails (
  conversation_id varchar(255) COLLATE utf8mb4_bin NOT NULL,
  tool_call_id    varchar(255) COLLATE utf8mb4_bin NOT NULL,
  tool_name       varchar(255) NOT NULL,
  runner          varchar(255) NOT NULL,
  started_at      bigint       NOT NULL,
  deadline        bigint       NOT NULL,
  outcome         json,
  settled_at      bigint,
  stop_requested  bigint       NOT NULL DEFAULT 0,
  CONSTRAINT agent_tool_tails_pk PRIMARY KEY (conversation_id, tool_call_id)
);

CREATE TABLE IF NOT EXISTS agent_subagent_links (
  child_conversation_id  varchar(255) COLLATE utf8mb4_bin NOT NULL,
  parent_conversation_id varchar(255) COLLATE utf8mb4_bin NOT NULL,
  root_conversation_id   varchar(255) COLLATE utf8mb4_bin NOT NULL,
  parent_call_id         varchar(255) COLLATE utf8mb4_bin NOT NULL,
  agent_name             varchar(255) NOT NULL,
  depth                  bigint       NOT NULL,
  status                 varchar(32)  NOT NULL,
  escalation             json,
  usage                  json,
  summary                text,
  created_at             bigint       NOT NULL,
  settled_at             bigint,
  CONSTRAINT agent_subagent_links_pk PRIMARY KEY (child_conversation_id)
);

-- MySQL 不支持 CREATE INDEX IF NOT EXISTS，重复执行会报 ER_DUP_KEYNAME（1061）。
CREATE INDEX agent_subagent_links_parent_call_idx
  ON agent_subagent_links (parent_conversation_id, parent_call_id);
CREATE INDEX agent_subagent_links_parent_created_idx
  ON agent_subagent_links (parent_conversation_id, created_at);
CREATE INDEX agent_subagent_links_root_status_idx
  ON agent_subagent_links (root_conversation_id, status);
