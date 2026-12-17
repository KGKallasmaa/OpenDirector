import assert from "node:assert/strict";
import test from "node:test";
import {
  attachMotionRun,
  abortMotionRun,
  cancelMotionExport,
  getMotionRunSnapshot,
  motionRunKey,
  startMotionExport,
} from "../../../apps/web/src/features/motion/motionRunStore.ts";
import { defaultMotionData } from "../../../apps/web/src/features/motion/motionPresets.ts";
import {
  downloadWebMotionRenderBlob,
  runWebMotionRenderJob,
} from "../../../apps/web/src/features/motion/motionGenerate.ts";
import {
  getActiveLocale,
  setActiveLocale,
  translate,
} from "../../../apps/web/src/i18n/messages.ts";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function renderableMotion() {
  const motion = defaultMotionData();
  return {
    ...motion,
    web: {
      ...motion.web!,
      html: '<div data-clip-id="clip" data-track="text">Hello</div>',
    },
  };
}

test("runWebMotionRenderJob times out a running render, cancels once, and cleans up listeners", async () => {
  const originalFetch = globalThis.fetch;
  const previousLocale = getActiveLocale();
  const deletes: string[] = [];
  let polls = 0;
  globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    if (url === "/api/creation/motion/render-jobs" && init.method === "POST") {
      return jsonResponse({ jobId: "job-running", status: "running" });
    }
    if (url === "/api/creation/motion/render-jobs/job-running" && init.method === "DELETE") {
      deletes.push(url);
      return jsonResponse({ ok: true });
    }
    if (url === "/api/creation/motion/render-jobs/job-running") {
      polls += 1;
      return jsonResponse({ jobId: "job-running", status: "running", progress: 0.25 });
    }
    throw new Error(`Unexpected fetch: ${init.method ?? "GET"} ${url}`);
  }) as typeof fetch;
  setActiveLocale("en-US");
  const controller = new AbortController();
  const originalAdd = controller.signal.addEventListener.bind(controller.signal);
  const originalRemove = controller.signal.removeEventListener.bind(controller.signal);
  const abortListeners = new Set<EventListenerOrEventListenerObject>();
  controller.signal.addEventListener = ((type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions) => {
    if (type === "abort") abortListeners.add(listener);
    return originalAdd(type, listener, options);
  }) as typeof controller.signal.addEventListener;
  controller.signal.removeEventListener = ((type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | EventListenerOptions) => {
    if (type === "abort") abortListeners.delete(listener);
    return originalRemove(type, listener, options);
  }) as typeof controller.signal.removeEventListener;
  const safety = setTimeout(() => controller.abort(), 500);
  try {
    await assert.rejects(
      runWebMotionRenderJob(renderableMotion(), {
        projectId: "project-1",
        signal: controller.signal,
        timeoutMs: 60,
        pollIntervalMs: 5,
      }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error.message, translate("en-US", "motion.error.renderTimedOut"));
        return true;
      },
    );
    assert.ok(polls >= 1, "the job should have been polled at least once");
    assert.equal(deletes.length, 1);
    assert.equal(deletes[0], "/api/creation/motion/render-jobs/job-running");
    assert.equal(abortListeners.size, 0, "timeout must remove the external abort listener");
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(deletes.length, 1);
  } finally {
    clearTimeout(safety);
    globalThis.fetch = originalFetch;
    setActiveLocale(previousLocale);
  }
});

test("runWebMotionRenderJob times out a hung status request with a localized error", async () => {
  const originalFetch = globalThis.fetch;
  const previousLocale = getActiveLocale();
  const deletes: string[] = [];
  let polls = 0;
  globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    if (url === "/api/creation/motion/render-jobs" && init.method === "POST") {
      return jsonResponse({ jobId: "job-hung", status: "running" });
    }
    if (url === "/api/creation/motion/render-jobs/job-hung" && init.method === "DELETE") {
      deletes.push(url);
      return jsonResponse({ ok: true });
    }
    if (url === "/api/creation/motion/render-jobs/job-hung") {
      polls += 1;
      return await new Promise<Response>(() => {});
    }
    throw new Error(`Unexpected fetch: ${init.method ?? "GET"} ${url}`);
  }) as typeof fetch;
  setActiveLocale("zh-CN");
  const safety = new Promise<never>((_, reject) => {
    setTimeout(() => reject(new Error("polling did not time out")), 500);
  });
  try {
    await assert.rejects(
      Promise.race([
        runWebMotionRenderJob(renderableMotion(), {
          projectId: "project-1",
          timeoutMs: 40,
          pollIntervalMs: 1,
        }),
        safety,
      ]),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error.message, translate("zh-CN", "motion.error.renderTimedOut"));
        return true;
      },
    );
    assert.equal(polls, 1);
    assert.deepEqual(deletes, ["/api/creation/motion/render-jobs/job-hung"]);
  } finally {
    globalThis.fetch = originalFetch;
    setActiveLocale(previousLocale);
  }
});

test("runWebMotionRenderJob times out a hung start request without cancelling a job", async () => {
  const originalFetch = globalThis.fetch;
  const previousLocale = getActiveLocale();
  const deletes: string[] = [];
  let starts = 0;
  let polls = 0;
  globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    if (url === "/api/creation/motion/render-jobs" && init.method === "POST") {
      starts += 1;
      return await new Promise<Response>(() => {});
    }
    if (url.startsWith("/api/creation/motion/render-jobs")) {
      if (init.method === "DELETE") {
        deletes.push(url);
        return jsonResponse({ ok: true });
      }
      if (init.method === "GET") {
        polls += 1;
        return jsonResponse({ jobId: "unexpected", status: "running" });
      }
    }
    throw new Error(`Unexpected fetch: ${init.method ?? "GET"} ${url}`);
  }) as typeof fetch;
  setActiveLocale("zh-CN");
  const safety = new Promise<never>((_, reject) => {
    setTimeout(() => reject(new Error("render start did not time out")), 500);
  });
  try {
    await assert.rejects(
      Promise.race([
        runWebMotionRenderJob(renderableMotion(), {
          projectId: "project-1",
          timeoutMs: 40,
          pollIntervalMs: 1,
        }),
        safety,
      ]),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error.message, translate("zh-CN", "motion.error.renderStartTimedOut"));
        return true;
      },
    );
    assert.equal(starts, 1);
    assert.equal(polls, 0);
    assert.deepEqual(deletes, []);
  } finally {
    globalThis.fetch = originalFetch;
    setActiveLocale(previousLocale);
  }
});

test("downloadWebMotionRenderBlob requests the render video for its project", async () => {
  const originalFetch = globalThis.fetch;
  const requested: string[] = [];
  let receivedSignal: AbortSignal | null | undefined;
  globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    requested.push(String(input));
    receivedSignal = init.signal;
    return new Response(new Uint8Array([1, 2, 3]), {
      status: 200,
      headers: { "Content-Type": "video/mp4" },
    });
  }) as typeof fetch;
  const controller = new AbortController();
  try {
    const blob = await downloadWebMotionRenderBlob(
      "job id/x",
      "project-a b",
      controller.signal,
    );
    assert.equal(blob.size, 3);
    assert.deepEqual(requested, [
      "/api/creation/motion/render-jobs/job%20id%2Fx/video?projectId=project-a%20b",
    ]);
    assert.equal(receivedSignal, controller.signal);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("startMotionExport resets renderProgress and surfaces the timeout error", async () => {
  const projectId = "project-export-timeout";
  const nodeId = "node-timeout";
  const key = motionRunKey(projectId, nodeId);
  const originalFetch = globalThis.fetch;
  const previousLocale = getActiveLocale();
  const deletes: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    if (url === "/api/creation/motion/render-jobs" && init.method === "POST") {
      return jsonResponse({ jobId: "job-export", status: "running" });
    }
    if (url === "/api/creation/motion/render-jobs/job-export" && init.method === "DELETE") {
      deletes.push(url);
      return jsonResponse({ ok: true });
    }
    if (url === "/api/creation/motion/render-jobs/job-export") {
      return jsonResponse({ jobId: "job-export", status: "running", progress: 0.5 });
    }
    throw new Error(`Unexpected fetch: ${init.method ?? "GET"} ${url}`);
  }) as typeof fetch;
  setActiveLocale("en-US");
  attachMotionRun({ projectId, nodeId, persistedMotion: renderableMotion() });
  const safety = setTimeout(() => cancelMotionExport(key), 500);
  try {
    await startMotionExport(key, "canvas", renderableMotion(), {
      projectId,
      nodeTitle: "Timeout Test",
      t: (messageKey) => translate("en-US", messageKey),
      persistMotion: async () => true,
      prepareRender: async () => async () => true,
      runRenderJobFn: (motion, options) =>
        runWebMotionRenderJob(motion, {
          ...options,
          timeoutMs: 40,
          pollIntervalMs: 2,
        }),
    });
    const snapshot = getMotionRunSnapshot(projectId, nodeId);
    assert.equal(snapshot?.renderProgress, null);
    assert.equal(snapshot?.actionError, translate("en-US", "motion.error.renderTimedOut"));
    assert.equal(deletes.length, 1);
  } finally {
    clearTimeout(safety);
    globalThis.fetch = originalFetch;
    setActiveLocale(previousLocale);
    abortMotionRun(projectId, nodeId);
  }
});
