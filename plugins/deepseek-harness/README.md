# <img src="https://raw.githubusercontent.com/ThinkFlowLab/OpenDirector/d5e67bb68f953861d591d3206344b046f3936b79/plugins/deepseek-harness/icon-64.png" width="32" height="32" alt="" /> OpenDirector for DeepSeek Harness


[中文](https://github.com/ThinkFlowLab/OpenDirector/blob/main/plugins/deepseek-harness/README.zh-CN.md) · [Watch the demo](https://thinkflowlab.github.io/OpenDirector/en/#promo) · [Watch *We Can Still Win*](https://thinkflowlab.github.io/OpenDirector/en/#film)

**Create videos in chat. Make the final cut in OpenDirector.**

Give DeepSeek Harness (DSH) a script and ask it to storyboard the scenes, generate clips, and arrange them on a timeline. Open the same project from the sidebar to swap a shot, time the music, and export an MP4.

Generate video with HappyWan, Kling 4.5 Preview, Seedance 2.6, MAGI-2, and MiniMax-H3.

In DeepSeek Harness Desktop, open **Plugins → Add plugin**, enter `dsh-opendirector`, and select **Install**.

[![The OpenDirector canvas for We Can Still Win shows the script, six shots, the timeline, and a preview of the film](https://raw.githubusercontent.com/ThinkFlowLab/OpenDirector/d5e67bb68f953861d591d3206344b046f3936b79/docs/guides/assets/dota2-short-film-canvas.jpg)](https://thinkflowlab.github.io/OpenDirector/en/#film)

*We Can Still Win* tells the story of a longtime Dota 2 player in six shots. The filmmakers generated the shots with FastH3 and edited them in OpenDirector. [Watch the film](https://thinkflowlab.github.io/OpenDirector/en/#film) · [See the script and how the team made the film](https://thinkflowlab.github.io/OpenDirector/en/guides/creative-harness/)

## Try these prompts in DSH

Open **OpenDirector** in the sidebar. Once you see your projects, return to chat and try a prompt below. Before generating media for the first time, connect a model in OpenDirector under **Settings → Model connections**.

### 🎬 Make a 30-second coffee ad

> Create a project called Corner Café. Plan a 30-second ad that opens with the owner unlocking the café at dawn and ends with the first customer lifting a cup. Cut between close-ups of the grinder, the espresso shot, and the latte art. Show me the storyboard and shot lengths before generating any video. Wait for my approval.

Generate a few takes of the same shot. Compare them on the canvas and add your favorite to the timeline.

### ✂️ Cut a 15-second teaser

> In Corner Café, find the shots of the door opening, the latte art, and the customer taking a sip. Open with the latte art and bring in the door chime on the first frame. Show me a 15-second edit plan. Leave the original timeline intact.

Replace Corner Café with your project name. Select the project in the sidebar to open its canvas, fine-tune the cuts, move captions, and listen to the mix.

### 🎭 Replace a character in one shot

> Check the Corner Café timeline and list the timecodes where the owner appears. I want to replace the owner with the person in my reference photo only in the opening shot. Find the source clip for me.

Open the [Character Replacement Workshop](https://github.com/ThinkFlowLab/OpenDirector/blob/main/docs/guides/character-workshop.md), select the shot and the person to replace, and add your reference photo. Preview the result before choosing which take to keep.

## Use your own footage and hardware

- **Edit existing video.** Reshoot part of a scene, remove subtitles, or extend a clip with FastH3 running on vLLM-Omni.
- **Generate media locally.** Connect [ComfyUI or vLLM-Omni](https://github.com/ThinkFlowLab/OpenDirector/blob/main/docs/guides/local-models.md) to create visuals, music, and voiceovers.
- **Edit across devices.** Run OpenDirector on a NAS or Linux server with [Docker](https://github.com/ThinkFlowLab/OpenDirector/blob/main/docs/guides/docker.md) and connect to it from DSH.

## Connect to OpenDirector

DSH looks for a running OpenDirector service in the same workspace first. Desktop and the local service share projects in `~/.opendirector` by default. Each has its own Python environment.

Open the service menu above the project list and choose where your projects live.

| Project location | How to connect |
| --- | --- |
| OpenDirector Desktop | Choose **OpenDirector Desktop** and select **Start and connect**. On Apple Silicon Macs and Windows x64, you can also select **Download and install** on first use. |
| Local service | Install `uv`, `ffmpeg`, and `ffprobe` on macOS or Windows. Choose **Local service → Install and start** to install the latest compatible stable release from PyPI. |
| NAS or server | Choose **Remote**, enter an authorized HTTPS service address or a local tunnel address, and select **Connect**. Install the OpenDirector CLI on the device running DSH for use in chat. |

Before setup, the panel shows the latest compatible local service version. The version also appears beside the installation progress. If the lookup fails, select **Check again** or start the installation to retry.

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
<summary>Disconnect, stop, uninstall, or upgrade a local service</summary>

The service keeps running when you select **Disconnect DSH** or quit DSH. To stop a service that DSH started, wait for jobs to finish, then turn off the local service switch and confirm. If you started the service outside DSH, stop it in the app or terminal you used to start it.

To remove a local service installed by DSH, turn it off and select **Uninstall local service**. Check the version, then select **Uninstall**. DSH removes only that runtime and keeps your projects, media, and settings.

The service menu shows available updates. Wait for jobs to finish, then select **Upgrade now**. For installs and upgrades, DSH resolves the version on the official PyPI index. Downloads follow the workspace mirror policy in `download-sources.toml` and fall back to PyPI if a mirror fails.

For Desktop updates, follow the prompts to quit and restart the app. On Windows, press **Ctrl+Q** to quit. Closing the window only hides the app.

</details>

[Make your first short film](https://github.com/ThinkFlowLab/OpenDirector/blob/main/docs/guides/user-guide.md) · [OpenDirector website](https://thinkflowlab.github.io/OpenDirector/en/) · [GitHub](https://github.com/ThinkFlowLab/OpenDirector)
