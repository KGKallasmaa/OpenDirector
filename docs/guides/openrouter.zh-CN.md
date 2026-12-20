# OpenRouter

OpenRouter 提供统一的 API Key 和接入地址（`https://openrouter.ai/api/v1`），可在 OpenDirector 中接入对话、图片生成/编辑以及异步视频生成模型，默认预置 Meta Muse Image 2（`meta/muse-image-2`）和 Meta Muse Video 2（`meta/muse-video-2`）。

## 配置步骤

1. 打开 **设置 → 模型**，切换到 **对话**、**图片** 或 **视频** 分类。
2. 点击 **添加服务** 并选择 **OpenRouter**：
   - **对话**：使用 OpenAI 兼容协议（`/chat/completions` 与 `/models`），默认地址 `https://openrouter.ai/api/v1`。
   - **图片**：使用 `openrouter` 协议（`/images` 与 `/images/models`），默认预选 `meta/muse-image-2`。
   - **视频**：使用 `openrouter` 协议（`/videos` 与 `/videos/models`），默认预选 `meta/muse-video-2`。
3. 填入你的 OpenRouter API Key（Bearer 鉴权）。
4. 可选：点击 **获取模型** 读取 OpenRouter 目录中的全部图片或视频模型；在视频模型的 **参考与输出能力** 中点击 **读取服务声明**，即可拉取单个模型支持的分辨率与时长。

如需使用区域节点，可在 **高级连接设置** 中填写 `https://us.openrouter.ai/api/v1` 或 `https://eu.openrouter.ai/api/v1`。

## 图片生成与编辑

- 请求发往 `POST /images`，携带 `model`、`prompt`、`n`、`output_format`、`response_format`、可选 `aspect_ratio` 以及最多 10 张 `input_references` 参考图（PNG、JPEG、WebP 或 GIF，单张不超过 20 MB）。
- 图片输出尺寸保持 `auto`（仅提供并发送 `aspect_ratio` 画幅比例，具体像素尺寸由所选 OpenRouter 模型决定，不宣传固定像素尺寸）。
- 同时支持 `b64_json` 与 `url` 响应，并根据实际图片字节签名确定保存格式。

## 异步视频生成

- 请求发往 `POST /videos`，携带 `model`、`prompt`、`duration`、`resolution`、可选 `aspect_ratio`、`generate_audio`，并按模型与模式传递 `frame_images` 或 `input_references`：
  - `meta/muse-video-2` 支持文本、图片、视频和音频 `input_references` 参考输入，支持 `720p` 与 4–30 秒时长，不支持首尾帧槽位。
  - 其他支持首尾帧的 OpenRouter 视频模型在首尾帧模式下传递 `frame_images`（`first_frame` / `last_frame`），在参考模式下传递 `input_references`。
- 轮询会使用 OpenRouter 返回的受信任 `polling_url`（包含 `us.openrouter.ai` 与 `eu.openrouter.ai`），并写入本地恢复缓存；中断或重启后恢复原任务时不会重复提交计费请求。
- 优先使用预签名存储链接（`urls`），不携带密钥并经公网地址校验下载，连接修改后仍可恢复结果；未提供时回退至受信任 OpenRouter 源（`unsigned_urls` 或 `/videos/{id}/content`）并携带 Bearer 鉴权下载。
- OpenRouter 暂不提供统一的视频远端取消接口；停止已提交任务仅终止本地等待，并明确提示远端取消未确认，需在 OpenRouter 控制台核对任务状态与费用。
