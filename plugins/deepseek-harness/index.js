import { randomUUID } from 'node:crypto'
import { status, change, connectionInfo, listProjects, searchProjects } from './runtime.js'

export function apply(ctx) {
  const nonce = randomUUID()
  ctx.inject(['connection'], (scope) => {
    scope.effect(
      () =>
        scope.connection.fetch.register({
          path: '/api/dsh-opendirector/target',
          methods: ['GET', 'POST'],
          requestBody: 'buffered',
          async fetch(request) {
            const reply = (data, code = 200) =>
              Response.json(data, { status: code, headers: { 'Cache-Control': 'no-store' } })
            try {
              if (request.method === 'POST') {
                if (request.headers.get('x-od-connector') !== nonce) return reply({ error: 'denied' }, 403)
                const { action, input, revision } = await request.json()
                if (action === 'listProjects')
                  return reply({ projects: await listProjects(input, request.signal) })
                await change(action, input, revision)
              }
              return reply({ ...(await status(new URL(request.url).searchParams.has('refresh'))), nonce })
            } catch (e) {
              return reply(
                {
                  error: [
                    'offline',
                    'busy',
                    'workspaceBusy',
                    'changed',
                    'mediaSetupFailed',
                    'uvSetupFailed',
                    'missingUv',
                    'missingFfmpeg',
                    'missingFfprobe',
                    'runtimeFailed',
                    'downloadFailed',
                    'runtimeInvalid',
                    'serviceExited',
                    'startTimeout',
                    'startFailed',
                    'stopFailed',
                    'installFailed',
                    'uninstallFailed',
                    'upgradeFailed',
                    'desktopInstallFailed',
                    'desktopStartFailed',
                    'desktopPermission',
                    'desktopVerify',
                    'desktopCancelled',
                    'desktopManualStop',
                    'desktopRestored',
                    'desktopUnconfirmed',
                    'windowsUnconfirmed',
                    'desktopFailed',
                    'recoveryFailed',
                  ].includes(e.message)
                    ? e.message
                    : 'invalid',
                },
                400,
              )
            }
          },
        }),
      'OpenDirector connection',
    )
  })
  ctx.inject(['tools'], (scope) =>
    scope.tools.register({
      name: 'opendirector_connection',
      description:
        'Discover the connected OpenDirector CLI and its current commands. Call before using OpenDirector. Pass a command prefix to inspect its metadata. Alternatively pass projectQuery to search current workspace projects by name or ID without opening them. Use DSH shell with the returned absolute cli path and explicit --url URL before the command. Respect authorization and locks. If disconnected, ask the user to connect from the OpenDirector sidebar. Never guess another server.',
      parameters: {
        type: 'object',
        properties: { prefix: { type: 'string' }, projectQuery: { type: 'string', minLength: 1 } },
        additionalProperties: false,
      },
      output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
      async execute(args, exec) {
        if (args.projectQuery !== undefined) {
          if (args.prefix !== undefined) return JSON.stringify({ status: 'invalid' })
          return JSON.stringify(await searchProjects(args.projectQuery, exec.signal))
        }
        return JSON.stringify(await connectionInfo(args.prefix, exec.signal))
      },
    }),
  )
}
