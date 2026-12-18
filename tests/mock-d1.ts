import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, SQLInputValue } from 'node:sqlite';

class MockD1PreparedStatement {
  private params: SQLInputValue[] = [];

  constructor(
    private readonly db: DatabaseSync,
    private readonly query: string,
  ) {}

  bind(...values: unknown[]): D1PreparedStatement {
    this.params = values.map((v) => (v === undefined ? null : (v as SQLInputValue)));
    return this as unknown as D1PreparedStatement;
  }

  async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
    const stmt = this.db.prepare(this.query);
    const row = stmt.get(...this.params) as Record<string, unknown> | undefined;
    if (!row) return null;
    if (colName !== undefined) {
      return (row[colName] as T) ?? null;
    }
    return row as T;
  }

  async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    const stmt = this.db.prepare(this.query);
    const info = stmt.run(...this.params);
    return {
      results: [] as T[],
      success: true,
      meta: {
        duration: 0,
        size_after: 0,
        rows_read: 0,
        rows_written: Number(info.changes ?? 0),
        last_row_id: Number(info.lastInsertRowid ?? 0),
        changed_db: Number(info.changes ?? 0) > 0,
        changes: Number(info.changes ?? 0),
      },
    } as unknown as D1Result<T>;
  }

  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    const stmt = this.db.prepare(this.query);
    const rows = stmt.all(...this.params) as T[];
    return {
      results: rows,
      success: true,
      meta: {
        duration: 0,
        size_after: 0,
        rows_read: rows.length,
        rows_written: 0,
        last_row_id: 0,
        changed_db: false,
        changes: 0,
      },
    } as unknown as D1Result<T>;
  }

  async raw<T = unknown[]>(): Promise<T[]> {
    const stmt = this.db.prepare(this.query);
    const rows = stmt.all(...this.params) as Record<string, unknown>[];
    return rows.map((r) => Object.values(r)) as unknown as T[];
  }
}

export function createTestD1Database(): { db: D1Database; raw: DatabaseSync } {
  const sqlite = new DatabaseSync(':memory:');
  const migrationsDir = join(process.cwd(), 'migrations');
  const migrationFiles = readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  for (const file of migrationFiles) {
    const migrationSql = readFileSync(join(migrationsDir, file), 'utf8');
    sqlite.exec(migrationSql);
  }

  const d1 = {
    prepare(query: string) {
      return new MockD1PreparedStatement(sqlite, query) as unknown as D1PreparedStatement;
    },
    async batch() {
      throw new Error('batch not implemented in test mock');
    },
    async exec(query: string) {
      sqlite.exec(query);
      return { count: 0, duration: 0 };
    },
    async dump() {
      return new ArrayBuffer(0);
    },
    withSession() {
      throw new Error('withSession not implemented in test mock');
    },
  } as unknown as D1Database;

  return { db: d1, raw: sqlite };
}
