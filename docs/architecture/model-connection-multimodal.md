# Multimodal model connections

## 摘要（中文）

同一 API Key 往往同时提供语言、图片、视频、语音模型，但当前配置流程是「按模态建服务」：语言、图片、视频、音频各填一次地址与密钥、各自发现模型、各自保存。本文设计「连接（connection）」为第一次类对象：一次填写地址与凭据，按模态分别确定协议、发现并分组模型，一次保存为多个 `model-configs`；同一地址的模态共享一个 `providerId`，已知供应商要求不同地址的模态自动另存为独立连接。本文描述设计，并在「Delivered scope」中记录当前已交付的范围。

Status: implemented for the settings entry point and the first-run wizard's model step; the business CLI still uses the per-kind form (see “Delivered scope”).

## Delivered scope

Implemented in this repository:

- `POST /api/model-configs/discover-many` and `POST /api/model-configs/connections`, backed by
  `ModelCatalog.discover_many` / `ModelCatalog.save_connection` (`packages/core/src/opendirector/application/providers/model_catalog.py`)
  and `ModelConfigs.save_connection` (`packages/core/src/opendirector/infrastructure/model_configs.py`).
- Per-kind saving now replaces only rows of that kind, so a connection can grow kind by kind without
  dropping its peers (`save_many` filters `previous` by kind).
- `src/canvas/ModelConnectionForm.tsx`, opened from Settings' per-kind `Add service` form and the
  first-run wizard's model step (`multiModal`). Each modality's protocol and address are
  preselected by exact match against configurations already saved at the entered address, else by
  the matching provider preset for that address or its host; a modality with a single protocol
  shows it as text instead of a one-item choice. For Alibaba Cloud Model Studio (Bailian), the
  unified `bailian-beijing` preset spans agent, image, video and audio, using the native
  `bailian_image` and `bailian_audio` protocols alongside `openai` and `happywan_video`.
  Selecting this preset in the multi-modal `Add service` form renders all four modality sections
  inline in the same form, carrying the workspace or canonical address and key into one save; the
  former `Configure all modalities with one API key` step is gone. Other provider presets keep
  `Configure other modalities too`.
- The Model Studio inline form selects one random default preset model per modality
  (`randomModelChoice()`) and leaves the other preset models unchecked but manually selectable;
  `Add manually` accepts a custom model id for any modality in the UI; saving image, video, or
  speech configs still validates the supported media model ids, while chat accepts out-of-preset
  agent ids. Its modality selections are marked
  initialized, so discovery preserves the current checked preset models while adding returned ids
  as unchecked options. Outside this inline form, multi-modal connection discovery selects one
  random returned model on a modality's first discovery when `singleDiscoverySelection` is set,
  otherwise selects every returned model; later discoveries keep explicitly selected ids and drop
  auto-selected ids that are no longer returned; models explicitly selected before opening the form
  are preserved.
- Enabling a modality or switching its protocol fetches that modality's models without pressing
  `Fetch models`. A quiet failure leaves the manual button as the recovery path.
- Discovery and saving group modalities by their resolved address. Outside the inline form, a
  successful first discovery selects one random returned model when `singleDiscoverySelection` is
  set (or all returned models otherwise); models declared by the matching provider preset but not
  returned by that discovery are still listed for convenience, marked `Unverified`, and are not
  auto-selected. The inline Model Studio form instead keeps its checked preset defaults. Later
  discoveries keep explicit selections while they are returned or declared by the preset, and drop
  auto-selected ids the new result no longer returns. Saving a pass that resolves to several
  addresses creates one connection (`providerId`) per address, sends the entered key to each, and
  reports the merged receipt; retrying a failed modality reuses the connection of its own address.
- Reusing a saved connection from the settings list keeps the single-kind form and hides `Configure other modalities too`, so it does not create a second connection for the same address.
- Tests: `tests/python/providers/test_model_catalog.py` (discovery isolation), `tests/python/providers/test_model_configs.py`
  (one providerId across kinds, partial failure, retry reusing the connection, rejected input),
  `tests/python/providers/test_bailian.py` (native Bailian image/audio protocols and unified preset),
  `tests/web/providers/providerPresets.test.ts` (preset protocols and default model selection), and the
  browser workflows `tests/browser/model_connection.mjs` and
  `tests/browser/providers/model_select_all.mjs`.

Not delivered yet: CLI/agent tool parity and adding a missing kind to an existing connection through
the multi-modal step.

## Problem

Configuration is currently kind-scoped end to end:

- UI: `src/canvas/ModelServiceForm.tsx` holds one `kind`; entering the first-run wizard for a MiniMax account with text, image, video and speech models means repeating the same URL and key four times.
- Discovery: `POST /api/model-configs/discover` takes a single `kind` and derives one protocol via `connection_fields()` (`packages/core/src/opendirector/domain/model_connection.py`), so `/models` is read under one protocol only.
- Save: `POST /api/model-configs/batch` accepts one `kind` plus `modelIds` (`apps/api/src/opendirector_api/main.py`).

The storage layer already models the missing concept: `providerId` groups configurations of different kinds that share `url`, `apiKey`, `connectionType`, `authMode` and `proxyMode` (`packages/core/src/opendirector/infrastructure/model_configs.py`). Today a user can only reach a shared connection by editing an existing configuration, never by creating one.

## Goals

1. One form fills address, authentication, proxy mode, capability-check policy, then adds models for several kinds in one pass.
2. Everything saved at one address in that pass belongs to one `providerId`, so later credential edits apply to all of its kinds. Modalities that a known provider serves at another address become separate connections in the same pass, each explained in the form before saving.
3. Model ability remains per-kind: a connection is not a claim that every model supports every operation.
4. Partial success is explicit: the user sees which kinds saved, which were rejected and why, and can retry only the failed part.
5. UI, CLI and agent tools keep using the same application service; no entry point gets a private shortcut.

Non-goals: protocol guessing beyond matches against saved configurations and known provider presets (exact address first, then a unique protocol on the same host; self-hosted servers are not probed), cross-kind capability inference from model names, rewriting stored configurations. Voice connection ids derived from credentials change to a key-derived comparison key; keyless legacy selections remain readable through a verifiable pre-change id, while keyed ones must be selected again instead of being silently migrated.

## Object model

```
Connection (draft or stored providerId)
  url, apiKey, connectionType, authMode, proxyMode, capabilityAutoCheck
  └── KindEntry (kind, protocol, modelIds[])          # one per kind in this pass
        └── ModelConfig (existing object, unchanged)   # id, kind, modelId, protocol, ...
```

- A connection is identified by `providerId` only after the first successful save; drafts never persist identity.
- `protocol` stays on the kind entry, not on the connection: `openai` for agent/image/audio and `minimax_video_v2`/`kling_video`/`bigmodel_video`/`vllm_omni` for video are not interchangeable.
- A connection may exist with only some kinds configured. Missing kinds are absent, not empty.

## Discovery

For each kind the client asks the server to discover models for that kind's candidate protocol:

- `openai` kinds use `GET {url}/models` through `read_service_models()` (`packages/core/src/opendirector/integrations/model_capabilities.py`).
- Built-in-declaration protocols (`minimax_video_v2`, `kling_video`, `bigmodel_video`, `higgsfield_open`) return the declared list without a network call, as they do today.
- Model ids that appear in several kinds are kept per kind; a shared id is not evidence of shared input rules.

New endpoint: `POST /api/model-configs/discover-many` with `{url, apiKey, connectionType, authMode, proxyMode, kinds: [{kind, protocol}]}` returning
`{results: [{kind, protocol, models: [id], error: null | {code, message}}]}`. The client groups kinds
by resolved address and sends one request per address.

Rules:

- One kind failing does not abort the others; each result carries its own error.
- A request issued after the address, authentication or proxy changed is ignored when it returns;
  results are applied only if the kind's latest request still matches.
- The form renders the error from `code` with a localized message; the raw domain `message` is diagnostic only and is never shown.
- Total discovery is bounded (kinds requested, response sizes, timeout) so a hung upstream cannot block the form.
- The draft is never written to disk; a failed discovery leaves configuration untouched (same contract as `read_service_models` today).

## Save

New endpoint: `POST /api/model-configs/connections` with
`{url, apiKey, connectionType, authMode, proxyMode, capabilityAutoCheck, providerId?, entries: [{kind, protocol, modelIds, modelOptions?}]}`.

The client groups entries by resolved address and calls the endpoint once per address, carrying that
address's key and, on retry, the `providerId` returned for that address when it saved.

Server behavior:

1. Validate the connection once (`model_fields`, `connection_fields` per entry).
2. Allocate or reuse `providerId`.
3. Save each entry through the existing `save_many()` path so per-kind rules, duplicate checks and capability declarations still apply.
4. Apply the connection fields to every peer carrying that `providerId`, as `save()` already does.
5. Return `{providerId, saved: [ModelConfig], rejected: [{kind, code, message?}], kinds: [kind]}`. `message` is a diagnostic kept on the receipt and is never rendered.

Failure semantics: entries are independent commits. A rejected entry (invalid model id, missing capability declaration, key rejected for that kind) does not roll back the saved ones; the response reports both sets with its diagnostic `message`, and the UI renders a localized reason from `code` and offers "retry failed kinds". A retry sends the `providerId` of the address that saved only when that address received a receipt; an address that never saved has no connection to reuse, so its retry omits `providerId` instead of sending an empty id. This must not be described as all-or-nothing success. When every entry of one request is rejected the endpoint answers 400 with code `connection_entries_rejected` and no receipt; the client records those modalities as rejected with that code, so the localized reason and the retry action appear. A request-level failure (a network error or any other failed response without a receipt, such as a 503) records the attempted modalities as pending rejections with code `request_failed` and its own localized reason, still without a fabricated server receipt. Receipts, pending rejections, the connection draft fields (address, key, authentication mode, connection type, proxy mode, capability auto-check), and per-modality draft entries are lifted into the parent form state, so leaving and reopening the multi-modal step keeps the saved and rejected modalities and the connection settings for retry; a retried save therefore carries the same connection fields as the partial pass and does not overwrite already-saved peers with defaults. Editing the service form's address, API key, authentication mode, connection type or Next Labs token, or choosing another provider or reusing another saved connection, after going back discards that resumed multi-modal state; editing the multi-modal step's address, API key, authentication mode or connection type also discards its receipts and pending rejections; editing the proxy mode, capability auto-check, model selection or per-model options keeps the retry receipts and pending rejections and the identity fields (address, key, authentication mode, connection type) of the draft that produced them; the parent form's new proxy and auto-check values override the retained modal draft, while the modal's own per-kind draft selections (protocol, model ids, options) are retained rather than replaced by the parent form's current address models, so the reopened step shows the parent's new proxy and auto-check values on the retained modal address with the modal's own per-kind selections, and a retry of an address that already saved still sends its `providerId`. The connection type chosen in the multi-modal step is carried into the parent state when going back so it is not lost by such an edit. A pass retains the receipts of the addresses it does not send and drops from them the kinds it resends, and a pass that resends kinds to an address that already has a receipt keeps that receipt's saved rows and rejections for kinds it does not resend while replacing only the resent kinds with the new result, so a retry that fails again keeps the other address's receipt, a partial retry still counts and reports every modality already saved at that address, and a retry whose modality now resolves to another address replaces its stale rejection instead of leaving the form incomplete. A pass that saved nothing prints no saved count.

Replay: the request carries no operation id. Replaying a save without `providerId` allocates a new connection; replaying with the returned `providerId` reuses it. The endpoint is not idempotent on its own.

## Capability checks

- `capabilityAutoCheck` stays a connection-level default but each model keeps its own availability record (`docs/guides/model-availability.md`).
- A saved model never blocks on capability probing; probing failure produces an explainable unavailable state, not a failed save.
- Video entries keep explicit `videoCapabilities` requirements; a connection with video models still needs output declarations or manual configuration.

## UI flow

1. Settings' per-kind `Add service` form remains the entry, and the first-run wizard's model step
   uses the same form. For Alibaba Cloud Model Studio (Beijing), all four modality sections appear
   inline with one preset model selected each and `Save service` / `Save and continue` saves them
   together; other presets offer `Configure other modalities too`. After fetching models a
   non-inline form offers a per-selected-row `Current` / `当前` choice; saving the chosen model
   continues directly to harness setup, and for the inline Model Studio form the first saved chat
   model becomes primary.
2. `Configure other modalities too` carries the address, key, connection type and the current
   modality's protocol and model selection into the multi-modal step. Nothing has to be re-entered.
3. Each enabled kind in that step shows a protocol. It is preselected from an exact match with
   configurations already saved at the entered address (the first such configuration in the
   catalog), otherwise from the provider preset for that address, otherwise a unique protocol that
   the presets give the same host. A resolved preset address that differs from the entered one is
   shown on the kind, so the split is visible before saving. Changing the address re-matches kinds
   whose protocol was not chosen by hand, including falling back to the default when the new
   address matches nothing. A kind that supports a single protocol renders it as text, not a
   one-item dropdown.
4. Enabling a kind, switching its protocol, or pressing `Fetch models` discovers models. The first
   two happen quietly in the background; `Fetch models` fetches all enabled kinds and reports
   failures in place. Each section shows its own models, selection count and error. If the form
   did not initialize its selections, a successful first discovery selects one random returned id
   when `singleDiscoverySelection` is set, or every returned id otherwise; initialized forms such
   as the inline Model Studio form keep their checked preset defaults. Models declared by the
   matching provider preset but absent from that result are merged into the list marked
   `Unverified` and stay unchecked unless already selected; the user may select them deliberately.
   Later discoveries keep explicitly selected ids and retain an auto-selected id only when the new
   result still returns it; a dropped auto-selected preset stays listed, unchecked, and marked
   `Unverified`.
5. Selecting models across sections enables one `Save connection` action; the footer reports
   `Will enable N models` (pluralized) for the current selection. Saving groups the selection by
   resolved address.
6. The save receipt lists the saved kinds and, for rejected kinds, a localized reason with a
   `Retry failed modalities` action that reuses the returned `providerId`.
7. `Back to the service form` returns to the single-kind form with its input intact.

Saving one modality without opening the multi-modal step keeps the existing `saveMany` path.
Existing single-kind editing stays available for configurations that are not part of a connection
and for self-hosted servers.

## Bilingual and accessibility

- Every new message key ships in `zh-CN` and `en-US`; stable values (`providerId`, kind ids, protocol ids) are never translated.
- Count messages that vary by number use ICU plural forms; rejected entries render a localized reason
  from their `code`, with a generic localized fallback for unknown codes.
- Per-kind discovery errors are rendered from their `code`; the domain message is not shown.
- The save footer and the partial-failure list are announced via `role="status"`/`role="alert"`.

## Testing

- Application tests: connection save creates one `providerId` across kinds; credential edit propagates to peers; duplicate model ids within a kind rejected; partially failing entries report saved/rejected sets and stay retryable.
- Preset tests: `tests/providerPresets.test.ts` covers saved-configuration precedence, exact provider addresses, unique same-host protocols, ambiguous hosts and the default fallback.
- Discovery tests: one kind returning HTTP 401 while another succeeds; built-in declaration protocols skip the network; oversized responses rejected.
- Browser workflow: `tests/browser/model_connection.mjs` configures several kinds through one connection against the isolated fixture and asserts they share one `providerId`, including a per-kind failure and a retry. It also covers editing the parent service form after going back and reopening the multi-modal step, asserting the edited address, authentication, proxy, auto-check and model selection replace the stale draft and its modality selections, and that non-identity parent edits after either a saved partial receipt (a rejected entry alongside saved rows) or a pending request-level rejection retain the modal's own per-kind selections on the retained modal address instead of substituting parent-address models. `tests/browser/providers/model_select_all.mjs` covers the first-run wizard current-model choice, harness landing, persisted assistant selection and bilingual labels. It also enables modalities without pressing `Fetch models`, checks a MiniMax `/v1` account resolves video to `/v2` with the model returned by discovery selected, and asserts one save pass at different addresses yields separate connections. Enabling chat, image and audio at the MiniMax `/v1` address selects the ids the mocked discovery returned while every preset model it did not return (`MiniMax-M4`, `MiniMax-M3.1-Flash`, both `MiniMax-H3-Image` variants and both `speech-2.8` variants) stays listed, unchecked and marked `Unverified`. A fully rejected address keeps its retry action, its retry sends no `providerId`, and a corrected model saves on that retry. In the split-address pass a retry that fails again keeps the other address's saved receipt, and a retry that resolves to the saved address closes the form with both modalities on one connection. Assertions and cleanup use the configuration ids present before the script starts, so it can run after the provider-settings workflow on one fixture; the final sweep removes only rows at the script's own addresses that appeared after that snapshot.

## Compatibility and rollout

- Existing per-kind endpoints and configurations keep working; no stored `providerId` is rewritten and no project content is migrated.
- Voice connection ids are now key-derived. The previous id is exposed as `legacyConnectionId` only when it can be recomputed without the API key; frozen jobs and stored selections carrying it are still accepted. Old keyed selections cannot be verified and must be made again.
- The connection entry point is wired to the application service (`ModelCatalog`); the per-kind CLI and agent tools keep their existing entry points.
- Open question: whether `audio` and `vision` kinds should appear in the default multi-kind discovery, or only after the user picks a task that needs them.
