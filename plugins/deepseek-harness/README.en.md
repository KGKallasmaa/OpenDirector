# <img src="https://raw.githubusercontent.com/ThinkFlowLab/OpenDirector/d5e67bb68f953861d591d3206344b046f3936b79/plugins/deepseek-harness/icon-64.png" width="32" height="32" alt="" /> OpenDirector

**Make videos with your DeepSeek Harness agent.**

OpenDirector is an open-source AI video editor. Give DSH a script and ask it to storyboard the scenes and generate clips. Pick your favorite takes on the canvas, then ask DSH to cut a 15-second trailer using your picks. You both work in the same project.

[Watch the demo](https://thinkflowlab.github.io/OpenDirector/en/#promo) · [中文](https://github.com/ThinkFlowLab/OpenDirector/blob/main/plugins/deepseek-harness/README.md)

<a href="https://raw.githubusercontent.com/ThinkFlowLab/OpenDirector/main/plugins/deepseek-harness/assets/v0.1.9/page-01.png"><img src="https://raw.githubusercontent.com/ThinkFlowLab/OpenDirector/main/plugins/deepseek-harness/assets/v0.1.9/page-01.png" width="32%" alt="OpenDirector v0.1.9 models, editing tools and agents" /></a>
<a href="https://raw.githubusercontent.com/ThinkFlowLab/OpenDirector/main/plugins/deepseek-harness/assets/v0.1.9/page-02.png"><img src="https://raw.githubusercontent.com/ThinkFlowLab/OpenDirector/main/plugins/deepseek-harness/assets/v0.1.9/page-02.png" width="32%" alt="Single and two-character shots from Tamako Market before and after replacement" /></a>
<a href="https://raw.githubusercontent.com/ThinkFlowLab/OpenDirector/main/plugins/deepseek-harness/assets/v0.1.9/page-03.png"><img src="https://raw.githubusercontent.com/ThinkFlowLab/OpenDirector/main/plugins/deepseek-harness/assets/v0.1.9/page-03.png" width="32%" alt="Three character references in the replacement workshop" /></a>

In this demo, we used HappyWan Edit to replace three characters in a 45-second excerpt from *Tamako Market*. Select an image to compare the original and edited frames. The posters are in Chinese.

- **Video models** · HappyWan, Kling 4.5 Preview, Seedance 2.6, MAGI-2 and Meta Muse Video 2
- **AI video editing** · Replace characters, edit multiple shots at once, reshoot part of a scene or remove subtitles.
- **Local creation** · Connect MiniMax H3 Lite, MOSS-Image, YuE2 and other models through ComfyUI or vLLM-Omni.
- **Chat and canvas** · Open the project from the DSH sidebar, adjust cuts, music and subtitles, then export an MP4.

Configure video models separately in OpenDirector. Cloud providers may charge for generation. Local model support depends on your hardware and platform.

## Install the plugin and try a coffee ad

1. In DeepSeek Harness Desktop, choose **Plugins → Add plugin**, enter `dsh-opendirector`, then select **Install**.
2. Open **OpenDirector** in the sidebar. If you don't see the project list, [connect to OpenDirector](#connect-to-opendirector).
3. Return to chat and ask DSH for a storyboard.

> Create a project called Corner Café and plan a 30-second ad. Show the owner opening the door, grinding beans and pouring latte art. End on a customer taking the first sip. Show me the storyboard and timing. Wait for my approval before generating video.

Before generating video, configure a video model in OpenDirector under **Settings → Model connections**. Approve the storyboard, then ask DSH to generate the shots and arrange them on the timeline.

<details>
<summary>More examples for teasers and character replacement</summary>

### ✂️ Cut a 15-second teaser

> In Corner Café, find the shots of the door opening, the latte art, and the customer taking a sip. Open with the latte art and bring in the door chime on the first frame. Show me a 15-second edit plan. Leave the original timeline intact.

Replace Corner Café with your project name. Select the project in the sidebar to open its canvas, fine-tune the cuts, move captions, and listen to the mix.

### 🎭 Replace a character in one shot

> Check the Corner Café timeline and list the timecodes where the owner appears. I want to replace the owner with the person in my reference photo only in the opening shot. Find the source clip for me.

Open the [Character Replacement Workshop](https://github.com/ThinkFlowLab/OpenDirector/blob/main/docs/guides/character-workshop.md), select the shot and the person to replace, and add your reference photo. Preview the result before choosing which take to keep.

</details>

## Watch a finished short film

[![The OpenDirector canvas for We Can Still Win shows the script, six shots, the timeline, and a preview of the film](https://raw.githubusercontent.com/ThinkFlowLab/OpenDirector/d5e67bb68f953861d591d3206344b046f3936b79/docs/guides/assets/dota2-short-film-canvas.jpg)](https://thinkflowlab.github.io/OpenDirector/en/#film)

The team behind *We Can Still Win* generated six shots with FastH3 and edited them in OpenDirector. [See the script and how the team made the film](https://thinkflowlab.github.io/OpenDirector/en/guides/creative-harness/)

## Use your own footage and hardware

- **Edit existing video.** Reshoot part of a scene, remove subtitles, or extend a clip with FastH3 running on vLLM-Omni.
- **Generate media locally.** Connect [ComfyUI or vLLM-Omni](https://github.com/ThinkFlowLab/OpenDirector/blob/main/docs/guides/local-models.md) to create visuals, music, and voiceovers.
- **Edit across devices.** Run OpenDirector on a NAS or Linux server with [Docker](https://github.com/ThinkFlowLab/OpenDirector/blob/main/docs/guides/docker.md) and connect to it from DSH.

## Connect to OpenDirector

When installing the background service, reopen the panel to see the current stage and last progress time. After two minutes without a stage change, check the network and disk space. Wait for the operation to finish before retrying. After a failure, **Review desktop app** shows the alternative before you install or connect. Switching leaves projects in place.

DSH looks for a running OpenDirector service in the same workspace first. The desktop app and background service share projects in `~/.opendirector` by default. Each has its own Python environment. You can install both. If the other service occupies the workspace, connect to it explicitly or stop it before starting the selected service.

Open the service menu above the project list and choose where your projects live.

| Project location | How to connect |
| --- | --- |
| Desktop app | Choose **Desktop app** and turn on the switch. If it is already running, select **Connect**. On Apple Silicon Macs and Windows x64, you can also select **Download and install** on first use. |
| Background service | On Windows x64 and Apple silicon Macs, setup downloads missing tools (uv, Python 3.12, FFmpeg and ffprobe) without changing the system PATH. Other platforms require preinstalled uv, FFmpeg and ffprobe. Choose **Background service → Install and start** to install the latest compatible stable release from PyPI. |
| NAS or server | Choose **Remote service**, enter an authorized HTTPS service address or a local tunnel address, and select **Connect**. Install the OpenDirector CLI on the device running DSH for use in chat. |

<details>
<summary>Download sources and installer verification</summary>

Both installers read `~/.opendirector/.opendirector/local-inference/download-sources.toml` or the equivalent file in your local inference directory. The default ranks sources by response time. Use `prefer-mirrors` to try mirrors first, `custom` to use your lists and original sources, or `official-only` to disable mirrors. Invalid settings select official sources only.

Use `pypi` for uv and locked package files, `pip` for version lookup and dependency resolution, `python` for the interpreter, and `github` for media tools. The plugin adds TUNA and Aliyun indexes, npmmirror Python distributions, and the gh-proxy.com media download proxy by default. Each custom list replaces the defaults for that category. Mirrors see your requests. Use trusted indexes because they supply package versions and hashes. The plugin pins SHA-256 hashes for uv and the media tools.

Desktop release discovery and downloads follow the same policy regardless of interface language. AtomGit and GitHub are available by default. Custom GitHub proxies can serve installer bytes. Only publisher checksums are accepted. Official-only and custom proxy setups require GitHub access for verification.

</details>

Before setup, the panel shows the latest compatible background service version. The version also appears beside the installation progress. If the lookup fails, select **Check again** or start the installation to retry.

Enter part of a name or ID in **Search projects** and select a result to open the canvas. Start a new DSH chat after switching workspaces. Jobs on the previous service keep running.

You can also search in chat.

> Find projects with “Café” in the name. List their names and IDs, most recently modified first. Leave the projects closed.

<details>
<summary>See where to install the plugin in DSH</summary>

![The Add plugin dialog in DeepSeek Harness Desktop with dsh-opendirector entered](https://raw.githubusercontent.com/ThinkFlowLab/OpenDirector/3a198ba61cbc3754e6afb5e4da87ca9735269760/docs/guides/assets/dsh-plugin-install.jpg)

</details>

<details>
<summary>Open a previous workspace or choose a project directory</summary>

Set `OPENDIRECTOR_ROOT` to your workspace before starting DSH. Earlier installations used `$DSH_HOME/opendirector-connector/workspace`, which defaults to `~/.dsh/opendirector-connector/workspace`. Switching workspaces leaves your projects in place.

</details>

<details>
<summary>Disconnect, stop, uninstall, or upgrade the background service or Desktop</summary>

The service keeps running when you select **Disconnect DSH** or quit DSH. To stop a service that DSH started, wait for jobs to finish, then turn off the background service switch and confirm. If you started the service outside DSH, stop it in the app or terminal you used to start it.

**Restart** stops the original process first. Connecting does not grant control. To control a Desktop instance launched elsewhere, confirm **Manage desktop app**. After an interruption, check the current state before retrying.

To remove a background service installed by DSH, turn it off and select **Uninstall background service**. Check the version, then select **Uninstall**. DSH removes only that runtime and keeps your projects, media, and settings.

The service menu shows available updates. Wait for jobs to finish, then select **Upgrade now**. For installs and upgrades, DSH resolves the version using the configured indexes. Downloads follow the workspace mirror policy in `download-sources.toml` and fall back to PyPI if a mirror fails.

When DSH can verify the Desktop installation, select **Desktop app** and use its switch to start and connect. Closing the window only hides Desktop. Disconnecting leaves it running. Quit stops Desktop and its service. Restart starts a new instance and tries to restore an existing Desktop connection. To quit or restart, save your work, wait for jobs to finish, then click the switch and choose **Quit** or **Restart**. Once Desktop has quit, select **Uninstall desktop app** and confirm to remove the app. These controls also apply to copies you installed or opened yourself. Your projects, media, and settings stay in place.

Older Windows Desktop versions may require **Ctrl+Q** to finish quitting. Refresh DSH after the app exits.

Both installations stay off when updated while stopped. Follow the quit prompt when updating a running Desktop instance. On Windows, use **Ctrl+Q**. Connect any drive containing your custom project folder before uninstalling so DSH can verify its location.

</details>

[Make your first short film](https://github.com/ThinkFlowLab/OpenDirector/blob/main/docs/guides/user-guide.md) · [OpenDirector website](https://thinkflowlab.github.io/OpenDirector/en/) · [GitHub](https://github.com/ThinkFlowLab/OpenDirector)
