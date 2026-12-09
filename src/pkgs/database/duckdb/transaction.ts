import type { DuckDBConnection } from "@duckdb/node-api";

// DuckDB connections cannot nest transactions, and the RW connection is shared by many
// concurrent async callers. Chain every transaction per connection so they run one at a time.
const queues = new WeakMap<DuckDBConnection, Promise<unknown>>();

export function withTransaction<T>(
  conn: DuckDBConnection,
  fn: () => Promise<T>,
): Promise<T> {
  const run = async (): Promise<T> => {
    await conn.run("BEGIN TRANSACTION");
    try {
      const value = await fn();
      await conn.run("COMMIT");
      return value;
    } catch (error) {
      await conn.run("ROLLBACK");
      throw error;
    }
  };
  const prev = queues.get(conn) ?? Promise.resolve();
  const next = prev.then(run, run);
  queues.set(
    conn,
    next.catch(() => undefined),
  );
  return next;
}
