/**
 * Per-photo signed URL state for photo grids. A photo id maps to its URL once loaded, or to a
 * problem: 'missing' when the server says the file is gone (404: lost in the Supabase pause),
 * or 'failed' for anything temporary (offline, a server or storage hiccup, an image that
 * didn't load). An id that is absent is still loading.
 */
export type PhotoProblem = 'missing' | 'failed'
export type PhotoUrls = Record<string, string | PhotoProblem>

export type PhotoView =
  | { state: 'loading' }
  | { state: 'ready'; url: string }
  | { state: 'unavailable'; reason: PhotoProblem }

export const PHOTO_MISSING_TEXT = 'Photo unavailable — re-upload'
export const PHOTO_FAILED_TEXT = "Couldn't load photo right now"

/** Only a truly missing file asks Aaron to re-upload; a temporary failure must not. */
export function photoProblemText(reason: PhotoProblem): string {
  return reason === 'missing' ? PHOTO_MISSING_TEXT : PHOTO_FAILED_TEXT
}

function isProblem(value: string): value is PhotoProblem {
  return value === 'missing' || value === 'failed'
}

export function photoView(urls: PhotoUrls, id: string): PhotoView {
  if (!Object.prototype.hasOwnProperty.call(urls, id)) return { state: 'loading' }
  const value = urls[id]
  return isProblem(value) ? { state: 'unavailable', reason: value } : { state: 'ready', url: value }
}

/** The URL to open full-size, or null while loading or unavailable. */
export function readyUrl(urls: PhotoUrls, id: string): string | null {
  const view = photoView(urls, id)
  return view.state === 'ready' ? view.url : null
}

/** For an <img> onError: a temporary failure (the file was there when signed). */
export function markLoadFailed(urls: PhotoUrls, id: string): PhotoUrls {
  const value = urls[id]
  return value === 'failed' || value === 'missing' ? urls : { ...urls, [id]: 'failed' }
}

function isNotFound(err: unknown): boolean {
  const e = err as { status?: unknown; code?: unknown } | null
  return !!e && (e.status === 404 || e.code === 'NOT_FOUND')
}

/**
 * Signed URLs for the photos not already resolved in `known`. Temporary failures in `known`
 * are tried again; known-missing files are not. A 404 is recorded as 'missing', any other
 * failure as 'failed', so the grid shows the right placeholder instead of loading forever.
 */
export async function resolvePhotoUrls(
  photos: { id: string; storage_path: string }[],
  known: PhotoUrls,
  getUrl: (storagePath: string) => Promise<string>
): Promise<PhotoUrls> {
  const out: PhotoUrls = {}
  await Promise.all(
    photos
      .filter((p) => !Object.prototype.hasOwnProperty.call(known, p.id) || known[p.id] === 'failed')
      .map(async (p) => {
        try {
          out[p.id] = await getUrl(p.storage_path)
        } catch (err) {
          out[p.id] = isNotFound(err) ? 'missing' : 'failed'
        }
      })
  )
  return out
}
