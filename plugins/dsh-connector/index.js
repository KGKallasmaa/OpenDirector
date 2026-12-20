import { randomUUID } from 'node:crypto'
import { status, change, connectionInfo, listProjects } from './runtime.js'

export function apply(ctx) {
  const nonce = randomUUID()
  ctx.inject(['connection'], (scope) => {
    scope.effect(
      () =>
        scope.connection.fetch.register({
          path: '/api/opendirector-desk/target',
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
              return reply({ ...(await status()), nonce })
            } catch (e) {
              return reply(
                {
                  error: [
                    'offline',
                    'busy',
                    'changed',
                    'dependencies',
                    'startFailed',
                    'stopFailed',
                    'installFailed',
                    'upgradeFailed',
                    'desktopInstallFailed',
                    'desktopStartFailed',
                    'desktopPermission',
                    'desktopVerify',
                    'desktopCancelled',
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
        'Discover the connected OpenDirector CLI and its current commands. Call before using OpenDirector. Pass a command prefix to inspect its metadata. Use DSH shell with the returned absolute cli path and explicit --url URL before the command. Respect authorization and locks. If disconnected, ask the user to connect from the OpenDirector sidebar. Never guess another server.',
      parameters: { type: 'object', properties: { prefix: { type: 'string' } }, additionalProperties: false },
      output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
      async execute(args, exec) {
        return JSON.stringify(await connectionInfo(args.prefix, exec.signal))
      },
    }),
  )
}
