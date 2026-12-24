import assert from "node:assert/strict";
import test from "node:test";
import { createRouteGuard, teardownRouteGuard } from "../../browser/support/routeGuard.ts";

type MockRoute = {
  fetch: () => Promise<unknown>;
  fulfill: (options: unknown) => Promise<void>;
};

test("route guard suppresses request context disposal after intentional stop", async () => {
  let rejectFetch!: (reason?: unknown) => void;
  const guard = createRouteGuard<MockRoute>(async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response });
  });
  const pending = guard.handler({
    fetch: () => new Promise((_, reject) => { rejectFetch = reject; }),
    fulfill: async () => {},
  });
  assert.ok(pending);
  guard.stop();
  rejectFetch(new Error("route.fetch: Request context disposed."));
  await pending;
  assert.deepEqual(await guard.settled(), []);
});

test("route guard suppresses closed context errors from fulfillment after stop", async () => {
  let resolveFetch!: (value: unknown) => void;
  const guard = createRouteGuard<MockRoute>(async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response });
  });
  const pending = guard.handler({
    fetch: () => new Promise((resolve) => { resolveFetch = resolve; }),
    fulfill: async () => { throw new Error("Target page, context or browser has been closed"); },
  });
  assert.ok(pending);
  guard.stop();
  resolveFetch({});
  await pending;
  assert.deepEqual(await guard.settled(), []);
});

test("route guard exposes request context disposal before teardown starts", async () => {
  let rejectFetch!: (reason?: unknown) => void;
  const guard = createRouteGuard<MockRoute>(async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response });
  });
  const pending = guard.handler({
    fetch: () => new Promise((_, reject) => { rejectFetch = reject; }),
    fulfill: async () => {},
  });
  assert.ok(pending);
  rejectFetch(new Error("route.fetch: Request context disposed."));
  await pending;
  const failures = await guard.settled();
  assert.equal(failures.length, 1);
  assert.match((failures[0] as Error).message, /Request context disposed/);
});

test("route guard exposes ordinary route errors before teardown starts", async () => {
  const guard = createRouteGuard<MockRoute>(async () => {
    throw new Error("route.fetch: backend unavailable");
  });
  const pending = guard.handler({ fetch: async () => ({}), fulfill: async () => {} });
  assert.ok(pending);
  await pending;
  const failures = await guard.settled();
  assert.equal(failures.length, 1);
  assert.match((failures[0] as Error).message, /backend unavailable/);
});

test("route guard exposes ordinary failures that finish after stop", async () => {
  let rejectFetch!: (reason?: unknown) => void;
  const guard = createRouteGuard<MockRoute>(async (route) => {
    await route.fetch();
  });
  const pending = guard.handler({
    fetch: () => new Promise((_, reject) => { rejectFetch = reject; }),
    fulfill: async () => {},
  });
  assert.ok(pending);
  guard.stop();
  const settled = guard.settled();
  rejectFetch(new Error("route.fetch: JSON parse failed"));
  const failures = await settled;
  assert.equal(failures.length, 1);
  assert.match((failures[0] as Error).message, /JSON parse failed/);
});

test("route guard drops new route calls after stop", async () => {
  let calls = 0;
  const guard = createRouteGuard<MockRoute>(async () => {
    calls += 1;
  });
  guard.stop();
  assert.equal(guard.handler({ fetch: async () => ({}), fulfill: async () => {} }), undefined);
  await guard.settled();
  assert.equal(calls, 0);
});

test("teardown stops and unroutes before closing and suppresses expected disposal", async () => {
  let rejectFetch!: (reason?: unknown) => void;
  const guard = createRouteGuard<MockRoute>(async (route) => {
    await route.fetch();
  });
  const pending = guard.handler({
    fetch: () => new Promise((_, reject) => { rejectFetch = reject; }),
    fulfill: async () => {},
  });
  assert.ok(pending);
  const pattern = /\/api\/model-configs$/;
  const calls: string[] = [];
  await teardownRouteGuard({
    page: {
      unroute: async (actualPattern, handler) => {
        assert.equal(actualPattern, pattern);
        assert.equal(handler, guard.handler);
        assert.equal(guard.isStopped(), true);
        calls.push("unroute");
      },
    },
    pattern,
    guard,
    close: async () => {
      calls.push("close");
      rejectFetch(new Error("route.fetch: Request context disposed."));
    },
  });
  assert.deepEqual(calls, ["unroute", "close"]);
});

test("teardown reports delayed ordinary route failures after cleanup", async () => {
  let rejectFetch!: (reason?: unknown) => void;
  const guard = createRouteGuard<MockRoute>(async (route) => {
    await route.fetch();
  });
  const pending = guard.handler({
    fetch: () => new Promise((_, reject) => { rejectFetch = reject; }),
    fulfill: async () => {},
  });
  assert.ok(pending);
  const calls: string[] = [];
  await assert.rejects(
    teardownRouteGuard({
      page: { unroute: async () => { calls.push("unroute"); } },
      pattern: /\/api\/model-configs$/,
      guard,
      close: async () => {
        calls.push("close");
        rejectFetch(new Error("route.fetch: delayed backend failure"));
      },
    }),
    /delayed backend failure/,
  );
  assert.deepEqual(calls, ["unroute", "close"]);
});

test("teardown continues closing and reports unroute errors", async () => {
  const guard = createRouteGuard<MockRoute>(async () => {});
  let closed = false;
  await assert.rejects(
    teardownRouteGuard({
      page: { unroute: async () => { throw new Error("unroute failed"); } },
      pattern: /\/api\/model-configs$/,
      guard,
      close: async () => { closed = true; },
    }),
    /unroute failed/,
  );
  assert.equal(closed, true);
});
