import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { delimiter, dirname, join } from "node:path";
import { mkdtempSync, rmSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { once, EventEmitter } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { execFileSync, type ChildProcess, execFile } from "node:child_process";
import {
  type OwnedProcess,
  executable,
  installedServerEnv,
  pythonExecutable,
  sampleProcessRss,
  sourcePythonPath,
  spawnOwned,
  stopOwned,
} from "../../browser/host.mjs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer } from "vite";

// Browser Host
function line<T>(child: OwnedProcess): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let value = "",
      errors = "";
    child.stderr.on("data", (chunk) => {
      errors += chunk;
    });
    child.stdout.on("data", (chunk) => {
      value += chunk;
      if (value.includes("\n")) resolve(JSON.parse(value.split("\n")[0]));
    });
    child.once("error", reject);
    child.once("exit", () => {
      if (!value.includes("\n"))
        reject(new Error(errors || "No child receipt"));
    });
  });
}

async function assertExited(pid: number) {
  if (process.platform === "win32") {
    const [row] = sampleProcessRss([pid]);
    assert.equal(row.exited, true, JSON.stringify(row));
    assert.equal(row.rssKiB, 0);
    return;
  }

  const deadline = performance.now() + 2_000;
  while (true) {
    try {
      const state = execFileSync("ps", ["-o", "stat=", "-p", String(pid)], {
        encoding: "utf8",
      }).trim();
      if (state.startsWith("Z")) return;
      assert(performance.now() < deadline, `PID ${pid} is still in process state ${state}`);
    } catch (error) {
      if (error instanceof Error && "status" in error && error.status === 1)
        return;
      throw error;
    }
    await delay(20);
  }
}

function createVenv(root: string, python: string, name: string) {
  const venv = join(root, name);
  execFileSync(python, ["-m", "venv", "--without-pip", venv], { timeout: 15000 });
  return join(venv, process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
}

test("Browser Host — pythonExecutable", () => {
  // Python discovery supports PATH-only installs and preserves explicit and venv selection
  {
    const python = pythonExecutable();
    const root = realpathSync(mkdtempSync(join(tmpdir(), "browser Python 中文 ")));
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: dirname(python) };
    delete env.PYTHON;
    for (const key of Object.keys(env))
      if (key.toUpperCase() === "PATH" && key !== "PATH") delete env[key];
    const script = `
    import { pythonExecutable } from ${JSON.stringify(new URL("../../browser/host.mjs", import.meta.url).href)};
    import { execFileSync } from 'node:child_process';
    const python = pythonExecutable();
    const prefix = execFileSync(python, ['-c', 'import sys; print(sys.prefix)'], {encoding:'utf8'}).trim();
    console.log(JSON.stringify({python, prefix}));
  `;
    const discover = (environment: NodeJS.ProcessEnv) => JSON.parse(execFileSync(
      process.execPath, ["--input-type=module", "-e", script],
      { cwd: root, env: environment, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ));
    try {
      const expectedPrefix = execFileSync(python, ["-c", "import sys; print(sys.prefix)"], {encoding:"utf8"}).trim();
      assert.equal(realpathSync(discover(env).prefix), realpathSync(expectedPrefix));
      const venv = join(root, ".venv");
      execFileSync(python, ["-m", "venv", "--without-pip", venv], { timeout: 15000 });
      const local = discover(env);
      assert.equal(local.python, join(venv, process.platform === "win32" ? "Scripts/python.exe" : "bin/python"));
      assert.equal(realpathSync(local.prefix), realpathSync(venv));
      assert.equal(discover({ ...env, PYTHON: python }).python, python);
      assert.throws(() => discover({ ...env, PYTHON: join(root, "missing-python") }), /executable unavailable/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  // source search path uses native separators and executable lookup retains a venv spelling
  {
    const entries = sourcePythonPath("tests").split(delimiter);
    assert.equal(entries.length, 3);
    assert(entries.every((entry) => entry.includes(dirname(process.cwd()))));
    assert.equal(executable("node"), process.execPath);
    assert.equal(executable(pythonExecutable()), pythonExecutable());
  }
  // installed server env removes source imports, ambient Node PATH and agent credentials
  {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "browser installed env ")));
    try {
      const hostPython = createVenv(root, pythonExecutable(), "host");
      writeFileSync(
        join(dirname(hostPython), process.platform === "win32" ? "node.exe" : "node"),
        "",
        { mode: 0o755 },
      );
      const python = createVenv(root, hostPython, "probe");
      const env = installedServerEnv(python, "isolated-root", {
        ...process.env,
        PythonPath: "untrusted-source",
        PYTHONHOME: "foreign-home",
        OPENDIRECTOR_AGENT_TOKEN: "fixture-token",
        OPENDIRECTOR_AGENT_SOCKET: "fixture-socket",
        PATH: dirname(process.execPath),
      });
      assert(
        !Object.keys(env).some((key) =>
          ["PYTHONPATH", "PYTHONHOME"].includes(key.toUpperCase()),
        ),
      );
      assert(
        !Object.keys(env).some((key) => key.startsWith("OPENDIRECTOR_AGENT_")),
      );
      const probe = execFileSync(
        python,
        ["-c", "import json,shutil; print(json.dumps(shutil.which('node')))"],
        { env, encoding: "utf8" },
      );
      assert.equal(JSON.parse(probe), null);
      if (process.platform === "win32") {
        const shell = execFileSync(
          python,
          ["-c", "import shutil; assert shutil.which('powershell.exe')"],
          { env, encoding: "utf8" },
        );
        assert.equal(shell, "");
      }
      assert.equal(env.OPENDIRECTOR_ROOT, "isolated-root");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test(
  "owned native launch preserves spaced Unicode arguments and the real exit status",
  { timeout: 15000 },
  async () => {
    const arguments_ = [
      "中文 𠮷 path with spaces",
      'literal "quotes" & symbols',
    ];
    const child = spawnOwned(
      pythonExecutable(),
      [
        "-c",
        "import json,sys; print(json.dumps(sys.argv[1:]),flush=True); raise SystemExit(17)",
        ...arguments_,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    const ended = once(child, "close");
    assert.deepEqual(await line<string[]>(child), arguments_);
    assert.equal((await ended)[0], 17);
    await stopOwned(child);
  },
);

test(
  "cleanup terminates the owned tree, keeps an unrelated owned sentinel, and is repeatable",
  { timeout: 20000 },
  async () => {
    const script =
      "import json,os,subprocess,sys,time; " +
      "child=subprocess.Popen([sys.executable,'-c','import time; time.sleep(60)']); " +
      "print(json.dumps({'root':os.getpid(),'descendant':child.pid}),flush=True); time.sleep(60)";
    const sentinel = spawnOwned(
      pythonExecutable(),
      [
        "-c",
        "import json,os,time; print(json.dumps(os.getpid()),flush=True); time.sleep(60)",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    const child = spawnOwned(pythonExecutable(), ["-c", script], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    try {
      const [sentinelPid, receipt] = await Promise.all([
        line<number>(sentinel),
        line<{ root: number; descendant: number }>(child),
      ]);
      assert(
        sampleProcessRss([receipt.root, receipt.descendant]).every(
          (row) => row.rssKiB > 0,
        ),
      );
      await stopOwned(child);
      await stopOwned(child);
      await assertExited(receipt.root);
      await assertExited(receipt.descendant);
      assert(sampleProcessRss([sentinelPid])[0].rssKiB > 0);
      assert.equal(sentinel.exitCode, null);
    } finally {
      await stopOwned(child);
      await stopOwned(sentinel);
    }
  },
);

test(
  "cleanup owns descendants even after the launched root exits",
  { timeout: 15000 },
  async () => {
    const child = spawnOwned(
      pythonExecutable(),
      [
        "-c",
        "import json,subprocess,sys; " +
          "child=subprocess.Popen([sys.executable,'-c','import time; time.sleep(60)']); print(json.dumps(child.pid),flush=True)",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    try {
      const pid = await line<number>(child);
      await new Promise((resolve) => setTimeout(resolve, 100));
      await stopOwned(child);
      await assertExited(pid);
    } finally {
      await stopOwned(child);
    }
  },
);

test("cleanup refuses foreign process objects and memory sampling rejects invalid PID lists", async () => {
  await assert.rejects(
    stopOwned({ pid: process.pid } as ChildProcess),
    /not created by spawnOwned/,
  );
  for (const ids of [[], [-1], [1.5], Array(129).fill(process.pid)])
    assert.throws(() => sampleProcessRss(ids), /bounded positive/);
  const [row] = sampleProcessRss([process.pid]);
  assert.equal(row.pid, process.pid);
  assert(row.rssKiB > 0);
});

// Browser Fixtures
const run = promisify(execFile);
const health = {
  isolated: true, root: "/fixture-projects", assistantFixture: true,
  httpGenerationFixture: true,
};

async function check(apiHealth: object, webHealth = apiHealth, lane = "extendedHttpFixture") {
  const servers = [apiHealth, webHealth].map((body) => createServer((request, response) => {
    assert.equal(request.url, "/api/creation-test-health");
    assert.equal(request.headers["x-opendirector-request"], "1");
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify(body));
  }));
  try {
    for (const server of servers) {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
    }
    const urls = servers.map((server) => `http://127.0.0.1:${(server.address() as { port: number }).port}`);
    return await run(process.execPath, ["scripts/check-browser-manifest.mjs", "--lane", lane], {
      env: { ...process.env, CREATION_API_URL: urls[0], CREATION_WEB_URL: urls[1] },
      timeout: 15000,
    });
  } finally {
    await Promise.all(servers.map((server) => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    })));
  }
}

test("Browser Fixtures — check", async () => {
  // HTTP browser lane checks both required fixture flags
  {
    await assert.rejects(check({ ...health, httpGenerationFixture: false }), /httpGenerationFixture/);
    await assert.rejects(check({ ...health, assistantFixture: false }), /assistantFixture/);
    await check(health);
  }
  // browser proxy must reach the same isolated API as direct requests
  {
    await assert.rejects(check(health, { ...health, root: "/other-projects" }), /same fixture/);
    await assert.rejects(check(health, { ...health, httpGenerationFixture: false }), /httpGenerationFixture/);
    await assert.rejects(check({ ...health, isolated: false }), /isolated/);
  }
  // existing fixture lane keeps the generic provider
  {
    await assert.rejects(check(health, health, "extendedFixture"), /httpGenerationFixture/);
    const generic = { ...health, httpGenerationFixture: false };
    await check(generic, generic, "extendedFixture");
  }
  // a mistyped lane does not silently skip startup validation
  {
    await assert.rejects(check(health, health, "extendedHttpFixure"), /Unknown fixture lane/);
  }
});

// Vite Test Fixture Html
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

function dispatch(
  middlewares: { handle: (req: IncomingMessage, res: ServerResponse, next: (err?: unknown) => void) => void },
  url: string,
): Promise<{ statusCode: number; headers: Record<string, string>; body: string; error?: unknown }> {
  return new Promise((resolve) => {
    const req = Object.assign(new EventEmitter(), {
      url,
      originalUrl: url,
      method: "GET",
      headers: { accept: "text/html", host: "127.0.0.1:5173" },
    });
    const headers: Record<string, string> = {};
    let body = "";
    let settled = false;
    const finish = (error?: unknown) => {
      if (settled) return;
      settled = true;
      resolve({ statusCode: res.statusCode, headers, body, error });
    };
    const res = Object.assign(new EventEmitter(), {
      statusCode: 200,
      writableEnded: false,
      setHeader(name: string, value: string | string[]) {
        headers[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
      },
      getHeader(name: string) {
        return headers[name.toLowerCase()];
      },
      writeHead(code: number, extra?: Record<string, string>) {
        res.statusCode = code;
        if (extra) {
          for (const [k, v] of Object.entries(extra)) res.setHeader(k, v);
        }
        return res;
      },
      write(chunk: string | Buffer) {
        body += chunk.toString();
        return true;
      },
      end(chunk?: string | Buffer) {
        if (chunk !== undefined) body += chunk.toString();
        res.writableEnded = true;
        finish();
        return res;
      },
    });
    middlewares.handle(req as unknown as IncomingMessage, res as unknown as ServerResponse, (err) => finish(err));
  });
}

test("Vite dev server serves existing test fixture HTML with React preamble and returns 404 when missing", async () => {
  const server = await createViteServer({
    configFile: path.join(REPO_ROOT, "vite.config.ts"),
    server: { middlewareMode: true, watch: null },
    appType: "spa",
    logLevel: "silent",
  });
  try {
    const existing = await dispatch(server.middlewares, "/tests/browser/assistant_activity.html");
    assert.equal(existing.error, undefined);
    assert.equal(existing.statusCode, 200);
    assert.match(existing.headers["content-type"] ?? "", /text\/html/);
    assert.match(existing.body, /@react-refresh/);
    assert.match(existing.body, /assistant_activity_fixture\.tsx/);

    const missing = await dispatch(server.middlewares, "/tests/browser/nonexistent-fixture.html");
    assert.equal(missing.error, undefined);
    assert.equal(missing.statusCode, 404);
    assert.equal(missing.body, "Not Found");
  } finally {
    await server.close();
  }
});
