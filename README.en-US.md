<div align="center">

# dsh-wakatime-plugin

[![Version](https://img.shields.io/badge/Version-0.6.2-green)](https://github.com/JularDepick/dsh-wakatime-plugin/tree/v0.6.2)
[![Copyright](https://img.shields.io/badge/Copyright-JularDepick-0066AA)](./COPYRIGHT)
[![License](https://img.shields.io/badge/License-Apache--2.0-blue)](./LICENSE)

[简体中文](./README.md)
</div>

## Introduction

dsh-wakatime-plugin is a WakaTime integration plugin for DeepSeek Harness (DSH). It collects Agent usage data from DSH session events and reports it to WakaTime in batches, while providing local stats and credential management in DSH Web and Agent tools.

- AI messages are aggregated into `ai coding` heartbeats that can carry the project, branch, token usage, and prompt character count; tool calls are recorded as `debugging` heartbeats, and prompt text is never uploaded. Heartbeats enter a local persistent queue first and are pushed in scheduled batches; failed pushes can be retried from the report log.
- Local Agent collaboration stats cover prompt characters and estimated tokens, output and cache-hit tokens, effective token usage (uncached input + cache reads/writes + output), model thinking time, average output speed, and more. When the read slot is available, the WakaTime tab also syncs 7-day cloud AI aggregates and takes the larger value per metric where both local and cloud data exist.
- The DSH Web conversation view includes a WakaTime tab for stats, the report log, credentials, and settings. Credentials provided by environment variables or the official WakaTime config are labelled with their source.

## Installation

These commands assume `dsh` and `pnpm` are available. `pnpm run pack` produces the local tarball.

```sh
# npm install / upgrade / remove
dsh plugin --profile <name> add dsh-wakatime-plugin
dsh plugin --profile <name> add dsh-wakatime-plugin@latest
dsh plugin --profile <name> remove dsh-wakatime-plugin

# local tarball install (run from the repository root)
dsh plugin --profile <name> add ./release/dsh-wakatime-plugin-latest.tgz
```

## Configuration and usage

Set credentials from the WakaTime tab in DSH Web or with `op=set_credential` on the `wakatime_config` tool. There are two slots: put a WakaTime API Key in `write` (`waka_` plus a UUID, 41 characters in total; [get one](https://wakatime.com/settings/api-key)) to report heartbeats; put a personal OAuth token in `read` (`waka_tok_...`; [get one](https://wakatime.com/oauth)) for the account profile and cloud stats.

Heartbeats are pushed only when both slots are configured, and both slots must belong to the same WakaTime account. Saving validates format, usability, and the account relationship; different accounts are rejected. Plaintext credentials are never read back and can only be overwritten. `waka_sec_...` is an OAuth application secret and cannot be used in either slot.

If the write slot has neither an environment variable nor a plugin-saved credential, the plugin falls back to `api_key` in the `[settings]` section of the official `.wakatime.cfg`. With `WAKATIME_HOME` set, it reads only `$WAKATIME_HOME/.wakatime.cfg`; otherwise it reads `~/.wakatime.cfg` first and, if that is missing, `$XDG_CONFIG_HOME/wakatime/.wakatime.cfg` (or `~/.config/wakatime/.wakatime.cfg` when `XDG_CONFIG_HOME` is unset or not absolute).

This fallback is read-only: the UI and status tool label its source, and it cannot be cleared from the plugin. When either slot comes from an environment variable or the official config, the same-account status is `unknown`, but pushing is not blocked for that reason alone.

- `reportInterval`: default `60`, integer seconds, range `1-3600`; primary scheduled reporting interval, with one push at startup and a separate 30-second catch-up round.
- `enabled`: default `true`; master reporting switch. When off, new heartbeats are dropped and nothing is pushed.
- `reportEnabled`: default `true`; enables automatic pushing. When off, new heartbeats stay queued and resume pushing after re-enabling.
- `includeTokens` / `includePrompts`: both default to `true`; whether heartbeats carry token usage / prompt character count. Local stats are unaffected.
- Other settings: `locale` (`zh-CN`), `debug` (`false`), `tableBorders` (`true`), `digitGrouping` (`thousand`). The Web page exposes every setting except `locale`; all settings can be changed with `wakatime_config`, and changes take effect immediately.
- Agent tools: `wakatime_config` reads or changes settings and saves credentials (`op=get|set|set_credential`; saving needs `slot=write|read` and `secret=...`); `wakatime_status` shows both slots, the same-account verdict, and reporting status; `wakatime_stats` shows local stats; `wakatime_logout` clears the two plugin-saved slots and keeps local stats (environment-variable slots are skipped and reported).
- Environment variables: `WAKATIME_API_KEY` / `WAKATIME_OAUTH_TOKEN` supply the write/read slot credentials and take precedence over plugin-saved values; they are not persisted, and the corresponding slot cannot be saved or cleared through the UI. `WAKATIME_DEBUG=1` emits plugin info logs; `WAKATIME_CONFIG_DIR` overrides the configuration and data directory. `WAKATIME_HOME` and `XDG_CONFIG_HOME` control the official-config fallback described above.
- Data path: defaults to `$DSH_HOME/plugins/wakatime/` (`~/.dsh/plugins/wakatime/` when `DSH_HOME` is unset), containing `config.json` and `buckets.json` (local stats, cloud snapshots, and the pending queue). Replacing or clearing credentials does not delete local stats.

## Compatibility

- Node.js `>=22`; DSH `>=0.2.2-rc.0 <0.3.1-rc.0` (`engines.dsh`).
- `@deepseek-ai/cordis` `^4.0.4`; `@deepseek-ai/schemastery` `^3.18.4`; React `^18.2.0 || ^19.0.0` (optional). The names and ranges of the remaining `peerDependencies` are as declared in `package.json`.

## Development and release

Run from the repository root with pnpm:

```sh
pnpm typecheck      # TypeScript type checking
pnpm check:i18n     # translation keys, placeholders, and locale resources
pnpm build          # build host and Web client artifacts into dist/
pnpm run pack       # pack into release/: dsh-wakatime-plugin-<version>.tgz and dsh-wakatime-plugin-latest.tgz
```

`WAKATIME_PACK_DEST` overrides the `pnpm run pack` output directory.
