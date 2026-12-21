import type { DuckDBConnection } from "@duckdb/node-api";

// DuckDB connections cannot nest transactions, so transactions are chained per connection and
// run one at a time. Only pass a connection reserved for transactions (RWDB's txConn): any other
// statement run on the same connection between BEGIN and COMMIT would silently become part of
// the transaction.
const queues = new WeakMap<DuckDBConnection, Promise<unknown>>();

export function withTransaction<T>(conn: DuckDBConnection, fn: () => Promise<T>): Promise<T> {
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
