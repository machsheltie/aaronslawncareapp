const SAFE_EXT = /^[a-z0-9]{1,5}$/

/**
 * A storage-safe extension for an upload: the file name's own extension, lower-cased, when it
 * is 1-5 letters/digits; otherwise 'jpg'. Keeps upload paths inside the server's path rule.
 */
export function safeFileExt(fileName: string): string {
  const dot = fileName.lastIndexOf('.')
  if (dot < 0) return 'jpg'
  const ext = fileName.slice(dot + 1).toLowerCase()
  return SAFE_EXT.test(ext) ? ext : 'jpg'
}
