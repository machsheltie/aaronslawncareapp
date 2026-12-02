import { describe, it, expect, vi } from 'vitest'
import {
  photoView,
  readyUrl,
  markLoadFailed,
  resolvePhotoUrls,
  photoProblemText,
  PHOTO_MISSING_TEXT,
  PHOTO_FAILED_TEXT,
  type PhotoUrls
} from '@/lib/photoUrls'
import { ApiError } from '@/lib/api'

describe('photo URL state', () => {
  it('no entry is loading; a URL is ready; a problem is unavailable with its reason', () => {
    const urls: PhotoUrls = { a: 'https://x/a.jpg', b: 'missing', d: 'failed' }
    expect(photoView(urls, 'a')).toEqual({ state: 'ready', url: 'https://x/a.jpg' })
    expect(photoView(urls, 'b')).toEqual({ state: 'unavailable', reason: 'missing' })
    expect(photoView(urls, 'd')).toEqual({ state: 'unavailable', reason: 'failed' })
    expect(photoView(urls, 'c')).toEqual({ state: 'loading' })
    expect(photoView(urls, 'toString')).toEqual({ state: 'loading' })
    expect(readyUrl(urls, 'a')).toBe('https://x/a.jpg')
    expect(readyUrl(urls, 'b')).toBeNull()
    expect(readyUrl(urls, 'c')).toBeNull()
  })

  it('only a truly missing file asks for a re-upload', () => {
    expect(photoProblemText('missing')).toBe(PHOTO_MISSING_TEXT)
    expect(PHOTO_MISSING_TEXT).toMatch(/re-upload/)
    expect(photoProblemText('failed')).toBe(PHOTO_FAILED_TEXT)
    expect(PHOTO_FAILED_TEXT).not.toMatch(/re-upload/i)
  })

  it('markLoadFailed (an <img> load error) is a temporary failure, never "missing"', () => {
    const urls: PhotoUrls = { a: 'https://x/a.jpg' }
    const next = markLoadFailed(urls, 'a')
    expect(photoView(next, 'a')).toEqual({ state: 'unavailable', reason: 'failed' })
    expect(urls.a).toBe('https://x/a.jpg') // not mutated
    expect(markLoadFailed(next, 'a')).toBe(next) // no change, same object
    const missing: PhotoUrls = { b: 'missing' }
    expect(markLoadFailed(missing, 'b')).toBe(missing) // a known-missing file stays missing
  })

  it('resolvePhotoUrls: a 404 is missing, any other failure is temporary', async () => {
    const getUrl = vi.fn(async (path: string) => {
      if (path.startsWith('lost/')) throw new ApiError('Not found', 'NOT_FOUND', 404)
      if (path.startsWith('flaky/')) throw new TypeError('Failed to fetch')
      if (path.startsWith('busy/')) throw new ApiError('Storage error', 'STORAGE_ERROR', 502)
      return `https://x/${path}`
    })
    const photos = [
      { id: 'a', storage_path: 'job/a.jpg' },
      { id: 'b', storage_path: 'lost/b.jpg' },
      { id: 'c', storage_path: 'job/c.jpg' },
      { id: 'd', storage_path: 'flaky/d.jpg' },
      { id: 'e', storage_path: 'busy/e.jpg' }
    ]
    const got = await resolvePhotoUrls(photos, { c: 'https://x/old-c' }, getUrl)
    expect(got).toEqual({ a: 'https://x/job/a.jpg', b: 'missing', d: 'failed', e: 'failed' })
    expect(getUrl.mock.calls.map((c) => c[0])).toEqual(['job/a.jpg', 'lost/b.jpg', 'flaky/d.jpg', 'busy/e.jpg'])
  })

  it('resolvePhotoUrls retries temporary failures but not missing files', async () => {
    const getUrl = vi.fn(async (path: string) => `https://x/${path}`)
    const photos = [
      { id: 'a', storage_path: 'job/a.jpg' },
      { id: 'b', storage_path: 'job/b.jpg' }
    ]
    const got = await resolvePhotoUrls(photos, { a: 'failed', b: 'missing' }, getUrl)
    expect(got).toEqual({ a: 'https://x/job/a.jpg' })
    expect(getUrl.mock.calls.map((c) => c[0])).toEqual(['job/a.jpg'])
  })
})
