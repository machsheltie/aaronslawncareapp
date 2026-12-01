import type { Db } from '../db.ts';

export const QUERYABLE_TABLES: readonly string[] = [
  'jobs',
  'invoices',
  'customers',
  'photos',
  'recurring_schedules',
  'schedule_skips',
  'quotes',
  'customer_services',
  'customer_communications',
  'equipment',
  'maintenance_log',
  'expenses',
  'follow_up_reminders',
  'seasonal_messages',
  'contracts',
  'offline_queue',
];

export type Relation = { kind: 'one' | 'many'; table: string; localCol: string; foreignCol: string };
export type Schema = {
  columns: Record<string, Set<string>>;
  // Columns of type json/jsonb per table; every loaded table has an entry (possibly empty).
  jsonColumns: Record<string, Set<string>>;
  relations: Record<string, Record<string, Relation>>;
};

// Allow-list of tables, columns and single-column foreign keys, read from the live database.
// Only tables in `tables` that exist in schema public are returned; a relation needs both ends listed.
export async function loadSchema(db: Db, tables: readonly string[]): Promise<Schema> {
  const list = [...tables];
  const columns: Schema['columns'] = {};
  const jsonColumns: Schema['jsonColumns'] = {};
  const relations: Schema['relations'] = {};

  const cols = await db.query<{ table_name: string; column_name: string; data_type: string }>(
    `select table_name, column_name, data_type from information_schema.columns
     where table_schema = 'public' and table_name = any($1)`,
    [list],
  );
  for (const r of cols.rows) {
    (columns[r.table_name] ??= new Set()).add(r.column_name);
    const json = (jsonColumns[r.table_name] ??= new Set());
    if (r.data_type === 'json' || r.data_type === 'jsonb') json.add(r.column_name);
  }

  const fks = await db.query<{
    constraint_name: string;
    src_table: string;
    src_col: string;
    ref_table: string;
    ref_col: string;
  }>(
    `select kcu.constraint_name, kcu.table_name as src_table, kcu.column_name as src_col,
            ukcu.table_name as ref_table, ukcu.column_name as ref_col
     from information_schema.referential_constraints rc
     join information_schema.key_column_usage kcu
       on kcu.constraint_schema = rc.constraint_schema and kcu.constraint_name = rc.constraint_name
     join information_schema.key_column_usage ukcu
       on ukcu.constraint_schema = rc.unique_constraint_schema
      and ukcu.constraint_name = rc.unique_constraint_name
      and ukcu.ordinal_position = kcu.position_in_unique_constraint
     where kcu.table_schema = 'public' and kcu.table_name = any($1)
       and ukcu.table_schema = 'public' and ukcu.table_name = any($1)
     order by kcu.constraint_name, kcu.table_name, kcu.ordinal_position`,
    [list],
  );

  // Composite foreign keys are not supported: keep only single-column constraints.
  const sizes = new Map<string, number>();
  for (const r of fks.rows) {
    const key = `${r.src_table}\u0000${r.constraint_name}`;
    sizes.set(key, (sizes.get(key) ?? 0) + 1);
  }

  // Rows are sorted by constraint name, so the first FK between a pair wins.
  const add = (base: string, rel: Relation) => {
    const byName = (relations[base] ??= {});
    byName[rel.table] ??= rel;
  };
  for (const r of fks.rows) {
    if (sizes.get(`${r.src_table}\u0000${r.constraint_name}`) !== 1) continue;
    add(r.src_table, { kind: 'one', table: r.ref_table, localCol: r.src_col, foreignCol: r.ref_col });
    add(r.ref_table, { kind: 'many', table: r.src_table, localCol: r.ref_col, foreignCol: r.src_col });
  }

  return { columns, jsonColumns, relations };
}
