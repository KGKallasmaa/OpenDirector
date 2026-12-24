import assert from "node:assert/strict";
import test from "node:test";
import { createRouteGuard } from "../../browser/support/routeGuard.ts";

type MockRoute = {
  fetch: () => Promise<unknown>;
  fulfill: (options: unknown) => Promise<void>;
};

test("route guard ignores request context disposal during teardown", async () => {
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
  await assert.doesNotReject(pending);
  await guard.settled();
});

test("route guard ignores closed context errors from fulfillment", async () => {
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
  await assert.doesNotReject(pending);
  await guard.settled();
});

test("route guard keeps ordinary route errors during the test", async () => {
  const guard = createRouteGuard<MockRoute>(async () => {
    throw new Error("route.fetch: backend unavailable");
  });
  const pending = guard.handler({ fetch: async () => ({}), fulfill: async () => {} });
  assert.ok(pending);
  await assert.rejects(pending, /backend unavailable/);
  await guard.settled();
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
