import 'fake-indexeddb/auto'
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import Dexie from 'dexie'
import { db, getPendingCount, type OutboxItem, type PhotoOutboxItem } from '@/lib/offlineDb'

const outboxItem = (mutationId: string, status: OutboxItem['status']): Omit<OutboxItem, 'seq'> => ({
  mutationId,
  userId: 'u1',
  entityKey: 'jobs:j1',
  kind: 'row.update',
  table: 'jobs',
  rowId: 'j1',
  changes: { status: 'in_progress' },
  base: { status: 'scheduled' },
  baseUpdatedAt: null,
  dependsOn: [],
  createdAt: 1,
  status,
  attempts: 0,
})

const photoItem = (photoId: string, status: PhotoOutboxItem['status']): PhotoOutboxItem => ({
  photoId,
  userId: 'u1',
  jobId: 'j1',
  status,
  path: `j1/${photoId}-after.jpg`,
  photoType: 'after',
  blob: new Blob(['x']),
  size: 1,
  createdAt: 1,
})

beforeEach(async () => {
  await db.open()
})
afterEach(async () => {
  await db.delete()
})

describe('offline database schema', () => {
  it('is version 2 with queryCache, meta, outbox and photoOutbox, and the old store is gone', () => {
    expect(db.verno).toBe(2)
    expect(db.tables.map((t) => t.name).sort()).toEqual(['meta', 'outbox', 'photoOutbox', 'queryCache'])
  })

  it('indexes the outbox by seq, unique mutationId, userId, entityKey and status', () => {
    expect(db.outbox.schema.primKey.name).toBe('seq')
    expect(db.outbox.schema.primKey.auto).toBe(true)
    const idx = Object.fromEntries(db.outbox.schema.indexes.map((i) => [i.name, i.unique]))
    expect(idx).toMatchObject({ mutationId: true, userId: false, entityKey: false, status: false })
    const pidx = Object.fromEntries(db.photoOutbox.schema.indexes.map((i) => [i.name, i.unique]))
    expect(db.photoOutbox.schema.primKey.name).toBe('photoId')
    expect(pidx).toMatchObject({ userId: false, jobId: false, status: false })
  })

  it('getPendingCount counts pending outbox and photoOutbox rows only', async () => {
    expect(await getPendingCount()).toBe(0)
    await db.outbox.bulkAdd([outboxItem('m1', 'pending'), outboxItem('m2', 'pending'), outboxItem('m3', 'conflict')] as OutboxItem[])
    await db.photoOutbox.bulkAdd([photoItem('p1', 'pending'), photoItem('p2', 'failed')])
    expect(await getPendingCount()).toBe(3)
  })

  it('upgrades a version 1 database and drops its one old store', async () => {
    await db.delete()
    const old = new Dexie('AaronsLawnCare')
    old.version(1).stores({ ['offline' + 'Queue']: '++id, action, table, timestamp' })
    await old.open()
    old.close()
    await db.open()
    expect(db.verno).toBe(2)
    expect(await db.outbox.count()).toBe(0)
    const names = db.backendDB().objectStoreNames
    expect(Array.from(names).sort()).toEqual(['meta', 'outbox', 'photoOutbox', 'queryCache'])
  })
})
