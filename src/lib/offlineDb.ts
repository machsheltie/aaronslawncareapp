import Dexie, { type Table } from 'dexie'

// alc-2rv: the one IndexedDB schema for offline mode. Later beads (outbox alc-xs2, cold start alc-yi5,
// photo queue) add code on these stores and must not bump the version. A new store or index means a
// new version here, in this file, with the older versions kept below it.

/** One row per key; the React Query cache is stored as a single row (OFFLINE_CACHE_ROW_KEY). */
export interface QueryCacheRow {
  key: string
  value: string
}

/** Remembered user (key 'rememberedUser'), generation flag and similar small facts. */
export interface MetaRow {
  key: string
  value: unknown
}

export type OutboxStatus = 'pending' | 'conflict' | 'failed'

/** A queued change made with no signal, replayed in seq order. Fields follow the alc-xs2 design. */
export interface OutboxItem {
  seq?: number
  mutationId: string
  userId: string
  /** 'jobs:<id>': items with one entityKey replay in order. */
  entityKey: string
  kind: 'row.update' | 'row.insert' | 'intent'
  table?: string
  rowId?: string
  changes?: Record<string, unknown>
  base?: Record<string, unknown>
  baseUpdatedAt?: string | null
  intent?: { name: string; args: unknown }
  /** mutationIds that must be applied first. */
  dependsOn: string[]
  createdAt: number
  status: OutboxStatus
  attempts: number
  lastError?: string
  conflict?: { fields: string[]; serverRow: unknown }
}

export type PhotoOutboxStatus = 'pending' | 'failed'

/** A compressed photo waiting to upload (alc-xs2's sibling, the photo queue). */
export interface PhotoOutboxItem {
  photoId: string
  userId: string
  jobId?: string
  customerId?: string
  status: PhotoOutboxStatus
  path: string
  photoType: string
  blob: Blob
  size: number
  createdAt: number
  lastError?: string
}

class AppDatabase extends Dexie {
  queryCache!: Table<QueryCacheRow, string>
  meta!: Table<MetaRow, string>
  outbox!: Table<OutboxItem, number>
  photoOutbox!: Table<PhotoOutboxItem, string>

  constructor() {
    super('AaronsLawnCare')
    // Version 1 had one store that nothing ever wrote to. Dexie deletes any store a newer version no
    // longer lists, so a phone on version 1 loses it on upgrade (offlineDb.test.ts).
    this.version(2).stores({
      queryCache: 'key',
      meta: 'key',
      outbox: '++seq, &mutationId, userId, entityKey, status',
      photoOutbox: '&photoId, userId, jobId, status',
    })
  }
}

export const db = new AppDatabase()

/** Changes and photos waiting to be sent; the offline banner shows this. */
export async function getPendingCount(): Promise<number> {
  const [rows, photos] = await Promise.all([
    db.outbox.where('status').equals('pending').count(),
    db.photoOutbox.where('status').equals('pending').count(),
  ])
  return rows + photos
}
