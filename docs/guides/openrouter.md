# OpenRouter

OpenRouter provides a single API key and endpoint (`https://openrouter.ai/api/v1`) for chat, image generation and editing, and asynchronous video generation, including Meta Muse Image 2 (`meta/muse-image-2`) and Meta Muse Video 2 (`meta/muse-video-2`).

## Setup

1. Open **Settings → Models** and select **Chat**, **Image**, or **Video**.
2. Click **Add service** and choose **OpenRouter**:
   - **Chat**: uses the OpenAI-compatible `/chat/completions` and `/models` endpoints at `https://openrouter.ai/api/v1`.
   - **Image**: uses the `openrouter` protocol (`/images` and `/images/models`) with `meta/muse-image-2` preselected.
   - **Video**: uses the `openrouter` protocol (`/videos` and `/videos/models`) with `meta/muse-video-2` preselected.
3. Paste your OpenRouter API key (`Authorization: Bearer`).
4. Optional: click **Fetch models** to discover all image or video models listed by OpenRouter, or open a video model's **References and output** section and click **Read service declaration** to load its supported resolutions and durations.

Regional endpoints (`https://us.openrouter.ai/api/v1` and `https://eu.openrouter.ai/api/v1`) are also supported under **Advanced connection settings**.

## Image generation and editing

- Requests are sent to `POST /images` with `model`, `prompt`, `n`, `output_format`, `response_format`, optional `aspect_ratio`, and up to 10 `input_references` images (PNG, JPEG, WebP, or GIF, up to 20 MB each).
- Image output sizing stays `auto` (only `aspect_ratio` is advertised and sent; exact pixel dimensions are chosen by the selected OpenRouter model).
- Both `b64_json` and `url` responses are supported, and the saved file extension follows the decoded image signature.

## Asynchronous video generation

- Requests are sent to `POST /videos` with `model`, `prompt`, `duration`, `resolution`, optional `aspect_ratio`, `generate_audio`, and either `frame_images` or `input_references` depending on the model and mode:
  - `meta/muse-video-2` uses `input_references` (text, image, video, and audio references) at `720p` for 4–30 seconds and does not expose first/last frame slots.
  - Other OpenRouter video models that accept keyframes support `frame_images` (`first_frame` / `last_frame`) in first/last frame mode and `input_references` in reference mode.
- Polling follows the trusted `polling_url` returned by OpenRouter (including `us.openrouter.ai` and `eu.openrouter.ai`), persisted in the local recovery cache so interrupted jobs resume without resubmitting.
- Pre-signed storage URLs (`urls`) are preferred and fetched without credentials using public-address pinning so result downloads remain recoverable even if the connection is edited; trusted OpenRouter origins (`unsigned_urls` or `/videos/{id}/content`) are used as fallback with the configured Bearer token.
- OpenRouter does not expose a unified remote video cancellation endpoint; stopping a submitted video job cancels local waiting and marks remote cancellation unconfirmed so you can verify status and billing in OpenRouter.
