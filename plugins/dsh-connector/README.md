# OpenDirector Connector / OpenDirector 连接器

Local macOS preview for DSH Desktop 0.3.0-rc.4. Choose OpenDirector in the sidebar, connect, then ask DSH to use `opendirector_connection` to discover the CLI and run a read-only project list. The host controls shell execution. Disconnecting does not stop OpenDirector. Use a new session after switching services.

macOS 本地预览版，适配 DSH Desktop 0.3.0-rc.4。在侧栏打开 OpenDirector，连接后让 DSH 调用 `opendirector_connection` 发现 CLI，再通过宿主终端只读列出工程。断开不停止服务，切换服务请使用新会话。

- Desktop / 桌面版 — Start OpenDirector Desktop first. 先启动桌面版，按工作区发现端口。
- Standalone / 独立版 — Requires uv, ffmpeg and ffprobe. Installs the PyPI wheel into `$DSH_HOME/opendirector-connector/runtime` (default `~/.dsh` home). Project data is under `workspace`. 需要 uv、ffmpeg、ffprobe。独立版单独保存工程，退出 DSH 不会停止独立版。
- Remote / 远程 — Requires a compatible installed CLI and an already authorized HTTPS API origin or local tunnel. No interactive login or token storage. 远程连接需本机已有兼容 CLI 和预先授权的 HTTPS 接口或本地隧道。暂不处理登录或保存令牌。

Recent projects shows eight entries by last modification. Expand to see all, or select a row to open its canvas in OpenDirector. When the API omits dates, local connections use the project.json modification time. Undated lists keep the service order.

最近工程按修改时间展示前八项，可展开全部，点击任意一行在 OpenDirector 打开画布。接口缺少时间时，本机连接使用 project.json 的修改时间。没有时间信息时，工程列表沿用服务返回的顺序。

Open the service menu above Recent projects to choose Desktop, Standalone (PyPI) or Remote. Choose Remote to edit the address. Cancel or press Escape to return to the current service. A switch takes effect only after verification. The last verified remote origin is remembered locally. Switching refreshes projects and leaves existing jobs running. Use a new DSH chat for the new service.

点击最近工程上方的服务名称，下拉选择桌面版、独立版（PyPI）或远程服务。选择远程服务后可修改地址，点取消或按 Esc 返回当前服务。验证通过后才切换，最近一次验证成功的远程地址会保存在本机。切换会刷新工程列表，已有任务继续运行。请在新的 DSH 会话中使用新服务。

## Try the preview / 试用预览版

From this directory, link the checkout to an existing DSH Web profile with `dsh plugin --profile web add "$PWD"` and restart the profile. Use a separate profile from the full DeepSeek Harness plugin. The connector is private and has no registry release. Run `node --test connector.test.js` with Node 24 to check the connector.

在本目录执行 `dsh plugin --profile web add "$PWD"`，把源码链接到已有的 DSH Web 配置，然后重启该配置。请使用与完整版插件不同的配置。连接器尚未发布到包仓库。使用 Node 24 执行 `node --test connector.test.js` 运行测试。
