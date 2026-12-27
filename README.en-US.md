# dsh-wakatime-plugin

[![Version-0.6.3](https://img.shields.io/badge/Version-0.6.3-blue)](https://github.com/JularDepick/dsh-wakatime-plugin/tree/v0.6.3) [![License-Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue)](./LICENSE)

[简体中文](./README.md) | English

Quantify Agent collaboration in DeepSeekRuntime (DSH) as visual stats and sync them to WakaTime.

## Features

- Session event collection: listens to DSH session events and records prompt characters, estimated prompt tokens, output tokens, cached input tokens, model thinking time, and tool calls; deduplicates by `(session.id, event.seq)` and detects the project and Git branch from the session working directory.
- Heartbeat aggregation and queued delivery: identifies `ai_session` with the real session id, coalesces heartbeats with the same identity in a default 120-second window, and persists the pending queue to disk. Delivery runs on a configurable interval plus a fixed 30-second offline flush round with dynamic batching, failed-entry retries, and manual retry of failed tasks.
- Dual-slot credentials: the write slot holds a WakaTime API key for heartbeat submission, and the read slot holds a personal OAuth access token for account profile and cloud stats. Both slots must belong to the same WakaTime user; if either is missing, reporting pauses while the queue is kept. Credentials are overwrite-only, and every read surface returns masked values only.
- Cloud sync: pulls the last 7 days of AI aggregates from WakaTime using the read slot and merges them with local totals by taking the larger value per metric. Credential changes invalidate the cloud snapshot and trigger a re-sync.
- Local stats: one credential-independent data store, so changing or clearing credentials does not lose data. Stats include prompt characters and estimated tokens, total thinking time, total output tokens, effective API tokens, cached input tokens, and average output speed.
- Web tab: adds a WakaTime tab to the DSH Web GUI conversation area for stats, delivery logs, dual-slot credential management, runtime settings, cloud sync, and manual retry of failed tasks. Its language follows the DSH Web UI language (zh/en).
- Agent tools: provides `wakatime_config`, `wakatime_logout`, `wakatime_status`, and `wakatime_stats`.

## Installation

```sh
# npm install / upgrade / remove
dsh plugin --profile <name> add dsh-wakatime-plugin
dsh plugin --profile <name> add dsh-wakatime-plugin@latest
dsh plugin --profile <name> remove dsh-wakatime-plugin

# local tarball install (from the repository root)
dsh plugin --profile <name> add ./release/dsh-wakatime-plugin-latest.tgz
```

## Configuration and Credentials

### Credential and Data Paths

Credentials and settings are stored in `plugins/wakatime/config.json` under the dsh home directory (structure version `4`), holding both credential slots and an explicit `settings` block for options changed in the UI. Local data is stored in `buckets.json` in the same directory (structure version `3`), holding stat totals, the cloud snapshot, the pending queue, failed tasks, and delivery logs; it is independent of credentials. The dsh home is `DSH_HOME`, defaulting to `~/.dsh`, and `WAKATIME_CONFIG_DIR` overrides the entire credential and data directory. On POSIX systems the directory uses mode `0700` and the config file uses mode `0600`.

Write-slot credentials resolve in this order: `WAKATIME_API_KEY` environment variable > plugin config file > `[settings] api_key` in the official WakaTime config file (read-only fallback). The official config file is resolved in this order: `WAKATIME_HOME/.wakatime.cfg` > `~/.wakatime.cfg` > `$XDG_CONFIG_HOME/wakatime/wakatime.cfg` > `~/.config/wakatime/wakatime.cfg`; `XDG_CONFIG_HOME` is honored only when absolute. The plugin never writes that file, and fallback credentials are not persisted by the plugin. Read-slot credentials resolve from `WAKATIME_OAUTH_TOKEN` > plugin config file, with no official config file fallback. A slot supplied by an environment variable rejects saves and is skipped when clearing credentials. Read surfaces expose masked values only, never plaintext.

Generate a write-slot API key at [wakatime.com/settings/api-key](https://wakatime.com/settings/api-key) (`waka_` plus a 36-character UUID, 41 characters in total), and obtain a read-slot personal OAuth access token at [wakatime.com/oauth](https://wakatime.com/oauth) (starting with `waka_tok_`, at least 20 characters). Saving validates each slot and verifies that both slots belong to the same WakaTime user; different accounts are rejected.

### Configuration Options

Options can be set in `cordis.yml` under `config`, or changed in the Web tab or via `wakatime_config`. Web and tool writes are persisted in the `settings` block of the config file above, recording only explicitly changed keys; omitted keys fall back to `cordis.yml` and take effect immediately. Stored overrides are merged on startup and survive restarts. When the config file uses a newer structure version than this plugin supports, it runs read-only: the Web page disables credential and configuration controls, `wakatime_config` `set` and `set_credential` return a read-only error, and all option changes are blocked.

| Option | Type | Default | Description |
|:---:|:---:|:---:|:---:|
| `enabled` | boolean | `true` | Master switch; when off, new heartbeats are discarded and all other reporting options are ignored |
| `locale` | `zh-CN` / `en-US` | `zh-CN` | Host tool message language; the Web tab follows the DSH Web UI language, so this option is writable only through tools |
| `reportInterval` | number | `60` | Main reporting interval in seconds, from `1` to `3600`; a fixed 30-second offline flush round is independent of this value |
| `reportEnabled` | boolean | `true` | Scheduled reporting switch; depends on `enabled`. When off, heartbeats stay in the queue and manual retry remains available |
| `includeTokens` | boolean | `true` | Whether to report token usage; depends on `enabled` and applies only to newly enqueued heartbeats |
| `includePrompts` | boolean | `true` | Whether to report prompt length; depends on `enabled` and applies only to newly enqueued heartbeats |
| `debug` | boolean | `false` | Debug logging switch; independent of reporting. `WAKATIME_DEBUG=1` also enables it |
| `tableBorders` | boolean | `true` | Whether the stats table shows borders; display-only |
| `digitGrouping` | `thousand` / `myriad` | `thousand` | Digit grouping for stats values, thousands or ten-thousands; display-only |

### Environment Variables

| Variable | Purpose |
|:---:|:---:|
| `WAKATIME_API_KEY` | Write-slot API key; takes precedence over stored config and is not persisted |
| `WAKATIME_OAUTH_TOKEN` | Read-slot personal OAuth access token; takes precedence over stored config and is not persisted |
| `WAKATIME_HOME` | Overrides the home directory for the official WakaTime config; only `WAKATIME_HOME/.wakatime.cfg` is read |
| `XDG_CONFIG_HOME` | XDG config root for the official WakaTime config; honored only when absolute |
| `WAKATIME_CONFIG_DIR` | Overrides the plugin credential and data directory |
| `DSH_HOME` | Specifies the dsh home directory |
| `WAKATIME_DEBUG=1` | Enables plugin debug logging |

### Agent Tools

| Tool | Function |
|:---:|:---:|
| `wakatime_config` | `op=get` reads all options and per-slot masked credentials; `op=set` updates one option; `op=set_credential` saves or replaces one slot credential by `slot` (overwrite-only, never read back) |
| `wakatime_logout` | Clears both locally stored credential slots while keeping local stats; slots supplied by environment variables are skipped and reported |
| `wakatime_status` | Shows per-slot masked status, write-scope probe, same-account verdict, reporting runtime state, and data-side read-only state |
| `wakatime_stats` | Shows aggregated Agent collaboration stats from the same source as the Web stats table |

## Compatibility

- Supported range: `>=0.4.0-rc.1 <0.4.1-0 || >=0.3.0-rc.1 <0.4.0-0`, covering the 0.4.0 line from `0.4.0-rc.1` up to `0.4.1-0` and the 0.3 line from `0.3.0-rc.1` up to `0.4.0-0`; versions outside both ranges, including versions earlier than `0.3.0-rc.1`, are no longer supported. `engines.dsh` and the seven DSH host peer dependencies declare this same range.
- Node.js: `>=22` for the plugin itself; DSH hosts in the supported range additionally require `^24.22.3 || >=26.13.1`.
- Peer dependencies: `@deepseek-ai/cordis` `^4.2.0`, `@deepseek-ai/schemastery` `^3.20.0`, `react` `^19.0.0` (optional). The seven DSH host packages are `@deepseek-ai/dsh-client-locale`, `@deepseek-ai/dsh-client-ui-conversation`, `@deepseek-ai/dsh-client-ui-renderer`, `@deepseek-ai/dsh-client-ui-slots`, `@deepseek-ai/dsh-llm`, `@deepseek-ai/dsh-session`, and `@deepseek-ai/dsh-tools`, all with the two-part DSH range above.

## Development and Packaging

```bash
pnpm typecheck
pnpm check:i18n
pnpm build
pnpm pack
```

- `pnpm typecheck`: runs `tsc --noEmit`.
- `pnpm check:i18n`: validates translation key sets, client dictionaries, and the version badge and compatibility range literals in both READMEs.
- `pnpm build`: runs tsdown through `scripts/build.mjs`; `WAKATIME_BUILD_TMP` overrides the temporary directory.
- `pnpm pack`: runs `scripts/pack.mjs`, collects the tarball into `release/`, and refreshes `dsh-wakatime-plugin-latest.tgz`; `WAKATIME_PACK_DEST` overrides the output directory.

## Copyright and License

Copyright (c) 2026 [JularDepick](https://github.com/JularDepick). Released under the [Apache-2.0](./LICENSE) license; see [COPYRIGHT](./COPYRIGHT).
