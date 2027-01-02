/**
 * The bot, the board and the background jobs share one process, so one stray
 * failure must not end all three. A promise rejection nobody handled would
 * (Node's default); here it's logged and the process carries on. An
 * exception thrown outside any handler still ends it after Node logs it —
 * the state is unknown then — and Railway starts it again.
 *
 * Shutting down: Railway sends SIGTERM before it replaces an instance. Each
 * part registers what it must do to stop cleanly (onShutdown): the web server
 * stops taking requests, the job runner stops claiming new runs and lets the
 * current one finish (or gives up its lease), then the database pool closes.
 * Anything still running after SHUTDOWN_GRACE_MS is abandoned; interrupted
 * job runs are recovered by their lease expiring (jobs/runner.ts).
 */
let guarded = false;
const stoppers: Array<{ name: string; stop: () => Promise<void> | void; order: number }> = [];
let stopping: Promise<void> | null = null;

export const isShuttingDown = () => stopping !== null;

/** Run `stop` on SIGTERM/SIGINT. Lower `order` runs first (web 10, jobs 20, pool 90). */
export function onShutdown(name: string, stop: () => Promise<void> | void, order = 50): void {
  stoppers.push({ name, stop, order });
}

export async function shutdown(signal = "shutdown", graceMs = Number(process.env.SHUTDOWN_GRACE_MS) || 20_000): Promise<void> {
  stopping ??= (async () => {
    console.log(`[process] ${signal}: stopping`);
    const timer = new Promise<void>((resolve) => setTimeout(resolve, graceMs).unref());
    for (const s of [...stoppers].sort((a, b) => a.order - b.order)) {
      await Promise.race([
        Promise.resolve().then(s.stop).catch((err) => console.error(`[process] ${s.name} didn't stop cleanly:`, err)),
        timer,
      ]);
    }
  })();
  return stopping;
}

export function guardProcess(): void {
  if (guarded) return;
  guarded = true;
  process.on("unhandledRejection", (reason) => {
    console.error("[process] a promise failed and nothing handled it:", reason);
  });
  for (const sig of ["SIGTERM", "SIGINT"] as const) {
    process.once(sig, () => {
      void shutdown(sig).finally(() => process.exit(0));
    });
  }
}
