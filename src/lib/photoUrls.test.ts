import { describe, it, expect, vi } from 'vitest'
import { photoView, readyUrl, markUnavailable, resolvePhotoUrls, type PhotoUrls } from '@/lib/photoUrls'

describe('photo URL state', () => {
  it('an id with no entry is loading; a URL is ready; null is unavailable', () => {
    const urls: PhotoUrls = { a: 'https://x/a.jpg', b: null }
    expect(photoView(urls, 'a')).toEqual({ state: 'ready', url: 'https://x/a.jpg' })
    expect(photoView(urls, 'b')).toEqual({ state: 'unavailable' })
    expect(photoView(urls, 'c')).toEqual({ state: 'loading' })
    expect(photoView(urls, 'toString')).toEqual({ state: 'loading' })
    expect(readyUrl(urls, 'a')).toBe('https://x/a.jpg')
    expect(readyUrl(urls, 'b')).toBeNull()
    expect(readyUrl(urls, 'c')).toBeNull()
  })

  it('markUnavailable (an <img> load error) turns a ready photo into unavailable', () => {
    const urls: PhotoUrls = { a: 'https://x/a.jpg' }
    const next = markUnavailable(urls, 'a')
    expect(photoView(next, 'a')).toEqual({ state: 'unavailable' })
    expect(urls.a).toBe('https://x/a.jpg') // not mutated
    expect(markUnavailable(next, 'a')).toBe(next) // no change, same object
  })

  it('resolvePhotoUrls signs only unknown photos and records a failed sign as unavailable', async () => {
    const getUrl = vi.fn(async (path: string) => {
      if (path.startsWith('lost/')) throw new Error('Not found')
      return `https://x/${path}`
    })
    const photos = [
      { id: 'a', storage_path: 'job/a.jpg' },
      { id: 'b', storage_path: 'lost/b.jpg' },
      { id: 'c', storage_path: 'job/c.jpg' }
    ]
    const got = await resolvePhotoUrls(photos, { c: 'https://x/old-c' }, getUrl)
    expect(got).toEqual({ a: 'https://x/job/a.jpg', b: null })
    expect(getUrl.mock.calls.map((c) => c[0])).toEqual(['job/a.jpg', 'lost/b.jpg'])
    expect(photoView(got, 'b')).toEqual({ state: 'unavailable' })
  })
})
