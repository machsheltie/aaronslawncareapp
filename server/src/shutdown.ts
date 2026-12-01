type Closable = { close(cb: () => void): unknown; closeIdleConnections(): void };

// Stops accepting connections, waits for in-flight requests, closes the pool, then exits.
// Gives up and exits 1 after `forceMs`.
export function createShutdown(
  server: Closable,
  db: { end(): Promise<void> },
  exit: (code: number) => void = (code) => process.exit(code),
  forceMs = 10_000,
): () => void {
  // A second SIGTERM/SIGINT (e.g. Ctrl-C twice) must not re-run close() or end() the pool twice.
  let shuttingDown = false;
  return function shutdown(): void {
    if (shuttingDown) return;
    shuttingDown = true;
    const force = setTimeout(() => exit(1), forceMs);
    force.unref();
    server.close(() => {
      db.end().then(
        () => exit(0),
        () => exit(1),
      );
    });
    server.closeIdleConnections();
  };
}
