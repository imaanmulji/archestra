import {
  type AuthenticationState,
  BufferJSON,
  initAuthCreds,
  proto,
  type SignalDataTypeMap,
} from "@whiskeysockets/baileys";
import { Pool, type PoolClient } from "pg";

const TABLE_NAME = "chatops_whatsapp_state";

const fixFileName = (file: string) =>
  file.replace(/\//g, "__").replace(/:/g, "-");

class PostgresWhatsappStore {
  private readonly pool: Pool;
  private readonly sessionId: string;

  private constructor(databaseUrl: string, sessionId: string) {
    this.pool = new Pool({ connectionString: databaseUrl });
    this.sessionId = sessionId;
  }

  static async create(
    databaseUrl: string,
    sessionId: string,
  ): Promise<PostgresWhatsappStore> {
    const store = new PostgresWhatsappStore(databaseUrl, sessionId);
    await store.ensureSchema();
    return store;
  }

  async get<T>(key: string): Promise<T | null> {
    await this.deleteExpiredKey(key);
    const result = await this.pool.query<{ value: string }>(
      `SELECT value FROM ${TABLE_NAME}
       WHERE session_id = $1 AND key = $2
       LIMIT 1`,
      [this.sessionId, key],
    );
    const raw = result.rows[0]?.value;
    return raw ? (JSON.parse(raw, BufferJSON.reviver) as T) : null;
  }

  async set(key: string, value: unknown, ttlSeconds?: number): Promise<void> {
    const expiresAt =
      ttlSeconds == null ? null : new Date(Date.now() + ttlSeconds * 1000);
    await this.pool.query(
      `INSERT INTO ${TABLE_NAME} (session_id, key, value, expires_at, updated_at)
       VALUES ($1, $2, $3, $4, now())
       ON CONFLICT (session_id, key)
       DO UPDATE SET value = EXCLUDED.value,
                     expires_at = EXCLUDED.expires_at,
                     updated_at = now()`,
      [
        this.sessionId,
        key,
        JSON.stringify(value, BufferJSON.replacer),
        expiresAt,
      ],
    );
  }

  async delete(key: string): Promise<void> {
    await this.pool.query(
      `DELETE FROM ${TABLE_NAME} WHERE session_id = $1 AND key = $2`,
      [this.sessionId, key],
    );
  }

  async getAndDelete<T>(key: string): Promise<T | null> {
    const result = await this.pool.query<{ value: string }>(
      `DELETE FROM ${TABLE_NAME}
       WHERE session_id = $1
         AND key = $2
         AND (expires_at IS NULL OR expires_at > now())
       RETURNING value`,
      [this.sessionId, key],
    );
    const raw = result.rows[0]?.value;
    return raw ? (JSON.parse(raw, BufferJSON.reviver) as T) : null;
  }

  async pushList<T>(key: string, value: T, ttlSeconds: number): Promise<void> {
    await this.withClient(async (client) => {
      const list = (await this.getForUpdate<T[]>(client, key)) ?? [];
      list.push(value);
      await this.setWithClient(client, key, list, ttlSeconds);
    });
  }

  async popList<T>(key: string): Promise<T | null> {
    return this.withClient(async (client) => {
      const list = await this.getForUpdate<T[]>(client, key);
      if (!list || list.length === 0) return null;

      const [first, ...rest] = list;
      if (rest.length === 0) {
        await client.query(
          `DELETE FROM ${TABLE_NAME} WHERE session_id = $1 AND key = $2`,
          [this.sessionId, key],
        );
      } else {
        await this.setWithClient(client, key, rest);
      }
      return first ?? null;
    });
  }

  async deleteAuthState(): Promise<void> {
    await this.pool.query(
      `DELETE FROM ${TABLE_NAME} WHERE session_id = $1 AND key LIKE 'auth:%'`,
      [this.sessionId],
    );
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  private async ensureSchema(): Promise<void> {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS ${TABLE_NAME} (
        session_id text NOT NULL,
        key text NOT NULL,
        value text NOT NULL,
        expires_at timestamptz,
        updated_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (session_id, key)
      )
    `);
    await this.pool.query(`
      CREATE INDEX IF NOT EXISTS chatops_whatsapp_state_expires_at_idx
        ON ${TABLE_NAME} (expires_at)
        WHERE expires_at IS NOT NULL
    `);
  }

  private async deleteExpiredKey(key: string): Promise<void> {
    await this.pool.query(
      `DELETE FROM ${TABLE_NAME}
       WHERE session_id = $1 AND key = $2 AND expires_at <= now()`,
      [this.sessionId, key],
    );
  }

  private async withClient<T>(
    operation: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await operation(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  private async getForUpdate<T>(
    client: PoolClient,
    key: string,
  ): Promise<T | null> {
    await client.query(
      `DELETE FROM ${TABLE_NAME}
       WHERE session_id = $1 AND key = $2 AND expires_at <= now()`,
      [this.sessionId, key],
    );

    const result = await client.query<{ value: string }>(
      `SELECT value FROM ${TABLE_NAME}
       WHERE session_id = $1 AND key = $2
       FOR UPDATE`,
      [this.sessionId, key],
    );
    const raw = result.rows[0]?.value;
    return raw ? (JSON.parse(raw, BufferJSON.reviver) as T) : null;
  }

  private async setWithClient(
    client: PoolClient,
    key: string,
    value: unknown,
    ttlSeconds?: number,
  ): Promise<void> {
    const expiresAt =
      ttlSeconds == null ? null : new Date(Date.now() + ttlSeconds * 1000);
    await client.query(
      `INSERT INTO ${TABLE_NAME} (session_id, key, value, expires_at, updated_at)
       VALUES ($1, $2, $3, $4, now())
       ON CONFLICT (session_id, key)
       DO UPDATE SET value = EXCLUDED.value,
                     expires_at = EXCLUDED.expires_at,
                     updated_at = now()`,
      [
        this.sessionId,
        key,
        JSON.stringify(value, BufferJSON.replacer),
        expiresAt,
      ],
    );
  }
}

async function createPostgresAuthState(
  store: PostgresWhatsappStore,
): Promise<{ state: AuthenticationState; saveCreds: () => Promise<void> }> {
  const creds =
    (await store.get<AuthenticationState["creds"]>("auth:creds")) ??
    initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async <T extends keyof SignalDataTypeMap>(
          type: T,
          ids: string[],
        ) => {
          const data: { [id: string]: SignalDataTypeMap[T] } = {};
          await Promise.all(
            ids.map(async (id) => {
              const key = `auth:${type}-${fixFileName(id)}`;
              const value = await store.get<unknown>(key);
              if (value) {
                data[id] = (
                  type === "app-state-sync-key"
                    ? proto.Message.AppStateSyncKeyData.fromObject(value)
                    : value
                ) as SignalDataTypeMap[T];
              }
            }),
          );
          return data;
        },
        set: async (data) => {
          const writes: Promise<void>[] = [];
          for (const category of Object.keys(data)) {
            const entries = data[category as keyof typeof data];
            if (!entries) continue;
            for (const id of Object.keys(entries)) {
              const key = `auth:${category}-${fixFileName(id)}`;
              const value = entries[id];
              writes.push(value ? store.set(key, value) : store.delete(key));
            }
          }
          await Promise.all(writes);
        },
      },
    },
    saveCreds: () => store.set("auth:creds", creds),
  };
}

export { PostgresWhatsappStore, createPostgresAuthState };
