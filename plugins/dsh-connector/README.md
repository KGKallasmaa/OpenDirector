# OpenDirector Connector / OpenDirector 连接器

Preview for DSH Desktop 0.3.0-rc.4. The managed local service requires macOS. Choose OpenDirector in the sidebar, connect, then ask DSH to use `opendirector_connection` to discover the CLI and run a read-only project list. The host controls shell execution. Disconnecting does not stop OpenDirector. Use a new session after switching services.

适配 DSH Desktop 0.3.0-rc.4 的预览版。插件管理的本地服务需要 macOS。在侧栏打开 OpenDirector，连接后让 DSH 调用 `opendirector_connection` 发现 CLI，再通过宿主终端只读列出工程。断开不停止服务，切换服务请使用新会话。

- Desktop / 桌面版 — On macOS arm64 and Windows x64, choose **Download and install** or **Start and connect**. DSH verifies the stable installer and connects when Desktop is ready. 在 macOS arm64 和 Windows x64 上，选择「下载安装」或「启动并连接」。插件校验稳定版安装包，桌面版就绪后自动连接。
- Local service / 本地服务 — Requires uv, ffmpeg and ffprobe. Installs the PyPI wheel into `$DSH_HOME/opendirector-connector/runtime` (default `~/.dsh` home). Project data is under `workspace`. 需要 uv、ffmpeg、ffprobe。本地服务单独保存工程，退出 DSH 不会停止本地服务。
- Remote / 远程 — Requires a compatible installed CLI and an already authorized HTTPS API origin or local tunnel. No interactive login or token storage. 远程连接需本机已有兼容 CLI 和预先授权的 HTTPS 接口或本地隧道。暂不处理登录或保存令牌。

Search by name or project ID across all projects in the current list, including collapsed entries. Clear the search with Esc. In chat, pass `projectQuery` to `opendirector_connection` without `prefix` for the same read-only search. Searching does not open a project.

在「搜索工程」中输入名称或工程 ID，可搜索当前列表中的全部工程，包括折叠项。按 Esc 清空搜索。在会话中调用 `opendirector_connection` 时可单独传入 `projectQuery`。搜索只读，不会打开工程。

Recent projects shows eight entries by last modification. Expand to see all, or select a row to open its canvas in OpenDirector. When the API omits dates, local connections use the project.json modification time. Undated lists keep the service order.

最近工程按修改时间展示前八项，可展开全部，点击任意一行在 OpenDirector 打开画布。接口缺少时间时，本机连接使用 project.json 的修改时间。没有时间信息时，工程列表沿用服务返回的顺序。

Open the service menu above Recent projects to choose Desktop, Local service (PyPI) or Remote. Choose Remote to edit the address. Cancel or press Escape to return to the current service. A switch takes effect only after verification. The last verified remote origin is remembered locally. Switching refreshes projects and leaves existing jobs running. Use a new DSH chat for the new service.

点击最近工程上方的服务名称，下拉选择桌面版、本地服务（PyPI）或远程服务。选择远程服务后可修改地址，点取消或按 Esc 返回当前服务。验证通过后才切换，最近一次验证成功的远程地址会保存在本机。切换会刷新工程列表，已有任务继续运行。请在新的 DSH 会话中使用新服务。

## Try the preview / 试用预览版

From this directory, link the checkout to an existing DSH Web profile with `dsh plugin --profile web add "$PWD"` and restart the profile. Use a separate profile from the full DeepSeek Harness plugin. The connector is private and has no registry release. Run `node --test connector.test.js` with Node 24 to check the connector.

在本目录执行 `dsh plugin --profile web add "$PWD"`，把源码链接到已有的 DSH Web 配置，然后重启该配置。请使用与完整版插件不同的配置。连接器尚未发布到包仓库。使用 Node 24 执行 `node --test connector.test.js` 运行测试。

Opening the panel checks the last binding, a compatible desktop, a running local service and a previously verified remote origin, in that order. It skips unavailable services and never installs or starts a stopped service automatically. After an explicit disconnect, connect manually to resume automatic selection.

打开面板时依次尝试上次的连接、兼容的桌面版、运行中的本地服务和上次验证成功的远程地址。不可用的服务会跳过，不会自行安装或启动已停止的服务。主动断开后，手动连接一次即可恢复自动选择。

The local service switch starts and connects the managed PyPI service. Turning it off requires confirmation and can interrupt jobs. Projects and settings remain on disk. Disconnect DSH leaves the service running. The switch cannot stop desktop or remote services.

本地服务开关用于启动并连接由插件管理的 PyPI 服务。关闭时需要确认，可能中断正在执行的任务，工程和配置仍保留在磁盘上。菜单中的「断开 DSH 连接」只断开 DSH 连接。开关不能关闭桌面版或远程服务。

On macOS, starting a new local service tries 127.0.0.1:18000 and then each higher port until one is free. Reopening DSH reuses a healthy instance in its workspace. The service runs under the current user's launchd session independently of DSH. Closing DSH leaves it running. Use the local service switch to shut it down. There is no login item or automatic restart after logout or reboot.

macOS 每次新启动本地服务都从 127.0.0.1:18000 开始，端口被占用时依次顺延。重新打开 DSH 会复用该工作区中已有的健康实例。服务由当前用户会话的 launchd 管理，退出 DSH 后继续运行。需要关闭时使用本地服务开关。不会添加登录启动项，注销或重启系统后不会自动启动。

## Update notices / 更新提醒

While the panel is open, the service menu shows new versions for both services. Select one to see the installed and available versions and open the official release page. Desktop must be running. The connector follows its update badge, including platform compatibility and skipped versions. For an installed local service, even when stopped, the connector uses uv to check PyPI for a stable wheel compatible with its Python environment. It checks once per day per DSH process and retries after 30 minutes on failure. No project data or service addresses are sent to PyPI. Checks never install software, restart services or check remote servers.

打开面板后，服务菜单会标出有新版本的服务。选中后可对照当前版本和新版，点击链接查看官方发布页。桌面版需保持运行，提醒沿用桌面版的兼容性判断和跳过设置。已安装的本地服务即使关闭也会检查，连接器通过 uv 在 PyPI 查询适配当前 Python 环境的稳定版安装包。同一 DSH 进程每天检查一次，失败后 30 分钟重试。检查不会向 PyPI 发送工程内容或服务地址，不会自动安装、重启服务，也不检查远程服务。

The connector matches the host OS and architecture to the desktop update offer. Apple Silicon Macs use a DMG and Windows x64 uses an EXE. The DSH language at the time of the click selects the download source. Chinese prefers the project's AtomGit mirror and retries GitHub on a transfer error. English uses GitHub. A checksum mismatch stops the upgrade. Version discovery and release notes still use GitHub.

连接器核对本机系统、架构和桌面版提供的更新信息。Apple 芯片的 Mac 使用 DMG，Windows x64 使用 EXE。下载来源跟随点击时的 DSH 界面语言。中文优先使用项目的 AtomGit 镜像，传输失败时回退到 GitHub。英文使用 GitHub。校验值不符时终止升级。版本检查和发布说明仍使用 GitHub。

On Windows x64, **Update (manual quit required)** requires a registered per-user OpenDirector installation. Once the download is verified, press Ctrl+Q in Desktop when prompted. Closing the window only hides it. DSH waits for exit before installing in the existing location, then checks the restarted version and workspace. Unregistered installations get a download link. If installation fails and the app is no longer running, DSH attempts to download and reinstall the previous version.

Windows x64 上的「升级（需手动退出）」适用于已登记的当前用户安装。下载校验后，请按提示在桌面版按 Ctrl+Q 退出。关闭窗口只会隐藏应用。DSH 确认退出后在原目录安装，并核对重启后的版本和工作区。未登记的安装仅提供下载链接。若安装失败且应用已退出，DSH 会尝试下载并重新安装原版本。

On Apple Silicon, select **Update and restart** for a running `/Applications/OpenDirector.app`. DSH downloads the official DMG and SHA-256 file, verifies the image, bundle identity, version and ad-hoc signature, then requests a normal quit. Respond to any macOS or running-job prompts. The Applications folder must be writable. DSH swaps the app bundles and checks the version in the same workspace. If the new app exits before verification, DSH attempts to restore and reopen the old app. If it may still be running, DSH retains the backup under `/Applications/.opendirector-update-*` without forcing a quit. Other configurations keep the installer link.

For the local service, choose **Upgrade now** and confirm the version. DSH prepares a separate environment before switching. A running service restarts and jobs may be interrupted. A stopped service stays off. The workspace and previous environment are kept. If startup fails, DSH attempts to restore the old service when it can verify the new one has exited.

在 Apple 芯片的 Mac 上，运行位于 `/Applications/OpenDirector.app` 的桌面版，点击「升级并重启」。DSH 会下载官方 DMG 和 SHA-256 文件，校验镜像、应用标识、版本及临时签名，再请求桌面版正常退出。请留意系统和运行中任务的确认提示。“应用程序”目录需要写入权限。替换后会在同一工作区核对新版。若新版在验证前退出，DSH 会尝试恢复并重新打开原应用。若新版可能仍在运行，DSH 会保留 `/Applications/.opendirector-update-*` 中的备份，不强制退出。其他配置保留安装包链接。

本地服务点击「立即升级」并确认版本。DSH 会先在独立环境安装新版，再切换版本。运行中的服务会重启，可能中断任务。已关闭的服务保持关闭。工作区和原运行环境均会保留。新版启动失败时，DSH 会在确认新版进程已退出后尝试恢复原服务。
## Upgrade maintenance / 升级维护

Python launchers store absolute paths. Keep each environment in place and switch the active pointer. On macOS, swap the two bundles atomically and retain the old bundle until verification. On Windows, keep the unquoted NSIS `/D=` argument last, even for paths with spaces.

Python 启动器包含绝对路径，请保留各环境的目录，只切换当前环境的指向。macOS 使用原子交换替换应用，验证完成前保留旧应用。Windows 安装路径即使含空格，也要将 NSIS 的 `/D=` 参数放在最后且不加引号。


If the local service stops responding, DSH keeps the power switch available after verifying the process and listener. Check again or turn it off explicitly. Local installation and update checks inherit proxy and CA settings.

本地服务无响应时，DSH 核实进程和监听端口后会保留开关。可以重新检测或手动关闭。本地安装和更新检查会沿用代理及证书设置。
