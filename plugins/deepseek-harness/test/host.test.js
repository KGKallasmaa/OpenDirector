import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { Context } from "@deepseek-ai/cordis";
import Loader from "@deepseek-ai/cordis-plugin-loader";
import SystemPrompt from "@deepseek-ai/dsh-system-prompt";
import ToolRuntime from "@deepseek-ai/dsh-tools";
import * as NativeExecutor from "@deepseek-ai/dsh-tool-executor-native";
import { createMessages } from "../src/i18n.js";
import { renderToolResult } from "../src/presentation.js";
import { apply } from "../index.js";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OpenDirectorClient } from "../src/client.js";
import { DEFAULT_BASE_URL, discoverDesktopUrl, resolveConfig } from "../src/config.js";

// Host
test('real DSH Loader and Native executor preserve nullable backend facts, localization, and unload', async () => {
  const projectId = randomUUID()
  const jobId = randomUUID()
  const resultId = randomUUID()
  const specId = randomUUID()
  const asset = { assetId: randomUUID(), revision: 1, fingerprint: `sha256:${'a'.repeat(64)}`, kind: 'image' }
  const snapshot = {
    project: { id: projectId, revision: 1, name: 'Studio' },
    generationSpecs: [{ id: specId, currentResultId: null }],
    jobs: [{ id: jobId, revision: 3, status: 'succeeded', originItemId: null, errorDetails: null,
      cancelRequested: false, remoteCancellation: 'not_requested' }],
    results: [{ id: resultId, specId, jobId, asset }],
  }
  const server = createServer((request, response) => {
    assert.equal(request.headers['x-opendirector-request'], '1')
    response.setHeader('Content-Type', 'application/json')
    if (request.url === `/api/creation/projects/${projectId}`) response.end(JSON.stringify(snapshot))
    else { response.statusCode = 404; response.end('{}') }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  const ctx = new Context()
  try {
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeExecutor)
    await ctx.plugin(Loader)
    await ctx.loader.create({
      id: 'opendirector', name: new URL('../index.js', import.meta.url).href,
      config: { baseUrl, locale: 'en-US' },
    })
    await ctx.loader.await()
    const entry = [...ctx.loader.entries()].find(value => value.options.id === 'opendirector')
    assert.ok(entry)
    const names = () => ctx.tools.schemas().filter(tool => tool.name.startsWith('opendirector_'))
    assert.equal(names().length, 8)
    const generation = names().find(tool => tool.name === 'opendirector_create_generation').parameters
    assert.deepEqual(generation.required, ['projectId', 'operationId', 'kind', 'modelConfigId', 'prompt', 'parameters', 'position'])
    assert.deepEqual(generation.properties.position.required, ['x', 'y'])
    assert.equal(Object.hasOwn(generation.properties.projectId, 'required'), false)
    const cancel = names().find(tool => tool.name === 'opendirector_cancel').parameters
    assert.deepEqual(cancel.required, ['projectId', 'operationId', 'jobId', 'expectedJobRevision'])
    const definition = ctx.tools.definitions().find(tool => tool.name === 'opendirector_create_generation')
    assert.deepEqual(definition.output.schema.required,
      ['projectId', 'canvasUrl', 'operationId', 'receipt', 'specId', 'itemId', 'referenceIds'])
    async function readJob() {
      const batch = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: randomUUID(), name: 'opendirector_job', arguments: JSON.stringify({ projectId, jobId }) }],
        signal: new AbortController().signal,
      })
      const result = batch.results[0].result
      assert.equal(result.isError, false, JSON.stringify(result))
      return result
    }
    const english = await readJob()
    assert.equal(english.value.job.originItemId, null)
    assert.equal(english.value.job.errorDetails, null)
    assert.match(english.content[0].text, /Candidate saved in this project/)
    assert.match(english.content[0].text, /^revision: 3$/m)
    assert.match(english.content[0].text, /cancelRequested: false/)
    assert.match(english.content[0].text, /remoteCancellation: not_requested/)
    assert.ok(english.content[0].text.includes(JSON.stringify(asset)))
    assert.match(english.content[0].text, new RegExp(`/ai-canvas/${projectId}`))
    assert.doesNotMatch(english.content[0].text, /"jobs"|"generationSpecs"|"models"/)
    await entry.update({ disabled: true })
    await ctx.loader.await()
    assert.equal(names().length, 0)
    await entry.update({ config: { baseUrl, locale: 'zh-CN' }, disabled: false })
    await ctx.loader.await()
    assert.equal(names().length, 8)
    const chinese = await readJob()
    assert.match(chinese.content[0].text, /候选已保存到此工程/)
    assert.doesNotMatch(chinese.content[0].text, /Candidate saved|Status:|Project:/)
  } finally {
    await ctx.fiber.dispose()
    await new Promise(resolve => server.close(resolve))
  }
})

test('cancellation summaries distinguish an applied request from a no-op', () => {
  const t = createMessages('en-US')
  const jobId = randomUUID()
  const applied = renderToolResult('cancel', { jobId, receipt: { status: 'applied' } }, t)
  const noop = renderToolResult('cancel', { jobId, receipt: { status: 'noop' } }, t)
  assert.ok(applied.includes(t('summary.cancelRequested')))
  assert.ok(noop.includes(t('status.noop')))
  assert.ok(noop.includes(jobId))
  assert.ok(!noop.includes(t('summary.cancelRequested')))
})

// Media route
test('media route accepts relative URLs, forwards ranges, and ends a stalled body', { timeout: 8000 }, async () => {
  const project = randomUUID()
  const asset = randomUUID()
  const stalled = randomUUID()
  const server = createServer((request, response) => {
    const root = '/api/creation/projects/' + project + '/assets/'
    if (request.url === root + asset + '/content') {
      assert.equal(request.headers.range, 'bytes=0-2')
      response.writeHead(206, { 'Content-Type': 'video/mp4', 'Content-Range': 'bytes 0-2/9',
        'Content-Length': '3', 'Accept-Ranges': 'bytes' })
      response.end('abc')
    } else if (request.url === root + asset + '/thumbnail') {
      response.writeHead(200, { 'Content-Type': 'image/webp' })
      response.end('thumbnail')
    } else if (request.url === root + stalled + '/content') {
      response.writeHead(200, { 'Content-Type': 'video/mp4' })
      response.write('a')
    } else {
      response.writeHead(404).end()
    }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    let route
    apply({
      tools: { register() {} },
      get() { return undefined },
      inject(_services, configure) {
        configure({
          effect(register) { register() },
          connection: { fetch: { register(value) { route = value } } },
        })
      },
    }, { baseUrl: 'http://127.0.0.1:' + server.address().port, requestTimeoutMs: 750 })
    const request = (id, kind, range) => route.fetch({
      url: '/api/opendirector/media?' + new URLSearchParams({ project, asset: id, kind }),
      headers: new Headers(range ? { Range: range } : {}),
    })
    const video = await request(asset, 'video', 'bytes=0-2')
    assert.equal(video.status, 206)
    assert.equal(video.headers.get('content-range'), 'bytes 0-2/9')
    assert.equal(video.headers.get('accept-ranges'), 'bytes')
    assert.equal(video.headers.get('content-type'), 'video/mp4')
    assert.equal(await video.text(), 'abc')
    const thumbnail = await request(asset, 'image')
    assert.equal(thumbnail.headers.get('content-type'), 'image/webp')
    assert.equal(await thumbnail.text(), 'thumbnail')
    assert.equal((await request('invalid-id', 'video')).status, 400)

    const waiting = await request(stalled, 'video')
    assert.equal(waiting.status, 200)
    const reader = waiting.body.getReader()
    assert.equal(new TextDecoder().decode((await reader.read()).value), 'a')
    await assert.rejects(reader.read(), { name: 'AbortError' })
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
})

// Config
test('invalid URL diagnostics retain the field and reason without storing or displaying secrets', () => {
  for (const value of [
    'https://user:private-password@example.invalid',
    'https://example.invalid/?token=private-query-token',
    'https://example.invalid/?',
    'https://example.invalid/#',
    'malformed private-invalid-token',
    'file:///private-scheme-token',
  ]) {
    assert.throws(() => resolveConfig({ baseUrl: value }), error => {
      assert.deepEqual(error.params, { field: 'baseUrl' })
      for (const locale of ['en-US', 'zh-CN']) {
        const message = createMessages(locale)(error.key, error.params)
        assert.match(message, /baseUrl/)
        assert.doesNotMatch(message, /private-|example\.invalid|\{value\}/)
      }
      return true
    })
  }
})

test('discoverDesktopUrl reads a live loopback server.json and ignores stale or foreign entries', () => {
  const root = mkdtempSync(join(tmpdir(), 'od-dsh-discovery-'))
  try {
    const stateDir = join(root, '.opendirector')
    mkdirSync(stateDir, { recursive: true })
    const file = join(stateDir, 'server.json')

    writeFileSync(file, JSON.stringify({
      version: 1,
      mode: 'desktop',
      url: 'http://127.0.0.1:18001',
      port: 18001,
      pid: process.pid,
      workspace: root,
    }))
    assert.equal(discoverDesktopUrl({ paths: [file] }), 'http://127.0.0.1:18001')

    assert.equal(discoverDesktopUrl({ paths: [file], isProcessAlive: () => false }), null)

    writeFileSync(file, JSON.stringify({
      version: 1,
      mode: 'desktop',
      url: 'https://evil.example:18001',
      port: 18001,
      pid: process.pid,
    }))
    assert.equal(discoverDesktopUrl({ paths: [file] }), null)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('auto-discovery follows stepped Desktop ports when baseUrl is omitted and respects explicit baseUrl', async () => {
  let discovered = 'http://127.0.0.1:18001'
  const autoConfig = resolveConfig({ baseUrl: '' }, { discoverUrl: () => discovered })
  assert.equal(autoConfig.autoDiscoverBaseUrl, true)
  assert.equal(autoConfig.baseUrl, 'http://127.0.0.1:18001')

  const calls = []
  const client = new OpenDirectorClient(autoConfig, {
    discoverUrl: () => discovered,
    fetchImpl: async (url) => {
      calls.push(url)
      return new Response(JSON.stringify({ projects: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    },
  })
  await client.listProjects()
  assert.equal(calls[0], 'http://127.0.0.1:18001/api/creation/projects')
  assert.equal(client.canvasUrl('00000000-0000-4000-8000-000000000001'), 'http://127.0.0.1:18001/ai-canvas/00000000-0000-4000-8000-000000000001')

  discovered = 'http://127.0.0.1:18002'
  await client.listProjects()
  assert.equal(calls[1], 'http://127.0.0.1:18002/api/creation/projects')

  discovered = null
  assert.equal(client.baseUrl, DEFAULT_BASE_URL)

  const explicitConfig = resolveConfig({ baseUrl: 'http://127.0.0.1:9000' }, { discoverUrl: () => 'http://127.0.0.1:18001' })
  assert.equal(explicitConfig.autoDiscoverBaseUrl, false)
  assert.equal(explicitConfig.baseUrl, 'http://127.0.0.1:9000')
})
