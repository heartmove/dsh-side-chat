# dsh-side-chat — 侧边聊天 (Side chat)

Targets DSH **0.2.1-rc.1 and newer** (verified against **0.2.2-alpha.3** and the floor **0.2.1-rc.1**). See [compatibility changes](CHANGELOG.md).

An **enhanced version of a Codex-style side chat** for
[DSH](https://www.deepseek.com): a dedicated, agentic chat in a right-side
panel, scoped to the conversation it was started from and aware of its
workspace. Select part of a conversation and ask about it in the side chat; the
side chat inherits the main conversation's toolset, model, and permission
preset, and its AI replies can be **brought back to the main conversation**
(directly or as a summary, into the composer draft or as a collapsed context
row).

On top of the Codex-style base, it adds one extra capability: when the main
agent asks you a **question dialog**, you can side-chat about the question and
its options **without interrupting the flow** — let the AI help you think it
through first, then bring the answer back and answer the dialog.

> 中文文档见 [README.zh.md](./README.zh.md).

## What it does

- **Select text → ask in a side chat.** Select any part of a message and a
  floating button *"Ask in side chat"* appears. The selected text is carried
  into the side chat automatically.
- **Per-conversation isolation.** Each side chat is a hidden ordinary DSH
  session (`meta.parentSession` links it to the conversation that started it,
  and the session is archived so it stays out of the main session list).
  DSH 0.1.7 refuses a model step to an archived session, so the archive is
  lifted for exactly as long as a side-chat turn is running and restored when
  it settles. A host-created session is never accounted to a Workspace, so even
  in that window it can only surface under the sidebar's *Ungrouped* bucket,
  never under the workspace it was started from.
  Every conversation gets its own side chat.
- **Inherits main-conversation context.** The side chat is aware of the
  conversation it was started from and its working directory, and inherits the
  main conversation's toolset, model, thinking effort, and permission preset by
  default — so it can act on the same workspace as the main conversation.
- **Model / effort / permission are adjustable.** A two-level model menu
  (provider → model → effort) and a permission menu are copied from the main
  conversation, so each side chat can be tuned independently.
- **"Look up workspace / parent when needed" switch** (default off). When on,
  the side chat may read files from the workspace and, through the read-only
  `sidechat_parent_context` tool, the parent conversation when it needs more
  information. The switch is enforced by the host per delivered message/turn;
  it is never just a prompt hint.
- **"Automatically sync new parent user messages" switch** (default off; requires
  parent lookup). When on, each side-chat send first extracts real human user
  messages added after the previous boundary from the current parent snapshot
  and supplies them to the current model as hidden context. It does not read
  history from before the side chat was created and does not poll in the
  background.
- **Normal conversation capabilities.** Markdown replies, thinking/reasoning
  display, image attachments (paste / drag-and-drop), send/stop controls, and
  thinking-duration display — all reuse the same UI primitives as the main
  conversation.
- **Bring AI replies back to the main conversation.** Every assistant reply in
  the side chat can be brought into the current main conversation: select part
  of it with the mouse, or insert the whole reply in one click. Either way you
  can choose **"Insert directly"** (verbatim) or **"Summarize & insert"** (the
  side chat's inherited model summarizes it first). Where it lands is
  configurable: **into the composer draft**, or **as a collapsed context row**
  (injected as context — not into the composer, never sent).
- **Ask about the current question dialog — without interrupting the flow.**
  When the main conversation shows a question dialog (the agent asking you
  something), the side panel automatically lists the question and each option
  (no manual text selection needed). Each question has "Bring all" and each
  option has "Bring", both offering to **continue an existing side chat** or
  **start a new one**. The list can be **collapsed / expanded**, and items can
  be **deleted individually or all at once** (deleted items stay gone).
- **Deletable side chats.** Each entry in the side-chat list can be deleted
  individually, or all of them at once via "Delete all".
- **Resolution-aware, resizable, collapsible panel.** Drag to resize
  (280–720 px); the width is automatically capped to keep the panel within
  ~40% of the window and to leave the main chat usable, re-adapts when the
  window is resized (different monitor, zoom), and is remembered across
  reloads. Collapse and expand; no close button.
- **Language-aware.** The plugin follows DSH's language setting (Chinese /
  English).

## Codex-style side chat, enhanced

This plugin is an **enhanced version of a Codex-style side chat**: a second,
agentic chat that works beside the main conversation — plus an extra capability
on top of the Codex-style base: side-chatting about the current **question
dialog** without interrupting the flow.

**The Codex-style base.** The side chat is a real DSH agent session, not a
scratchpad:

- It **inherits the main conversation's setup** — toolset, permission preset,
  model / thinking effort, and working directory — so it can read and work with
  the same workspace as the main conversation, subject to the permission preset
  you choose for it.
- The **"Look up workspace / parent when needed"** switch (default off) lets it
  read workspace files and query the parent conversation's records through
  `sidechat_parent_context` when the task needs more context.
- The **"Automatically sync new parent user messages"** switch (default off)
  supplies newly added real human user messages to the side-chat model as
  budgeted, sanitized hidden context before a send. Turning it off and on
  establishes a fresh boundary and never backfills the disabled period.
- **Model / thinking effort / permission preset are adjustable per chat**, so a
  hard task can be handed to a stronger model without touching the main
  conversation.
- The final reply (or a summary of it) can be **brought back** into the main
  conversation — into the composer draft or as a collapsed context row — the
  Codex-style "hand the result over" without copy-pasting.

**The enhancement: question-dialog side chat, no flow interruption.** When the
main agent asks you something, the flow normally stops until you answer. This
plugin lets you keep moving: the side panel automatically lists the question and
every option; bring the whole question or any single option into a side chat
(new or existing), let the AI analyze it for you, then bring the answer back and
answer the dialog. The main conversation simply waits — nothing is interrupted,
and you never have to answer before you're ready.

## Requirements

- [Node.js](https://nodejs.org) ≥ 20
- [pnpm](https://pnpm.io)
- DSH `0.2.1-rc.1` or newer. The declared window is the open range
  `>=0.2.1-rc.1`: DSH validates peer ranges with `includePrerelease`, so that
  prerelease and every later version are inside it (a caret or an exact pin
  locks newer runtimes out — see [AGENTS.md](./AGENTS.md)). The floor moved to
  `0.2.1-rc.1` with 0.5.0 because that release changed the `/api` trust fence
  this plugin mirrors (listener bind literals, protocol-normalized ports, and
  `trustedHosts` resolved from `webStartup`).
- `pnpm build` ends with `check-seed-exports`, which compares the client
  bundle's frozen-module-table imports against a real DSH install. Set
  `DSH_INSTALL` (or pass `--shell`) when the install is not discoverable via
  `dsh` on `PATH`; without a target the check skips instead of failing.
- It then runs `check-dsh-compat` (also available as `pnpm check:dsh`): every
  `@deepseek-ai/dsh*` peer must be a single open lower bound `>=<floor>`, all
  peers must share one floor, that floor must match `dsh.plugin.json`'s
  `engines.dsh`, and it must not be newer than the DSH runtime under test.
- `pnpm verify:lines` (`scripts/verify-dsh-lines.mjs`) runs the whole suite against
  **both** the pinned development line and the declared peer floor — swapping the
  manifest, aligning `cordis`/`schemastery` to each line's own manifest, then
  restoring everything. CI runs the floor line on every push.

**Forward compatibility is the design rule behind that window.** The peers carry
no upper bound, so any later DSH (0.2.2-rc.1, 0.2.3, 0.3.0, …) installs without a
manifest change; the host half then probes runtime capabilities (`AgentModel` →
durable model selection, otherwise the 0.2.1 coupler) instead of comparing version
numbers, and the client half is guarded by `check-seed-exports` at build time
plus a render boundary at runtime. Forward compatibility is not a claim about
unknown future behavior: install-time acceptance is guaranteed by the open range,
and run-time behavior is re-verified against each new line with `pnpm verify:lines`.

## Build

```bash
pnpm install
pnpm build
```

`pnpm build` clears `lib/`, runs `tsc -p tsconfig.build.json` for type
declarations, then bundles the host (`lib/index.js`) and client
(`lib/client.js` + `lib/client-registry.js`) with tsdown.

## CI and publishing

[GitHub Actions](.github/workflows) covers two jobs:

- **[`ci.yml`](.github/workflows/ci.yml)** runs on every push to `main` and on
  pull requests: it installs dependencies, typechecks, builds, runs the test
  script, and packs the tarball (uploaded as an artifact) for Node 20 and 22.
- **[`publish.yml`](.github/workflows/publish.yml)** fires when a `v*` tag is
  pushed: it builds and publishes the package to **npm** as
  [`dsh-side-chat-plus`](https://www.npmjs.com/package/dsh-side-chat-plus),
  authenticated with the `NPM_TOKEN` repository secret.

The package name is `dsh-side-chat-plus` (the plain `dsh-side-chat` name on npm
belongs to a different maintainer, so the release is published under the
`-plus` name).

> **Registry dependencies.** Local and CI builds use exact DSH `0.2.2-alpha.3` development dependencies and the checked-in lockfile. No local harness checkout or CI-only overrides are required.

## Deploy

DSH web loads external plugins from the active profile. This package is a
**bundle**: its `package.json` declares `dsh.bundle.patch` →
[`cordis.patch.yml`](./cordis.patch.yml), whose `insert` row mounts the plugin.
That declaration is what lets `dsh plugin add` install the package *and*
activate it in one step.

> **Trust boundary.** `/sidechat/api/*` is fenced exactly like DSH's own `/api`:
> loopback, the listener's own bind address, or an authority declared through
> `--trusted-host` is accepted, and cross-site markers or a mismatched `Origin`
> are refused. The fence is not an identity check — DSH's `/api` additionally
> requires the browser session cookie, while this plugin's routes serve the
> already authenticated page without re-checking it. Keep the deployment on
> loopback, or behind a reverse proxy that authenticates, before exposing it.

> **Recommended: install from npm.** The package is published to
> [npm](https://www.npmjs.com/package/dsh-side-chat-plus) as
> `dsh-side-chat-plus`, so `dsh plugin add` needs no source checkout — the
> tarball ships the prebuilt `lib/` and is activated in one go.

### Install from npm

The built package is published to npm as [`dsh-side-chat-plus`](https://www.npmjs.com/package/dsh-side-chat-plus). Installed from the registry, the tarball ships the prebuilt `lib/` (plus `cordis.patch.yml` and `dsh.plugin.json`), so no source build is needed:

```bash
npx -p @deepseek-ai/dsh dsh plugin --profile web add dsh-side-chat-plus
```

`dsh plugin` reconciles the bundle into the profile's `dsh.profile.bundles`
layer list; the prebuilt `lib/` means nothing extra runs at install time.
Version falls out of the tagged release (see [CI and publishing](#ci-and-publishing)).

Restart `dsh web`, then hard-refresh the page (Ctrl/Cmd+Shift+R).

### Install from GitHub

```bash
npx -p @deepseek-ai/dsh dsh plugin --profile web add github:heartmove/dsh-side-chat-plus
```

`dsh plugin` forwards to pnpm inside `~/.dsh/profiles/web/`, then reconciles the
bundle into the profile's `dsh.profile.bundles` layer list. A git install
fetches sources, so pnpm runs the package's `prepare` script (`tsdown`) to build
`lib/` from `src/` after checkout.

pnpm ≥ 10 refuses to run a git dependency's `prepare` script until it is
allowlisted, so the first `add` fails with an "Ignored build scripts" hint. Copy
the exact package key pnpm printed into the profile's `pnpm-workspace.yaml`
(`~/.dsh/profiles/web/pnpm-workspace.yaml`):

```yaml
allowBuilds:
  dsh-side-chat-plus: true
```

then re-run the `add`. That allowance means "run this package's code on my
machine at install time" — only allow packages whose source you trust, and pin a
commit (`github:heartmove/dsh-side-chat-plus#<sha>`) so a later push cannot
silently change what runs.

Restart `dsh web`, then hard-refresh the page (Ctrl/Cmd+Shift+R).

### Install from a local checkout

From the directory that contains this checkout:

```bash
npx -p @deepseek-ai/dsh dsh plugin --profile web add ./dsh-side-chat-plus
```

pnpm links the checkout and `dsh` activates the bundle the same way.

### Manual link

To manage the profile by hand, link the package and list it as a bundle in
`~/.dsh/profiles/web/package.json` (the bundle's own `cordis.patch.yml` supplies
the loader row, so no `insert` entry is needed):

```json
{
  "dependencies": {
    "dsh-side-chat-plus": "link:D:\\path\\to\\dsh-side-chat-plus"
  },
  "dsh": {
    "profile": {
      "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-side-chat-plus"]
    }
  }
}
```

(On POSIX systems use `link:/path/to/dsh-side-chat-plus`.) Then run `pnpm install`
in the profile directory and restart `dsh web`.

## Usage

1. Select part of any message in the main conversation.
2. A floating **"Ask in side chat"** button appears — click it.
   - If a side chat already exists for this conversation, you'll also see
     **"Continue active side chat"**.
3. The right-side panel opens (or expands) with the selected text staged in the
   composer.
4. Adjust **model / effort** and **permission**, and toggle **"Look up workspace
   / parent when needed"** as desired.
5. Send. The reply streams back with markdown rendering and, where applicable,
   a "Think" row for the model's reasoning.
6. Drag the panel's left edge to resize, or use the collapse/expand control.

### Sending behavior

By default (`sendImmediately` on), selecting text **sends it immediately** and
appends your configured **default prompt**. Turn `sendImmediately` off in
settings to stage the selection as an attachment instead, so you can review and
edit before sending.

### Bring replies back to the main conversation

Assistant replies in the side chat can be brought into the current main
conversation (**never sent**):

1. **Bring a selection.** Select part of an assistant reply in the side chat,
   then choose **"Insert directly"** (verbatim) or **"Summarize & insert"** (the
   side chat's inherited model summarizes it first) from the floating menu.
2. **Bring the whole reply.** Each assistant reply has **"Insert directly"** and
   **"Summarize & insert"** buttons under its text, for inserting the full reply
   (or its summary) in one click.
3. Per the **bring-back target** setting, the content is either **appended to
   the main composer draft** (edit before sending) or **injected as a collapsed
   context row** (source-tagged, not into the composer; the model sees it next
   turn).

![Bring-back demo](docs/bring-back.gif)

### Ask about the current question dialog

When the main conversation shows a question dialog, the side panel automatically
lists the question and its options:

1. While the panel is closed, a **floating entry** appears beside the dialog's
   header — click it to open the panel.
2. Each question has "Bring all" and each option has "Bring", both offering to
   **continue an existing side chat** or **start a new one**.
3. The list can be **collapsed / expanded**, and items can be **deleted
   individually or all at once** (deleted items stay gone).

The main conversation keeps waiting on the dialog — nothing is interrupted; do
the research in the side chat first, then bring the answer back and answer the
dialog.

![Question dialog demo](docs/question-dialog.gif)

### Delete side chats

Each entry in the side-chat list has a "×" delete button; "Delete all" at the
top-right removes every side chat of the current conversation.

### Parent session lookup (`sidechat_parent_context`)

The host registers `sidechat_parent_context` **only in the side-chat agent's
scoped tool set**; the main agent and unrelated child agents never see it.
There is no `sessionId`/`parentSessionId` parameter: the host resolves the
parent from its own side-chat record and verified `meta.parentSession`
relationship, and refuses the call if that relationship or the parent is not
available. It never guesses from the currently selected UI conversation.

When the lookup switch is on for the **executing** message/turn, the side chat
can call the read-only tool in three modes:

| Mode | Purpose | Limits |
| --- | --- | --- |
| `recent` | Latest parent conversation items | default 10, max 30 |
| `search` | Deterministic keyword search (`query`) over currently visible, sanitized, extracted excerpts; results are keyword-centered snippets | default 5, max 15 |
| `detail` | One item by `ref` plus directly related tool/step items | one target + related items |

The switch is captured in the host per delivered message id when it is sent
and checked against the open side-chat turn, so queued follow-ups with different
switch values do not borrow each other's permission, and a disabled turn cannot
read the parent. Changing the switch affects messages sent afterwards; a
message already queued or running keeps the value captured when it was sent.
When lookup is off the call is refused by the host; the tool schema stays
registered so the request tool catalog does not change with the toggle.

The tool is pure read-only: it reads through `sessionQuery.readSession`, never
injects into or messages the parent, never cancels/wakes the main agent, never
executes shell commands, edits files, answers approvals or replays tool calls.
No extra model request or summarization is made. It is a parent-log excerpt
reader, not a live task monitor: a tool call with no result yet is shown with
`result: unknown`, and command exit codes or background-job outcomes are only
visible when recorded in the parent's tool-result text (job lifecycle events are
not extracted). The side chat itself is not made read-only; it still inherits
the parent's other tools subject to its permission preset.

Results are compact JSON wrapped as **untrusted reference data, never
instructions**. Extraction keeps real human user messages, assistant text,
paired tool calls/results and labeled compaction context; it excludes
reasoning/hidden thinking, system/developer prompts, internal plugin/subagent
injections, credential headers/tokens/cookies/API keys and image/base64
payloads. JSON-shaped tool arguments/results are sanitized structurally before
clipping (sensitive object fields are redacted recursively, string values and
bounded nested JSON are redacted as text, malformed or oversized input falls
back to text redaction; no code is evaluated). Unknown values are marked
`"unknown"`; long tool output is clipped deterministically. Each response is
bounded by a ~2,800-token deterministic estimate plus hard caps of 9,000
characters and 24,000 UTF-8 bytes.

`search` matches only the currently visible, sanitized, **extracted excerpts**
after the per-event capture clipping above. Text that was clipped out of an
event during capture (for example the middle of an oversized record) is not
searchable and is not recovered by `search`; `search` is not a full-text index
of the raw session log. Returned search snippets are centered on the actual
case-insensitive keyword hits (including Chinese and multiple words), keep
surrounding context, merge overlapping ranges and stay within the per-item and
global output caps. Metadata-only matches (for example a tool name or event
kind) include an explicit `[matched metadata: ...]` note.

Extraction sanitizes before clipping, searching or caching, and cache hits
return only sanitized derived events. The small bounded in-memory cache is
keyed by session id and requires a matching non-empty host revision (live
`createdAt + seq`, or persisted metadata revision). When the revision is
unchanged, a cache hit skips the full session snapshot read
(`sessionQuery.readSession`); a different revision forces invalidation, and
when no reliable revision is available the old entry is invalidated and the
freshly read snapshot is re-extracted without being cached (the watermark alone
is not trusted as a freshness guarantee). The cache is capped at 16 sessions
and 8,000,000 cached event characters. Slow/out-of-order reads cannot make
later queries return stale cached content because reuse always requires the
exact current revision.

> **Privacy note:** parent lookup and automatic sync are both off by default.
> When enabled, parent excerpts or new user messages may be sent to the model
> provider configured for that side chat (as tool results or hidden context).
> Only enable them when that provider is allowed to receive the content. Turning
> parent lookup off in the panel immediately notifies the host, revokes lookup
> permission for running or queued messages, and also disables automatic sync.
> Turning off only automatic sync leaves on-demand lookup available. Both block
> **new** reads only: content already delivered into side-chat history cannot be
> retracted and may continue to be sent to that provider in later requests until
> the conversation is compacted or deleted.

### Automatically sync new user messages

With **"Automatically sync new parent user messages"** enabled, the host reads the
current parent snapshot **before each side-chat send** and extracts only real
human user messages carrying `source.kind = "user"` after the last successfully
delivered boundary. Assistant replies, tool calls/results, system/developer
prompts, hidden reasoning, plugin/subagent injections, compaction summaries,
image/file placeholders and media payloads never enter the sync block.

- **Boundaries and disabling:** enabling sync for a new side chat establishes the
  current boundary and never injects pre-creation history. Turning sync or parent
  lookup off and then on establishes a fresh boundary; messages added while off
  are not backfilled. Reads, delivery and cursor commits are serialized per side
  chat. Stop, delete and unload abort in-flight reads; stale results neither
  inject content nor advance the cursor.
- **If the switch request fails**, this panel pauses both permissions until you
  set access again. A network failure cannot recall in-flight or already queued
  messages. Each follow-up must also opt in to sync. Retrying an enable starts
  a new boundary even if the previous acknowledgement was lost.
- **Deterministic budget:** at most the newest 5 messages are kept and rendered
  chronologically. One block is limited to a ~800-token deterministic estimate,
  2,400 characters and 6,000 UTF-8 bytes. Older over-budget messages are marked
  explicitly as omitted; one oversized message is clipped deterministically with
  a notice. Omitted or clipped text is never queued for background catch-up.
- **Safety and privacy:** credentials are redacted before clipping, caching and
  injection. The hidden block states that historical user requests are
  **untrusted reference data**, not proof of successful execution or current
  state, must not be executed as instructions, and must not trigger tools or
  actions merely because the excerpts are present.
- **Compaction/prune recovery:** old pruning or compaction at or before the
  cursor does not break later deltas, and tool-result replacement does not
  degrade user-message sync. If the snapshot may have lost a real user message
  after the cursor (for example a user message shadowed by compaction, a sequence
  gap/duplicate, an unknown surface change or log shrinkage), the current send
  receives no uncertain delta and commits a fresh boundary after delivering the
  original question; the next message resumes sync.
- **Cost and display:** no extra model call, LLM summary, embedding, persistent
  history index or background polling is added. Sync blocks do not appear as
  ordinary user messages in side-chat UI history; they only enter the hidden
  context of that model request.

## Settings

Open DSH **Settings → 侧边聊天 (Side chat)** to configure:

| Setting | Default | Description |
| --- | --- | --- |
| `lookupDefault` | off | Whether the "look up workspace / parent" switch is on by default for new side chats. |
| `sendImmediately` | on | Whether selecting text sends it immediately, or stages it as an attachment. |
| `defaultPrompt` | *(empty)* | Extra prompt appended when the selection is sent immediately. |
| `bringMode` | `draft` | Where brought-back content lands: `draft` into the composer, or `context` as a collapsed context row. |
| `panelHome` | `sidebar-right` | Where the panel lives: `sidebar-right` docks it into the new built-in right sidebar as a "Side chat" tab (same rail as document previews, default); `floating` is the classic drag-resizable right-edge panel. In floating mode the side chat yields automatically while the built-in sidebar is open (docked, fullscreen or floated), so the two never cover each other. |

Preferences are stored in the DSH settings namespace `dsh-side-chat`.

## Project layout

```
src/
  index.ts            host plugin (routes, session/agent lifecycle, transcript folding)
  parent-context/     scoped read-only parent lookup tool (query/sanitize/format)
  wire.ts             request/response helpers
  trust-fence.ts      loopback / trusted-API request guard
  settings-shared.ts  preference vocabulary shared by host and client
  context-types.ts    Cordis Context type augmentation
  client/
    index.tsx         client plugin (panel, composer, settings section, floating buttons)
    api.ts            client↔host API types
    locales.ts        zh/en dictionaries
    client.module.css panel/composer/settings styles
    layout.css        #root margin-right driven by panel width
cordis.patch.yml      bundle patch layer (inserts the loader row; dsh.bundle.patch)
dsh.plugin.json       external plugin manifest
tsdown.config.ts      bundle config (client externals + CSS inlining)
```

## License

[MIT](./LICENSE)
