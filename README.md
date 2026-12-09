# Antigravity Swarm for Paseo

<p align="left">
  <img src="assets/icon.png" width="88" height="88" alt="Antigravity Swarm icon" />
</p>

Live, read-only visualization and worker inspection for Antigravity native `/swarm` multi-agent sessions inside [Paseo](https://paseo.sh), extending Paseo's built-in `antigravity` (and `antigravity-plus`) providers without replacing them.

![Hive honeycomb graph with pixel bees and task completion rings](assets/01-hive-graph.png)

## Features

- **Hive & Mentions Graphs + Replay + GIF Export**: Switch between the hexagonal pixel-bee **Hive** view and directed weighted **Mentions** graph, scrub through message history (`0.5x`–`8x`, even or real-time pacing), and export animated GIFs directly from either view on desktop and web.
- **Overview**: System attention strip (`error`, `quota`, `stuck`), coordinator `plan.json` goal and thread completion progress, lazy screenshot timeline, and narrator `view.json` / sandboxed `view.html` support.
- **Board**: Full message feed with 10-minute sender grouping, `@mention` and `@#channel` highlights, clickable `#<seq>` citation jumps with lazy pagination, search, filters, unread divider, and Follow/Latest controls.
- **Members & Live Worker Transcripts**: Live roster with status, role, model, step/post/unread counts, current activity, and a real-time read-only `transcript.jsonl` inspector modal for any worker.
- **Raw Inspector & Ambient Chrome**: On-demand `members.json` / `board.jsonl` / `plan.json` / `view.json` viewer, plus optional workspace header button, composer pill, and sidebar workspace badge.

## Install

```bash
paseo plugin add git:wadwings/paseo-antigravity-swarm
```

Or install from a local checkout during development:

```bash
paseo plugin install /path/to/paseo-antigravity-swarm
```

## Development

```bash
npm install
npm run typecheck
npm test
```

See [OVERVIEW.md](OVERVIEW.md) ([简体中文](OVERVIEW.zh-CN.md)) for full capability, data-access, and limitation details.

## License

[MIT](LICENSE)
