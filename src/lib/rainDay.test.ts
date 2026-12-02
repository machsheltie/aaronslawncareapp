import { describe, it, expect } from 'vitest'
import { moveJobsToDate, type RainDayApi } from './rainDay'

// A fake api: select returns the given jobs; update(...).eq('id', id) fails for ids in `failIds`.
function fakeApi(jobs: { id: string; scheduled_date: string; original_date: string | null }[], failIds: string[] = [], selectError: Error | null = null) {
  const updated: string[] = []
  const api: RainDayApi = {
    from: () => {
      const q: any = {
        select: () => q,
        update: () => { q.isUpdate = true; return q },
        eq: (col: string, value: unknown) => {
          if (q.isUpdate && col === 'id') {
            const id = value as string
            if (failIds.includes(id)) return Promise.resolve({ data: null, error: new Error('network') })
            updated.push(id)
            return Promise.resolve({ data: null, error: null })
          }
          return q
        },
        is: () => q,
        in: (_col: string, ids: string[]) => { q.ids = ids; return q },
        then: (resolve: (v: unknown) => void) => resolve({ data: selectError ? null : jobs.filter((j) => !q.ids || q.ids.includes(j.id)), error: selectError }),
      }
      return q
    },
  }
  return { api, updated }
}

const eight = Array.from({ length: 8 }, (_, i) => ({ id: `j${i + 1}`, scheduled_date: '2026-12-02', original_date: null }))

describe('moveJobsToDate', () => {
  it('reports which jobs moved and which failed when 3 of 8 updates error', async () => {
    const { api } = fakeApi(eight, ['j2', 'j5', 'j7'])
    const result = await moveJobsToDate(api, '2026-12-02', '2026-12-04')
    expect(result.moved).toHaveLength(5)
    expect(result.failed).toHaveLength(3)
    expect([...result.failed].sort()).toEqual(['j2', 'j5', 'j7'])
  })

  it('has no failures when every update succeeds', async () => {
    const { api } = fakeApi(eight)
    const result = await moveJobsToDate(api, '2026-12-02', '2026-12-04')
    expect(result.moved).toHaveLength(8)
    expect(result.failed).toEqual([])
  })

  it('rejects with the error when the initial select fails', async () => {
    const boom = new Error('select failed')
    const { api } = fakeApi(eight, [], boom)
    await expect(moveJobsToDate(api, '2026-12-02', '2026-12-04')).rejects.toBe(boom)
  })

  it('with jobIds, only moves those jobs', async () => {
    const { api, updated } = fakeApi(eight)
    const result = await moveJobsToDate(api, '2026-12-02', '2026-12-04', ['j2', 'j5'])
    expect(updated.sort()).toEqual(['j2', 'j5'])
    expect(result.moved.sort()).toEqual(['j2', 'j5'])
  })
})
