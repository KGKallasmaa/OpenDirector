import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const runner = fileURLToPath(new URL("../../../scripts/run-browser-suite.mjs", import.meta.url));
const run = (args: string[], cwd?: string) =>
  spawnSync(process.execPath, [runner, ...args], { cwd, encoding: "utf8", timeout: 10_000 });

function list(args: string[]) {
  const result = run([...args, "--list"]);
  assert.equal(result.status, 0, result.stderr);
  return (JSON.parse(result.stdout) as { script: string; scenario?: string }[])
    .map(({ script, scenario }) => scenario ? `${script}#${scenario}` : script);
}

test("browser shards cover the lane exactly once and preserve order within each shard", () => {
  for (const args of [[], ["--lane", "extended"]]) {
    const complete = list(args);
    assert.equal(new Set(complete).size, complete.length);
    const count = args.length ? 4 : 6;
    const shards = Array.from({ length: count }, (_, index) =>
      list([...args, "--shard", `${index + 1}/${count}`]),
    );
    assert.deepEqual(shards.flat().sort(), [...complete].sort());
    for (const shard of shards) {
      const members = new Set(shard);
      assert.deepEqual(shard, complete.filter((script) => members.has(script)));
    }
  }
  for (const shard of ["0/3", "4/3", "1/0", "nope"]) {
    assert.equal(run(["--shard", shard, "--list"]).status, 2, shard);
  }
});

test("browser shard reports a failed workflow and continues to the end", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "opendirector-browser-runner-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const shard = ["--shard", "1/16"];
  const scripts = list(shard);
  assert.ok(scripts.length > 1);
  for (const [index, script] of scripts.entries()) {
    const file = join(cwd, script);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, index === 0 ? 'console.error("expected failure"); process.exitCode = 1;' : "");
  }
  const result = run([...shard, "--logs", "logs", "--report", "results.txt"], cwd);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /expected failure/);
  const entries = readFileSync(join(cwd, "results.txt"), "utf8").trimEnd().split("\n");
  assert.equal(entries.length, scripts.length);
  assert.match(entries[0]!, /^fail /);
  assert.ok(entries.slice(1).every((entry) => entry.startsWith("pass ")));
});

test("browser manifest rejects repeating a registered workflow", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "opendirector-browser-manifest-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const file of [
    "tests/browser/example.mjs",
    "scripts/run-browser-suite.mjs",
    ".github/workflows/release-checks.yml",
  ]) {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), "");
  }
  const checker = fileURLToPath(new URL("../../../scripts/check-browser-manifest.mjs", import.meta.url));
  const workflow = { file: "example.mjs", lanes: ["extended"] };
  for (const copies of [1, 2, 3]) {
    const scripts = Array(copies).fill(workflow);
    writeFileSync(join(cwd, "tests/browser/manifest.json"), JSON.stringify({ scripts }));
    const result = spawnSync(process.execPath, [checker], { cwd, encoding: "utf8", timeout: 10_000 });
    assert.equal(result.status, copies === 1 ? 0 : 1, result.stderr);
    if (copies > 1) assert.match(result.stderr, /example\.mjs is registered more than once/);
  }
});

test("named browser scenarios must be registered exactly once and run in separate logs", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "opendirector-browser-cases-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const dir of ["scripts", "tests/browser", ".github/workflows"]) {
    mkdirSync(join(cwd, dir), { recursive: true });
  }
  writeFileSync(join(cwd, "scripts/run-browser-suite.mjs"), "");
  writeFileSync(join(cwd, ".github/workflows/release-checks.yml"), "");
  const checker = join(dirname(runner), "check-browser-manifest.mjs");
  const file = "example.mjs";
  writeFileSync(join(cwd, "tests/browser", file), [
    'import test from "node:test";',
    'test("first_case", () => console.log("first marker"));',
    'test("second_case", () => console.log("second marker"));',
  ].join("\n"));
  function check(...names: string[]) {
    const scripts = names.map((scenario) => ({ file, scenario, lanes: ["extended"] }));
    writeFileSync(join(cwd, "tests/browser/manifest.json"), JSON.stringify({ scripts }));
    return spawnSync(process.execPath, [checker], { cwd, encoding: "utf8", timeout: 10_000 });
  }
  for (const names of [["first_case"], ["first_case", "wrong_case"], ["first_case", "first_case"]]) {
    const result = check(...names);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /example\.mjs/);
  }
  const valid = check("first_case", "second_case");
  assert.equal(valid.status, 0, valid.stderr);
  const localRunner = join(cwd, "scripts/run-browser-suite.mjs");
  copyFileSync(runner, localRunner);
  const result = spawnSync(process.execPath, [
    localRunner, "--lane", "extended", "--logs", "logs", "--report", "report",
  ], { cwd, encoding: "utf8", timeout: 10_000 });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(join(cwd, "report"), "utf8"), "pass first_case.mjs\npass second_case.mjs\n");
  for (const id of ["first", "second"]) {
    const log = readFileSync(join(cwd, "logs", id + "_case.log"), "utf8");
    assert.deepEqual(log.match(/(?:first|second) marker/g), [id + " marker"]);
  }
});
