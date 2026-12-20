window.__ModuleLoader__.load({
  id: '@local/opendirector-desk',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const icon =
      'data:image/png;base64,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'
    const strings = {
      lang: ['zh-CN', 'en-US'],
      recent: ['最近工程', 'Recent projects'],
      projects: ['工程列表', 'Projects'],
      projectName: ['工程名称', 'Project name'],
      modified: ['最近修改', 'Last modified'],
      refreshList: ['刷新', 'Refresh'],
      loadingList: ['正在读取工程…', 'Loading projects…'],
      emptyList: ['当前工作区暂无工程。', 'No projects in this workspace.'],
      listError: ['无法读取工程列表，请刷新重试。', 'Could not load projects. Refresh to retry.'],
      showAll: ['查看全部工程', 'Show all projects'],
      less: ['收起', 'Show fewer'],

      title: ['OpenDirector', 'OpenDirector'],
      services: ['服务连接', 'Services'],
      desktop: ['桌面版', 'Desktop'],
      local: ['独立版', 'Standalone'],
      remote: ['远程服务', 'Remote'],
      cancel: ['取消', 'Cancel'],
      missing: ['未发现', 'Not found'],
      found: ['已发现', 'Detected'],
      uninstalled: ['未安装', 'Not installed'],
      setup: [
        '在本机安装 OpenDirector，使用独立工作区。',
        'Install OpenDirector locally with a separate workspace.',
      ],
      notFound: [
        '未发现可用的桌面版，请先启动 OpenDirector。',
        'No desktop service found. Start OpenDirector first.',
      ],
      installed: ['已安装 · 独立工作区', 'Installed · Separate workspace'],
      connect: ['连接', 'Connect'],
      reuse: ['启动并连接', 'Start and connect'],
      install: ['安装并连接', 'Install and connect'],
      checking: ['正在验证服务…', 'Verifying service…'],
      preparing: ['正在准备运行环境…', 'Preparing runtime…'],
      downloading: ['正在从 PyPI 安装 OpenDirector…', 'Installing OpenDirector from PyPI…'],
      starting: ['正在启动独立服务…', 'Starting standalone service…'],
      notice: [
        '从 PyPI 安装到独立工作区 · 需要 uv、FFmpeg 和 ffprobe',
        'Install from PyPI in a separate workspace · Requires uv, FFmpeg and ffprobe',
      ],
      linked: ['已连接', 'Connected'],
      disconnect: ['断开', 'Disconnect'],
      disconnectInfo: [
        '切换或断开不会停止已有任务。切换服务后，请使用新会话。',
        'Switching or disconnecting keeps jobs running. Start a new chat after switching.',
      ],
      open: ['打开 OpenDirector ↗', 'Open OpenDirector ↗'],
      chat: ['返回会话', 'Back to chat'],
      remoteInfo: ['已授权的 HTTPS 地址或本机隧道地址', 'Authorized HTTPS origin or local tunnel URL'],
      lost: ['连接中断', 'Offline'],
      retry: ['重新连接', 'Reconnect'],
      refresh: ['重新检测', 'Check again'],
      offline: [
        '服务未响应或接口不兼容。请检查地址、网络和 OpenDirector 运行状态。',
        'Service unreachable or incompatible. Check the address, network and server.',
      ],
      dependencies: ['请先安装 uv、FFmpeg 和 ffprobe。', 'Install uv, FFmpeg and ffprobe first.'],
      installFailed: [
        '安装中断，请检查网络和磁盘空间后重试。',
        'Installation interrupted. Check network and disk space, then retry.',
      ],
      startFailed: [
        '启动失败，请检查独立版运行环境。',
        'Could not start standalone OpenDirector. Check the runtime.',
      ],
      invalid: [
        '无法验证连接。请检查地址或刷新 DSH。',
        'Could not verify the connection. Check the URL or refresh DSH.',
      ],
      busy: ['正在处理另一项操作。', 'Another operation is in progress.'],
      reload: ['请重新启动 DSH 以加载新版连接器。', 'Restart DSH to load the updated connector.'],
      changed: ['服务已变化，请重新检测。', 'Service changed. Check again.'],
    }
    const language = (i) => Object.fromEntries(Object.entries(strings).map(([k, v]) => [k, v[i]]))
    const css = `
      .odc{box-sizing:border-box;display:flex;flex-direction:column;height:100%;width:100%;overflow:auto;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);padding:clamp(20px,8vh,76px) 5% 24px}
      .odc header{display:flex;align-items:center;justify-content:space-between;font-size:20px;font-weight:550}
      .odc h2{font-size:19px;line-height:1.5;margin:16px 0 6px;font-weight:550}
      .odc p{color:var(--dsw-alias-label-secondary);font-size:14px;line-height:1.7;margin:0 auto;overflow-wrap:anywhere}
      .odc button,.odc a{display:inline-flex;align-items:center;justify-content:center;cursor:pointer;color:var(--dsw-alias-label-secondary);font:inherit;font-size:13px;padding:6px 11px;border-radius:9px;background:none;border:0;text-decoration:none}
      .odc button:hover{background:var(--dsw-alias-interactive-bg-hover)}
      .odc .primary{background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-base);font-size:14px;padding:10px 18px;min-width:136px;margin:23px auto 10px;font-weight:500}
      .odc .primary:hover{opacity:.86}
      .odc input{box-sizing:border-box;margin-top:4px;border:1px solid var(--dsw-alias-border-l2);background:transparent;border-radius:8px;width:min(100%,420px);min-width:0;padding:7px 10px;font:inherit;font-size:13px;color:inherit}
      .odc button:disabled{cursor:default;opacity:.55}
      .odc .ok:before{content:'';display:inline-block;width:8px;height:8px;border-radius:50%;margin:0 9px 2px 0;background:#63c98d}
      .odc [role=alert]{margin-top:12px;color:#dc804a}
      .odc-desk{container-type:inline-size;padding:30px 0 24px}
      .odc-bar,.odc-form,.odc-actions,.odc-heading,.odc-columns,.odc a.odc-project{display:flex;align-items:center;gap:12px}
      .odc-service{padding:12px 14px;margin-bottom:30px;border:1px solid var(--dsw-alias-border-l2);border-radius:13px;background:color-mix(in srgb,currentColor 3%,transparent)}
      .odc-bar,.odc-form{flex-wrap:wrap;font-size:13px;color:var(--dsw-alias-label-secondary)}
      .odc-actions{margin-left:auto;gap:6px}
      .odc-service p{font-size:13px;margin:8px 8px 0}
      .odc-form{padding:10px 0 0 8px}
      .odc-form input{flex:1 1 200px;margin:0;color:var(--dsw-alias-label-primary)}
      .odc-picker{position:relative;color:var(--dsw-alias-label-primary)}
      .odc-picker .odc-trigger{gap:9px;font-size:15px;color:inherit;font-weight:550;padding:8px}
      .odc-menu{position:absolute;top:calc(100% + 6px);left:0;z-index:5;width:min(298px,calc(100cqw - 34px));max-height:60vh;overflow:auto;box-sizing:border-box;border-radius:13px;padding:6px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);box-shadow:0 8px 30px #0003}
      .odc-menu button{width:100%;justify-content:start;text-align:left;gap:12px;padding:10px 12px;color:inherit;font-size:14px}
      .odc-menu button:focus-visible{background:var(--dsw-alias-interactive-bg-hover)}
      .odc-menu button span:first-of-type{flex:1;min-width:0}
      .odc-menu small{font-size:12px;display:block;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere;margin-top:3px}
      .odc-menu>small{padding:0 12px 8px;line-height:1.5}
      .odc-menu hr{border:0;border-top:1px solid var(--dsw-alias-border-l2);margin:5px}
      .odc-columns,.odc-project time{font-size:12px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}
      .odc-actions .primary{min-width:0;font-size:13px;padding:8px 14px;margin:0}
      .odc-heading,.odc-columns{justify-content:space-between}
      .odc-heading{margin-bottom:12px}
      .odc-heading h2{font-size:16px;margin:0}
      .odc-columns{padding:8px 42px 9px;border-bottom:1px solid var(--dsw-alias-border-l2)}
      .odc a.odc-project{padding:14px 12px;justify-content:start;color:inherit;font-size:14px;border-radius:8px}
      .odc a.odc-project:hover,.odc a.odc-project:focus-visible{background:var(--dsw-alias-interactive-bg-hover)}
      .odc-project svg,.odc-project span:last-child{color:var(--dsw-alias-label-secondary);flex:none;width:18px}
      .odc-project span:first-of-type{flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      .odc .odc-more{display:block;margin:12px auto}
      @container(max-width:560px){.odc-actions{justify-content:flex-end;flex-wrap:wrap}.odc-columns{display:none}.odc a.odc-project{display:grid;grid-template-columns:18px minmax(0,1fr) 18px;gap:4px 10px}.odc-project time{grid-area:2/2}.odc-project svg,.odc-project span:last-child{grid-row:1/3}}
    `
    return {
      inject: ['slots', 'locale', 'layout'],
      apply(ctx) {
        const ns = 'opendirector-desk'
        ctx.effect(
          () => ctx.locale.register(ns, { zh: language(0), en: language(1) }),
          'OpenDirector locales',
        )
        const t = ctx.locale.bind(ns)
        function Projects({ connection, nonce, showSource }) {
          const [rows, setRows] = React.useState(null)
          const [retry, refresh] = React.useReducer((n) => n + 1, 0)
          const [failed, setFailed] = React.useState(false)
          const [all, expand] = React.useState(false)
          React.useEffect(() => {
            const controller = new AbortController()
            const { signal } = controller
            setFailed(false)
            fetch('/api/opendirector-desk/target', {
              method: 'POST',
              signal,
              headers: { 'Content-Type': 'application/json', 'X-OD-Connector': nonce },
              body: JSON.stringify({ action: 'listProjects', input: connection.url }),
            })
              .then(async (r) => {
                if (!r.ok) throw Error()
                const { projects } = await r.json()
                if (!Array.isArray(projects)) throw Error()
                if (!signal.aborted) setRows(projects)
              })
              .catch(() => {
                if (!signal.aborted) {
                  setFailed(true)
                  setRows(null)
                }
              })
            return () => controller.abort()
          }, [connection.url, nonce, retry])
          const date = new Intl.DateTimeFormat(t('lang'), {
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            hour12: false,
          })
          const recent = rows?.some((p) => p.modified)
          const visible = all ? rows : rows?.slice(0, 8)
          const folder = h(
            'svg',
            {
              width: 18,
              height: 18,
              viewBox: '0 0 24 24',
              fill: 'none',
              stroke: 'currentColor',
              strokeWidth: 1.6,
              strokeLinejoin: 'round',
              'aria-hidden': true,
            },
            h('path', {
              d: 'M2.5 6a2 2 0 0 1 2-2H9l2.5 3h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-15a2 2 0 0 1-2-2zM3 10h18',
            }),
          )
          return h(
            'div',
            null,
            h(
              'div',
              { className: 'odc-heading' },
              h(
                'h2',
                null,
                t(recent && !all ? 'recent' : 'projects') + (showSource ? ' · ' + t(connection.kind) : ''),
              ),
              h('button', { onClick: refresh }, t('refreshList')),
            ),
            failed
              ? h('p', { role: 'alert' }, t('listError'))
              : !rows
                ? h('p', { role: 'status' }, t('loadingList'))
                : !rows.length
                  ? h('p', null, t('emptyList'))
                  : h(
                      'div',
                      null,
                      recent &&
                        h(
                          'div',
                          { className: 'odc-columns' },
                          h('span', null, t('projectName')),
                          h('span', null, t('modified')),
                        ),
                      visible.map((p) =>
                        h(
                          'a',
                          {
                            key: p.id,
                            className: 'odc-project',
                            target: '_blank',
                            rel: 'noreferrer',
                            title: p.name,
                            href: connection.url + '/ai-tool/ai-canvas/' + p.id,
                          },
                          folder,
                          h('span', null, p.name),
                          h('time', null, p.modified ? date.format(p.modified) : ''),
                          h('span', { 'aria-hidden': true }, '↗'),
                        ),
                      ),
                      rows.length > 8 &&
                        h(
                          'button',
                          { className: 'odc-more', onClick: () => expand(!all) },
                          all ? t('less') : t('showAll') + ' (' + rows.length + ')',
                        ),
                    ),
          )
        }
        function ServiceMenu({ kind, data, disabled, onChoose }) {
          const [open, toggle] = React.useState(false)
          const root = React.useRef(null)
          const trigger = React.useRef(null)
          const start = React.useRef(0)
          const current = data.connected || data.bound
          const items = () => Array.from(root.current.querySelectorAll('[role^="menuitem"]'))
          const close = () => {
            toggle(false)
            trigger.current.focus()
          }
          React.useEffect(() => {
            if (!open) return
            const list = items()
            list.at(start.current)?.focus()
            const outside = (e) => {
              if (!root.current?.contains(e.target)) toggle(false)
            }
            document.addEventListener('pointerdown', outside, true)
            return () => document.removeEventListener('pointerdown', outside, true)
          }, [open])
          function navigate(e) {
            const list = items()
            const index = list.indexOf(e.target)
            const move = { ArrowUp: index - 1, ArrowDown: (index + 1) % list.length, Home: 0, End: -1 }
            if (e.key === 'Escape') close()
            else if (Object.hasOwn(move, e.key)) list.at(move[e.key])?.focus()
            else return
            e.preventDefault()
            e.stopPropagation()
          }
          const paths = {
            desktop: 'M4 3H20Q22 3 22 5V15Q22 17 20 17H4Q2 17 2 15V5Q2 3 4 3ZM12 17V21M8 21H16',
            local: 'M3 7L12 2L21 7V17L12 22L3 17ZM3 7L12 12L21 7M12 12V22M7.5 4.5L16.5 9.5',
            remote: 'M22 12A10 10 0 1 1 2 12A10 10 0 1 1 22 12M2 12H22M12 2C6 7 6 17 12 22C18 17 18 7 12 2Z',
            arrow: 'M6 9L12 15L18 9',
          }
          const glyph = (k) =>
            h(
              'svg',
              {
                width: k === 'arrow' ? 15 : 18,
                height: k === 'arrow' ? 15 : 18,
                viewBox: '0 0 24 24',
                fill: 'none',
                stroke: 'currentColor',
                strokeWidth: 1.7,
                strokeLinejoin: 'round',
                strokeLinecap: 'round',
                'aria-hidden': true,
              },
              h('path', { d: paths[k] }),
            )
          function item(k, hint) {
            const service = Boolean(paths[k])
            const checked = k === current?.kind
            return h(
              'button',
              {
                key: k,
                role: service ? 'menuitemradio' : 'menuitem',
                'aria-checked': service ? checked : undefined,
                tabIndex: -1,
                'data-kind': k,
                onClick: () => {
                  close()
                  onChoose(k)
                },
              },
              service && glyph(k),
              h('span', null, t(k), hint && h('small', null, hint)),
              checked && h('span', { 'aria-hidden': true }, '✓'),
            )
          }
          return h(
            'div',
            {
              className: 'odc-picker',
              ref: root,
              onBlur: (e) => {
                if (!e.currentTarget.contains(e.relatedTarget)) toggle(false)
              },
            },
            h(
              'button',
              {
                ref: trigger,
                className: 'odc-trigger',
                disabled,
                'aria-haspopup': 'menu',
                'aria-expanded': open,
                onClick: () => {
                  start.current = 0
                  toggle(!open)
                },
                onKeyDown: (e) => {
                  if (['ArrowDown', 'ArrowUp'].includes(e.key)) {
                    e.preventDefault()
                    start.current = e.key === 'ArrowUp' ? -1 : 0
                    toggle(true)
                  }
                },
              },
              glyph(kind),
              t(kind),
              glyph('arrow'),
            ),
            open &&
              h(
                'div',
                { className: 'odc-menu', role: 'menu', 'aria-label': t('services'), onKeyDown: navigate },
                ['desktop', 'local', 'remote'].map((k) => {
                  const source = k === current?.kind ? current : k === 'desktop' ? data.desktop : null
                  return item(
                    k,
                    source
                      ? [source.version && 'v' + source.version, source.url].filter(Boolean).join(' · ')
                      : k === 'desktop'
                        ? t('missing')
                        : k === 'local'
                          ? t(data.installed ? 'installed' : 'uninstalled')
                          : data.remoteUrl,
                  )
                }),
                h('hr'),
                item('refresh'),
                current && item('disconnect'),
                current && h('small', null, t('disconnectInfo')),
              ),
          )
        }
        function Panel() {
          const [selection, select] = React.useState(null)
          const [data, set] = React.useState({})
          const [draft, edit] = React.useState(null)
          const [error, fail] = React.useState(null)
          const [busy, wait] = React.useState(null)
          const sequence = React.useRef(0)
          const pending = React.useRef(false)
          const url = draft ?? data.remoteUrl ?? ''
          const locked = Boolean(busy || data.active)
          async function request(kind = '', action = '', input) {
            if (pending.current) return
            const id = ++sequence.current
            if (kind || action || !data.nonce) fail(null)
            if (action || kind) {
              pending.current = true
              wait({ kind, phase: action === 'install' ? 'preparing' : 'checking' })
            }
            try {
              const response = await fetch(
                '/api/opendirector-desk/target',
                action
                  ? {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json', 'X-OD-Connector': data.nonce },
                      body: JSON.stringify({ action, input, revision: data.revision }),
                    }
                  : { cache: 'no-store' },
              )
              const state = await response.json()
              if (id !== sequence.current) return
              if (!response.ok) {
                fail({ kind, code: state.error || 'offline' })
                return
              }
              if (!state.nonce || state.revision == null) {
                fail({ kind: '', code: 'reload' })
                return
              }
              set(state)
              if (action) {
                select(null)
                edit(null)
              }
              if (!kind) fail((e) => (e?.kind ? e : null))
            } catch {
              if (id === sequence.current) fail({ kind, code: 'offline' })
            } finally {
              if (id === sequence.current) {
                pending.current = false
                wait(null)
              }
            }
          }
          React.useEffect(() => {
            request()
            return () => {
              sequence.current++
              pending.current = false
            }
          }, [])
          React.useEffect(() => {
            let stopped = false
            const timer = setTimeout(
              async () => {
                if (!busy) return request()
                try {
                  const response = await fetch('/api/opendirector-desk/target', { cache: 'no-store' })
                  const state = await response.json()
                  if (!stopped && state.active && pending.current)
                    wait({ kind: busy.kind, phase: state.phase })
                  else if (!stopped && pending.current) wait({ ...busy })
                } catch {
                  if (!stopped && pending.current) wait({ ...busy })
                }
              },
              locked ? 1600 : 15000,
            )
            return () => {
              stopped = true
              clearTimeout(timer)
            }
          }, [busy, data, error])
          const connected = data.connected
          const bound = connected || data.bound
          const button = (label, onClick, primary = false, disabled = false) =>
            h(
              'button',
              { type: 'button', className: primary ? 'primary' : '', onClick, disabled: locked || disabled },
              t(label),
            )
          const kind = selection || bound?.kind || (data.desktop ? 'desktop' : 'local')
          const configuring = selection !== null
          const current = kind === bound?.kind
          const remote = kind === 'remote'
          const online = current && connected && !configuring
          const choose = (k) => {
            if (k === 'refresh') return request('refresh')
            if (k === 'disconnect') return request(bound.kind, 'disconnect')
            fail(null)
            select(k === bound?.kind && k !== 'remote' ? null : k)
          }
          const submit = () => request('remote', 'remote', url.trim())
          const remoteForm = remote && (configuring || !current)
          const state = online
            ? 'linked'
            : current && !configuring
              ? 'lost'
              : kind === 'desktop'
                ? data.desktop
                  ? 'found'
                  : 'missing'
                : kind === 'local' && data.installed
                  ? 'installed'
                  : ''
          let action
          if (locked) action = h('span', { role: 'status' }, t(busy?.phase || data.phase || 'checking'))
          else if (online)
            action = h(
              'a',
              { className: 'primary', href: connected.url, target: '_blank', rel: 'noreferrer' },
              t('open'),
            )
          else if (remoteForm) action = button('connect', submit, true, !url.trim())
          else if (current)
            action = button('retry', () => request(kind, kind === 'local' ? 'restart' : 'retry'), true)
          else if (kind === 'desktop')
            action = data.desktop
              ? button('connect', () => request(kind, 'desktop', data.desktop.url), true)
              : button('refresh', () => request('refresh'), true)
          else
            action = button(
              data.installed ? 'reuse' : 'install',
              () => request(kind, data.installed ? 'local' : 'install'),
              true,
            )
          return h(
            'div',
            { className: 'odc' },
            h('style', null, css),
            h(
              'header',
              null,
              t('title'),
              h('button', { onClick: () => ctx.layout.selectPanel(null) }, t('chat')),
            ),
            h(
              'div',
              { className: 'odc-desk' },
              !data.nonce
                ? h(
                    'div',
                    null,
                    error
                      ? h(
                          React.Fragment,
                          null,
                          h('p', { role: 'alert' }, t(error.code)),
                          button('refresh', () => request('refresh')),
                        )
                      : h('p', { role: 'status' }, t('checking')),
                  )
                : h(
                    React.Fragment,
                    null,
                    h(
                      'div',
                      {
                        className: 'odc-service',
                        onKeyDown: (e) => {
                          if (e.key === 'Escape' && !locked) {
                            select(null)
                            fail(null)
                          }
                        },
                      },
                      h(
                        'div',
                        { className: 'odc-bar' },
                        h(ServiceMenu, { kind, data, disabled: locked, onChoose: choose }),
                        state && h('span', { className: online ? 'ok' : '' }, t(state)),
                        !remoteForm &&
                          h(
                            'div',
                            { className: 'odc-actions' },
                            configuring &&
                              button('cancel', () => {
                                select(null)
                                fail(null)
                              }),
                            action,
                          ),
                      ),
                      remoteForm &&
                        h(
                          'div',
                          { className: 'odc-form' },
                          h('input', {
                            autoFocus: true,
                            type: 'url',
                            placeholder: 'https://studio.example.com',
                            value: url,
                            disabled: locked,
                            'aria-label': t('remote'),
                            onChange: (e) => edit(e.target.value),
                            onKeyDown: (e) => {
                              if (e.key === 'Enter' && !e.nativeEvent.isComposing && !locked && url.trim())
                                submit()
                            },
                          }),
                          h(
                            'div',
                            { className: 'odc-actions' },
                            button('cancel', () => {
                              select(null)
                              fail(null)
                            }),
                            action,
                          ),
                        ),
                      remoteForm && h('p', null, t('remoteInfo')),
                      kind === 'desktop' && !current && !data.desktop && h('p', null, t('notFound')),
                      kind === 'local' &&
                        !current &&
                        !data.installed &&
                        h('p', null, t(configuring ? 'notice' : 'setup')),
                      error && h('p', { role: 'alert' }, t(error.code)),
                    ),
                    connected &&
                      h(Projects, {
                        key: data.revision + connected.kind + connected.url,
                        connection: connected,
                        nonce: data.nonce,
                        showSource: configuring,
                      }),
                  ),
            ),
          )
        }
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: 'opendirector' }, Panel))
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            { name: 'sidebar.panellist', id: 'opendirector', order: 6, label: () => t('title') },
            ({ size }) => h('img', { src: icon, width: size, height: size, alt: '' }),
          ),
        )
      },
    }
  },
})
