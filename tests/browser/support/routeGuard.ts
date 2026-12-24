const disposed = /Request context disposed|Target (?:page|context|browser)[\s\S]*(?:closed|disposed)|Browser has been closed/i;

function isDisposed(error: unknown) {
  return disposed.test(error instanceof Error ? error.message : String(error));
}

export function createRouteGuard<Route>(handler: (route: Route) => Promise<void>) {
  let stopped = false;
  const pending = new Set<Promise<void>>();
  const failures: unknown[] = [];
  const run = (route: Route) => {
    if (stopped) return;
    const task = (async () => {
      try {
        await handler(route);
      } catch (error) {
        if (stopped && isDisposed(error)) return;
        failures.push(error);
      }
    })();
    pending.add(task);
    const clear = () => {
      pending.delete(task);
    };
    task.then(clear, clear);
    return task;
  };
  return {
    handler: run,
    stop: () => {
      stopped = true;
    },
    settled: async () => {
      while (pending.size) await Promise.allSettled([...pending]);
      return [...failures];
    },
    isStopped: () => stopped,
  };
}

export type RouteGuard<Route> = ReturnType<typeof createRouteGuard<Route>>;

export async function teardownRouteGuard<Route>({
  page,
  pattern,
  guard,
  unroute,
  close,
}: {
  page?: { unroute: (pattern: unknown, handler: unknown) => Promise<void> } | null;
  pattern?: unknown;
  guard?: RouteGuard<Route> | null;
  unroute?: () => Promise<void>;
  close: () => Promise<void>;
}) {
  const failures: unknown[] = [];
  guard?.stop();
  if (page && guard && pattern !== undefined) {
    try {
      await page.unroute(pattern, guard.handler);
    } catch (error) {
      failures.push(error);
    }
  }
  if (unroute) {
    try {
      await unroute();
    } catch (error) {
      failures.push(error);
    }
  }
  try {
    await close();
  } catch (error) {
    failures.push(error);
  }
  if (guard) failures.push(...(await guard.settled()));
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, "Route teardown failed");
}
