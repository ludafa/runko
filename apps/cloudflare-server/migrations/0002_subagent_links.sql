-- 由 scripts/generate-d1-migrations.ts 生成，别手改：改表请改共用层的迁移或 better-auth 配置，再重新生成。
-- 已经发出去的迁移文件不能再改（D1 按文件名记哪些跑过），表有变化就生成下一个编号的文件。

CREATE TABLE IF NOT EXISTS "agent_subagent_links" (
  "child_conversation_id" varchar(255) NOT NULL,
  "parent_conversation_id" varchar(255) NOT NULL,
  "root_conversation_id" varchar(255) NOT NULL,
  "parent_call_id" varchar(255) NOT NULL,
  "agent_name" varchar(255) NOT NULL,
  "depth" integer NOT NULL,
  "status" varchar(32) NOT NULL,
  "escalation" text,
  "usage" text,
  "summary" text,
  "created_at" integer NOT NULL,
  "settled_at" integer,
  CONSTRAINT "agent_subagent_links_pk" PRIMARY KEY ("child_conversation_id")
);

CREATE INDEX IF NOT EXISTS "agent_subagent_links_parent_call_idx" ON "agent_subagent_links" ("parent_conversation_id", "parent_call_id");

CREATE INDEX IF NOT EXISTS "agent_subagent_links_parent_created_idx" ON "agent_subagent_links" ("parent_conversation_id", "created_at");

CREATE INDEX IF NOT EXISTS "agent_subagent_links_root_status_idx" ON "agent_subagent_links" ("root_conversation_id", "status");

insert into "kysely_migration" ("name", "timestamp") values ('cf_002_subagent_links', '2026-12-27T12:09:53.199Z');
