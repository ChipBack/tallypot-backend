import pg from "pg";

export interface Queryable {
  /** Without values, the text may hold several statements. */
  query<Row>(text: string, values?: unknown[]): Promise<Row[]>;
}

export interface Database extends Queryable {
  /** Saves everything `work` did, or nothing if it throws. */
  transaction<Result>(work: (tx: Queryable) => Promise<Result>): Promise<Result>;
  close(): Promise<void>;
}

// Contract ids are u32 values in bigint columns, so they fit a number.
pg.types.setTypeParser(pg.types.builtins.INT8, Number);

export function connectDatabase(
  url: string,
  onError: (error: Error) => void,
): Database {
  const pool = new pg.Pool({
    connectionString: url,
    max: 5,
    connectionTimeoutMillis: 5_000,
    query_timeout: 15_000,
    keepAlive: true,
  });
  // Without these listeners a dropped connection would stop the whole app.
  pool.on("error", onError);
  pool.on("connect", (client) => client.on("error", onError));

  return {
    query: (text, values) => run(pool, text, values),

    async transaction(work) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await work({
          query: (text, values) => run(client, text, values),
        });
        await client.query("COMMIT");
        client.release();
        return result;
      } catch (error) {
        // Closing the connection rolls back, even when it is already broken.
        client.release(true);
        throw error;
      }
    },

    close: () => pool.end(),
  };
}

async function run<Row>(
  client: pg.Pool | pg.PoolClient,
  text: string,
  values?: unknown[],
): Promise<Row[]> {
  const { rows } = await client.query(text, values);
  return rows;
}
