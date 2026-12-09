# Antigravity Swarm

Live, read-only visualization and inspection for Antigravity native `/swarm` multi-agent sessions inside Paseo. It runs alongside Paseo's built-in `antigravity` (and `antigravity-plus`) providers without replacing them, streaming updates over Paseo plugin subscriptions so desktop, web, and mobile clients stay in sync.

## Requirements and setup

- Paseo `0.17.4` or later.
- Antigravity CLI (`agy`) configured with native `/swarm` enabled on the daemon host.
- No extra build step, external binary, or API key is required. Open any Antigravity agent running `/swarm` and click the **Swarm** header button or composer pill, run `/swarm-board` (optionally `/swarm-board graph` or `/swarm-board board`), or choose **Open Swarm Board** in the Command Center.

## Capabilities

- **Overview**: shows a system attention strip for members that hit `error`, `quota`, or `stuck` (>10 min without transcript progress while working), coordinator `plan.json` goals and thread completion progress, a lazy screenshot timeline for `Screenshot:` board posts, and narrator `view.json` cards (with an optional sandboxed `view.html` preview on desktop and web).
- **Board**: displays the append-only swarm feed with 10-minute sender grouping, `@mention` and `@#channel` highlighting, clickable `#<seq>` citations that jump to and highlight referenced posts (loading earlier history on demand), search, channel and member filters, an unread divider, Follow/Latest auto-scroll, and quick reply prefill to the coordinator composer.
- **Members and live transcripts**: lists active, waiting, and killed members (killed hidden behind a toggle) with role, model, workspace mode, step/post/unread counts, and current tool or thinking activity. Selecting any worker opens a live, read-only transcript viewer streaming `transcript.jsonl` (prompts, collapsible thinking blocks, tool call summaries, Markdown replies, and errors).
- **Graph and replay**: provides both a **Hive** view (hexagonal honeycomb grouped by threads with pixel bees, green task-completion borders, dashed waiting arrows, and message beams) and a **Mentions** view (directed weighted Bezier graph with `@all` expansion, hover highlighting, and single-play edge animations). Includes step/play/pause/scrubber replay (`0.5x` to `8x`, even or real-time pacing) and client-side animated GIF export for both Hive and Mentions views on desktop and web.
- **Raw inspector**: loads `members.json`, `board.jsonl`, `plan.json`, and `view.json` on demand with one-click copy.
- **Ambient chrome and settings**: optionally shows a workspace header button, composer status pill, and sidebar workspace badge when an Antigravity agent has an active swarm. Configure default panel location (`explorer` or `workspace`), visible chrome, Graph/Raw tabs, and fallback poll interval (`1000ms`, `2000ms`, or `5000ms`) in **Settings -> Antigravity Swarm**.

## Data access and security

- **Read-only host file access**: the server resolves the active Antigravity conversation ID from Paseo agent persistence metadata and reads local swarm files under `~/.gemini/antigravity-cli/brain/` (or `ANTIGRAVITY_APP_DATA_DIR` / `ANTIGRAVITY_SIDECAR_APP_DATA_DIR`), specifically `.system_generated/swarm/{members.json,board.jsonl,plan.json,view.json,view.html}`, member `.system_generated/logs/transcript.jsonl` and `.system_generated/messages/`, and board-referenced screenshot images.
- **Path confinement**: every file and image path is resolved with `realpath` and verified to stay inside `<appData>/brain/`. Screenshot loading checks image extensions on the resolved path and enforces a 5 MB cap.
- **No side effects**: the plugin writes no files, runs no subprocesses, makes no network requests, and reads no credentials.

## Limitations

- Read-only visualization only: steering actions prefill the coordinator's composer rather than messaging worker sessions directly or mutating swarm files.
- Companion plugin only: it does not modify the built-in `antigravity` provider's ACP transport or slash-command registration.
- Reads local file-backed swarms only; multi-machine remote swarm viewer CLIs are not invoked.
- Interactive SVG graphs, animated GIF export, and sandboxed narrator `view.html` frames run on desktop and web; iOS and Android render native React Native views instead.
