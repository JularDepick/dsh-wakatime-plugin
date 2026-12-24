<div align="center">

# dsh-wakatime-plugin

[![Version](https://img.shields.io/badge/Version-0.6.2-green)](https://github.com/JularDepick/dsh-wakatime-plugin/tree/v0.6.2)
[![Copyright](https://img.shields.io/badge/Copyright-JularDepick-0066AA)](./COPYRIGHT)
[![License](https://img.shields.io/badge/License-Apache--2.0-blue)](./LICENSE)

[English](./README.en-US.md)
</div>

## 简介

dsh-wakatime-plugin 是 DeepSeek Harness(DSH) 的 WakaTime 集成插件: 从 DSH 会话事件采集 Agent 使用数据并批量上报 WakaTime,同时在 DSH Web 和 Agent 工具中提供本地战绩与凭证管理。

- AI 消息聚合为 `ai coding` 心跳,可携带项目、分支、Token 用量与提示词字符数; 工具调用记为 `debugging` 心跳; 不上报提示词正文。心跳先进入本地持久队列,定时批量推送,失败的推送可在上报记录中重试。
- 本地展示 Agent 协作战绩: 提示词字符与估算 Token、输出与缓存命中 Token、有效 Token 消耗(未命中输入 + 缓存读写 + 输出)、模型思考时长、平均输出速度等。读取槽可用时,WakaTime 标签页还会同步近 7 天云端 AI 聚合,并对双方都有的指标逐项取较大值。
- DSH Web 的会话视图提供 WakaTime 标签页,用于查看战绩与上报记录、管理凭证和配置; 环境变量或官方 WakaTime 配置提供的来源也会标明。

## 安装

以下命令假设 `dsh` 与 `pnpm` 可用。本地 tarball 由 `pnpm run pack` 生成。

```sh
# npm 安装 / 升级 / 移除
dsh plugin --profile <name> add dsh-wakatime-plugin
dsh plugin --profile <name> add dsh-wakatime-plugin@latest
dsh plugin --profile <name> remove dsh-wakatime-plugin

# 本地 tarball 安装(在仓库根目录执行)
dsh plugin --profile <name> add ./release/dsh-wakatime-plugin-latest.tgz
```

## 配置与使用

在 DSH Web 的 WakaTime 标签页,或用 `wakatime_config` 工具的 `op=set_credential` 设置凭证。凭证分两槽: `write` 填 WakaTime API Key(`waka_` 加 UUID,共 41 字符; [获取](https://wakatime.com/settings/api-key)),用于上报心跳; `read` 填个人 OAuth 令牌(`waka_tok_...`; [获取](https://wakatime.com/oauth)),用于账号资料与云端战绩。

两槽齐全才会推送,且必须属于同一 WakaTime 账号; 保存时会校验格式、可用性与同账号关系,不同账号会被拒绝。明文凭证不回显,只能覆盖写入; `waka_sec_...` 是 OAuth 应用密钥,两槽均不可用。

写入槽没有环境变量或插件凭证时,回退读取官方 `.wakatime.cfg` 的 `[settings]` 段 `api_key`: 设置 `WAKATIME_HOME` 时只读 `$WAKATIME_HOME/.wakatime.cfg`; 否则先读 `~/.wakatime.cfg`,缺失时再读 `$XDG_CONFIG_HOME/wakatime/.wakatime.cfg`(未设置或非绝对路径时改为 `~/.config/wakatime/.wakatime.cfg`)。

该来源为只读回退,界面与状态工具会标明,不能从插件内清除; 任一槽来自环境变量或官方配置时,同账号状态为 `unknown`,但不会仅因此阻断推送。

- `reportInterval`: 默认 `60`,整数秒,范围 `1-3600`; 主定时推送间隔,启动先推一次,另有 30 秒补推轮。
- `enabled`: 默认 `true`; 上报总开关,关闭后新心跳丢弃,不再推送。
- `reportEnabled`: 默认 `true`; 自动推送开关,关闭时新心跳留在队列,重新开启后续传。
- `includeTokens`/`includePrompts`: 默认均 `true`; 控制心跳是否携带 Token 用量/提示词字符数,不影响本地统计。
- 其余配置: `locale` (`zh-CN`)、`debug` (`false`)、`tableBorders` (`true`)、`digitGrouping` (`thousand`)。Web 页提供除 `locale` 外的配置项; 全部项均可通过 `wakatime_config` 修改,修改后即时生效。
- Agent 工具: `wakatime_config` 读取或修改配置、保存凭证(`op=get|set|set_credential`,保存时需 `slot=write|read` 与 `secret=...`); `wakatime_status` 查看两槽、同账号结论与上报状态; `wakatime_stats` 查看本地战绩; `wakatime_logout` 清除两槽插件保存的凭证并保留本地战绩(环境变量槽跳过并报告)。
- 环境变量: `WAKATIME_API_KEY`/`WAKATIME_OAUTH_TOKEN` 分别提供写入/读取槽凭证,优先级高于插件保存值,不落盘,对应槽不能通过界面保存或清除; `WAKATIME_DEBUG=1` 输出插件 info 日志; `WAKATIME_CONFIG_DIR` 覆盖配置与数据目录。`WAKATIME_HOME` 与 `XDG_CONFIG_HOME` 用于官方配置回退,见上。
- 数据路径: 默认 `$DSH_HOME/plugins/wakatime/`(未设置 `DSH_HOME` 时为 `~/.dsh/plugins/wakatime/`),内含 `config.json` 与 `buckets.json`(本地战绩、云端快照、待发送队列)。更换或清除凭证不会删除本地战绩。

## 兼容性

- Node.js `>=22`; DSH `>=0.2.2-rc.0 <0.3.1-rc.0`(`engines.dsh`)。
- `@deepseek-ai/cordis` `^4.0.4`; `@deepseek-ai/schemastery` `^3.18.4`; React `^18.2.0 || ^19.0.0`(可选)。其余 `peerDependencies` 的名称与范围以 `package.json` 为准。

## 开发与发布

在仓库根目录使用 pnpm:

```sh
pnpm typecheck      # TypeScript 类型检查
pnpm check:i18n     # 校验翻译键、占位符与语言资源
pnpm build          # 构建 host 与 Web client 到 dist/
pnpm run pack       # 打包到 release/: dsh-wakatime-plugin-<version>.tgz 与 dsh-wakatime-plugin-latest.tgz
```

可用 `WAKATIME_PACK_DEST` 覆盖 `pnpm run pack` 的产物目录。
