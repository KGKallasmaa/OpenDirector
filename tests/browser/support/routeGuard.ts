const disposed = /Request context disposed|Target (?:page|context|browser)[\s\S]*(?:closed|disposed)|Browser has been closed/i;

function isDisposed(error: unknown) {
  return disposed.test(error instanceof Error ? error.message : String(error));
}

export function createRouteGuard<Route>(handler: (route: Route) => Promise<void>) {
  let stopped = false;
  const pending = new Set<Promise<void>>();
  const run = (route: Route) => {
    if (stopped) return;
    const task = (async () => {
      try {
        await handler(route);
      } catch (error) {
        if (stopped || isDisposed(error)) return;
        throw error;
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
    settled: () => Promise.allSettled([...pending]),
    isStopped: () => stopped,
  };
}
