/**
 * Per-photo signed URL state for photo grids. A photo id maps to its URL once loaded, or to
 * null when the file is unavailable (the server could not sign it, e.g. the file was lost in
 * the Supabase pause, or the image failed to load). An id that is absent is still loading.
 */
export type PhotoUrls = Record<string, string | null>

export type PhotoView = { state: 'loading' } | { state: 'ready'; url: string } | { state: 'unavailable' }

export const PHOTO_UNAVAILABLE_TEXT = 'Photo unavailable — re-upload'

export function photoView(urls: PhotoUrls, id: string): PhotoView {
  if (!Object.prototype.hasOwnProperty.call(urls, id)) return { state: 'loading' }
  const url = urls[id]
  return url ? { state: 'ready', url } : { state: 'unavailable' }
}

/** The URL to open full-size, or null while loading or unavailable. */
export function readyUrl(urls: PhotoUrls, id: string): string | null {
  const view = photoView(urls, id)
  return view.state === 'ready' ? view.url : null
}

/** For an <img> onError: the photo's file could not be loaded. */
export function markUnavailable(urls: PhotoUrls, id: string): PhotoUrls {
  return urls[id] === null ? urls : { ...urls, [id]: null }
}

/**
 * Signed URLs for the photos not already in `known`. Each one that fails to sign is recorded
 * as null (unavailable), so the grid shows a placeholder instead of loading forever.
 */
export async function resolvePhotoUrls(
  photos: { id: string; storage_path: string }[],
  known: PhotoUrls,
  getUrl: (storagePath: string) => Promise<string>
): Promise<PhotoUrls> {
  const out: PhotoUrls = {}
  await Promise.all(
    photos
      .filter((p) => !Object.prototype.hasOwnProperty.call(known, p.id))
      .map(async (p) => {
        try {
          out[p.id] = await getUrl(p.storage_path)
        } catch {
          out[p.id] = null
        }
      })
  )
  return out
}
