/**
 * `@runko/persist-postgres`——[持久化](../../../docs/host/contract/features/persistence.md)
 * 的 PostgreSQL（pg） 实现。
 *
 * **你只有一个驱动实例、没在用任何 ORM 时装这个。** 它是个薄壳：把你的驱动包成一个
 * Kysely 实例，转交给 `@runko/persist-kysely`。
 *
 * ```ts
 * import { Pool } from "pg";
 * const db = new Pool({ connectionString: process.env.DATABASE_URL });
 *
 * await migrate(db);                    // 建表，幂等
 * createAgentRuntime({ agent, prepareTurn, persistence: postgresPersistence(db) });
 * ```
 *
 * **已经在用 Kysely 了？** 别用这个包——直接装 `@runko/persist-kysely`，把你自己的
 * 实例给它，runko 的八张表和你的表就在同一个实例、同一套迁移之下。
 */
import type { Arbitration, NodeRegistry, Persistence } from "@runko/agent";
import type { LeaseArbitrationOptions, NodeRegistryOptions, RunkoDatabase } from "@runko/persist-kysely";
import { kyselyPersistence, leaseArbitration, migrate as migrateKysely, nodeRegistry } from "@runko/persist-kysely";
import { Kysely, PostgresDialect } from "kysely";
import type { Pool as PgPool } from "pg";

export const RUNKO_PERSIST_POSTGRES_VERSION = "0.0.0" as const;

export type {
  DecisionsTable,
  LedgerTable,
  RunkoDatabase,
  QueueTable,
  SubagentLinksTable,
} from "@runko/persist-kysely";
export {
  DECISIONS_TABLE,
  LEDGER_TABLE,
  QUEUE_TABLE,
  SUBAGENT_LINKS_TABLE,
} from "@runko/persist-kysely";
export { DEFAULT_HEARTBEAT_MS, DEFAULT_TAKEOVER_MS } from "@runko/persist-kysely";

/** 驱动 → Kysely。本包唯一做的事。 */
function toKysely(pool: PgPool): Kysely<RunkoDatabase> {
  return new Kysely<RunkoDatabase>({ dialect: new PostgresDialect({ pool: pool }) });
}

/**
 * 建表。**你自己调**，不是包在背后偷偷跑的——什么时候建表归你（启动时？部署脚本里？）。
 * 幂等，重复调用无副作用。
 */
export async function migrate(pool: PgPool): Promise<void> {
  await migrateKysely(toKysely(pool), { flavor: "postgres" });
}

/** 把一个 PostgreSQL（pg） 驱动装成 `Persistence`。 */
export function postgresPersistence(pool: PgPool): Persistence {
  return kyselyPersistence(toKysely(pool), { flavor: "postgres" });
}

/**
 * `postgresArbitration()` 的入参——就是 `@runko/persist-kysely` 的那份，**去掉 `flavor`**：
 * 本包只接一家，方言不该再让调用方填一遍。
 */
export type PostgresArbitrationOptions = Omit<LeaseArbitrationOptions, "flavor">;

/**
 * 把同一个驱动装成**租约版[归属仲裁机制](../../../docs/terms.md)**——多副本部署要它。
 *
 * ```ts
 * createAgentRuntime({
 *   agent,
 *   prepareTurn,
 *   persistence: postgresPersistence(pool),
 *   arbitration: postgresArbitration(pool, { holder: process.env.RUNKO_NODE_URL }),
 * });
 * ```
 *
 * **`holder` 是你这个副本的可达地址**，框架原样存、原样传、**不解释它**：别的副本抢不到
 * 归属时会拿到它，由[接入层](../../../docs/terms.md)决定把请求转给谁。转发是宿主写的，
 * 不是框架做的。
 *
 * 两件事值得先知道：
 *
 * 1. `postgresPersistence()` 与本函数会各建一个 Kysely 实例。Kysely 是查询构建器、
 *    连接池是你给的那个驱动，**两个实例共用同一个池**，不多占资源。
 * 2. **`migrate()` 仍然只调一次**——租约表 `agent_leases` 已经在里面了。
 *
 * 单进程就别装它：`@runko/agent` 内置的内存版更快，而且[独占](../../../docs/terms.md)
 * 是**真保证**，租约版只是**尽力 + 可检测**。
 */
export function postgresArbitration(pool: PgPool, opts: PostgresArbitrationOptions): Arbitration {
  return leaseArbitration(toKysely(pool), { ...opts, flavor: "postgres" });
}

/**
 * `postgresNodeRegistry()` 的入参——就是 `@runko/persist-kysely` 的那份，**去掉 `flavor`**：
 * 本包只接一家，方言不该再让调用方填一遍。
 */
export type PostgresNodeRegistryOptions = Omit<NodeRegistryOptions, "flavor">;

/**
 * 把同一个驱动装成**[节点登记表](../../../docs/terms.md)**——[指定交接](../../../docs/terms.md)
 * 挑接手节点用，多副本部署才要它。
 *
 * ```ts
 * createAgentRuntime({
 *   agent,
 *   prepareTurn,
 *   persistence: postgresPersistence(pool),
 *   arbitration: postgresArbitration(pool, { holder: process.env.RUNKO_NODE_URL }),
 *   handover: {
 *     node: process.env.RUNKO_NODE_URL,
 *     releaseSeq: Number(process.env.RUNKO_RELEASE_SEQ), // 发布序号：每次发布递增，回滚也递增
 *     nodes: postgresNodeRegistry(pool),
 *     requestTakeover: (node, conversationIds) => askPeerToTakeOver(node, conversationIds),
 *   },
 * });
 * ```
 *
 * `askPeerToTakeOver` 是你写的出站调用：让对方节点执行 `runtime.takeOver(conversationIds)`，返回它答应了没有。
 *
 * `migrate()` 仍然只调一次——登记表 `agent_nodes` 已经在里面了。
 */
export function postgresNodeRegistry(pool: PgPool, opts: PostgresNodeRegistryOptions = {}): NodeRegistry {
  return nodeRegistry(toKysely(pool), { ...opts, flavor: "postgres" });
}
