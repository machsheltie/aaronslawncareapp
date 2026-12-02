/** Remove runtime caches left behind by earlier service workers. Fire and forget. */
export function dropLegacyCaches(
  cachesApi: Pick<CacheStorage, 'delete'> | undefined = globalThis.caches
): void {
  try {
    cachesApi?.delete('supabase-api').catch(() => {})
  } catch {
    // never block startup
  }
}
