import { describe, it, expect } from 'vitest'
import { safeFileExt } from '@/lib/fileExt'

describe('safeFileExt', () => {
  it('keeps a short alphanumeric extension, lower-cased', () => {
    expect(safeFileExt('photo.jpg')).toBe('jpg')
    expect(safeFileExt('IMG_0001.JPEG')).toBe('jpeg')
    expect(safeFileExt('scan.final.PNG')).toBe('png')
    expect(safeFileExt('clip.mp4')).toBe('mp4')
  })

  it('falls back to jpg for no, empty, long or odd extensions', () => {
    for (const name of ['photo', '', 'photo.', '.', 'a.b c', 'a.jp g', 'a.heic?x', 'a.toolong', 'a.j/pg', 'a.%2F', 'a.é']) {
      expect(safeFileExt(name)).toBe('jpg')
    }
  })
})
