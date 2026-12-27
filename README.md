# dsh-wakatime-plugin

[![Version](https://img.shields.io/badge/Version-0.6.3-green)](https://github.com/JularDepick/dsh-wakatime-plugin/tree/v0.6.3) [![Copyright](https://img.shields.io/badge/Copyright-JularDepick-0066AA)](./COPYRIGHT) [![License](https://img.shields.io/badge/License-Apache--2.0-blue)](./LICENSE)

简体中文 | [English](./README.en-US.md)

将 DeepSeekRuntime (DSH) 中的 Agent 协作活动量化为可视化战绩, 并同步至 WakaTime.

## 主要功能

- 会话事件采集: 监听 DSH 会话事件, 记录提示词字符与估算 Token、输出 Token、缓存命中 Token、模型思考时长与工具调用; 按 `(session.id, event.seq)` 去重, 并按会话工作目录识别项目与 Git 分支.
- 心跳聚合与队列推送: 按真实会话 id 标识 `ai_session`, 在默认 120 秒窗口内归并同身份心跳; 待发送队列持久化到磁盘, 按配置周期与 30 秒补推轮批量上报, 支持动态批量, 失败回队重试与失败任务手动重试.
- 双槽凭证: 写入槽保存 WakaTime API Key(上报心跳), 读取槽保存个人 OAuth 访问令牌(账号资料与云端战绩); 两槽必须属于同一个 WakaTime 用户, 缺一即暂停上报且保留队列; 凭证仅覆盖保存, 所有读取面只返回打码值.
- 云端同步: 通过读取槽拉取 WakaTime 最近 7 天 AI 聚合数据, 与本地累计战绩取较大值合并展示; 凭证变更后云端快照作废并重新同步.
- 本地战绩: 本地数据只有一份, 与凭证无关, 更换或清除凭证不丢数据; 战绩包含提示词字符与估算 Token, 模型思考总时长, 输出 TOKEN 总量, 有效 TOKEN 消耗量, 缓存命中 TOKEN 总量与平均输出速度.
- Web 标签页: 在 DSH Web GUI 会话区域提供 WakaTime 标签页, 查看战绩与上报记录、管理双槽凭证与运行参数、执行云端同步与失败任务重试; 界面语言跟随 DSH Web 的中文/英文切换.
- 命令行工具: 提供 `wakatime_config`、`wakatime_logout`、`wakatime_status` 与 `wakatime_stats` 四个工具.

## 安装

```sh
# npm 安装 / 升级 / 移除
dsh plugin --profile <name> add dsh-wakatime-plugin
dsh plugin --profile <name> add dsh-wakatime-plugin@latest
dsh plugin --profile <name> remove dsh-wakatime-plugin

# 本地 tarball 安装(仓库根目录)
dsh plugin --profile <name> add ./release/dsh-wakatime-plugin-latest.tgz
```

## 配置与凭证

### 凭证与数据路径

凭证与配置保存在 dsh home 下的 `plugins/wakatime/config.json`, 结构版本为 `4`, 保存两槽凭证与界面显式改动过的 `settings` 块; 本地数据保存在同目录 `buckets.json`, 结构版本为 `3`, 包含战绩累计、云端快照、待发送队列、失败任务与上报记录, 与凭证无关. dsh home 由 `DSH_HOME` 指定, 缺省为 `~/.dsh`; `WAKATIME_CONFIG_DIR` 可整体覆盖凭证与数据目录. POSIX 下配置目录权限为 `0700`, 配置文件权限为 `0600`.

写入槽凭证按以下优先级解析: 环境变量 `WAKATIME_API_KEY` > 插件落盘配置 > WakaTime 官方配置文件 `[settings] api_key`(只读回退). 官方配置文件路径按 `WAKATIME_HOME/.wakatime.cfg` > `~/.wakatime.cfg` > `$XDG_CONFIG_HOME/wakatime/wakatime.cfg` > `~/.config/wakatime/wakatime.cfg` 顺序解析, 其中 `XDG_CONFIG_HOME` 仅绝对路径生效; 插件只读不写该文件, 官方配置文件回退的凭证不落盘. 读取槽凭证按环境变量 `WAKATIME_OAUTH_TOKEN` > 插件落盘配置解析, 无官方配置文件回退. 环境变量提供的槽位不可经保存链路覆盖, 清除凭证时会跳过并提示. 状态与配置读取面只下发打码值, 不回显明文.

写入槽 API Key 在 [wakatime.com/settings/api-key](https://wakatime.com/settings/api-key) 生成(形如 `waka_` 加 36 位 UUID, 共 41 字符), 读取槽个人 OAuth 访问令牌在 [wakatime.com/oauth](https://wakatime.com/oauth) 获取(以 `waka_tok_` 开头且不少于 20 字符). 保存时逐槽验证凭证有效性并取证两槽是否属于同一 WakaTime 用户; 发现属于不同账号时拒绝保存.

### 配置项

配置项在 `cordis.yml` 的 `config` 中设置; 也可以经 Web 标签页或 `wakatime_config` 修改, Web 与工具写入保存在上述配置文件的 `settings` 块中, 仅记录显式改动过的键, 其余键回落到 `cordis.yml`, 并即时生效. 启动时合并恢复, 重启后保留. 配置文件结构版本高于本插件支持版本时进入只读态, Web 页禁用凭证与配置控件, `wakatime_config` 的 `set` 与 `set_credential` 返回只读提示, 全部项修改均受只读态限制.

| 配置项 | 类型 | 默认值 | 说明 |
|:---:|:---:|:---:|:---:|
| `enabled` | boolean | `true` | 上报总开关; 关闭时新心跳直接丢弃, 其余上报参数保留但都不生效 |
| `locale` | `zh-CN` / `en-US` | `zh-CN` | 工具文案语言; Web 标签页语言跟随 DSH Web 界面, 仅可从工具面修改 |
| `reportInterval` | number | `60` | 主定时上报周期(秒), 范围 `1` 至 `3600`; 另有固定 30 秒补推轮, 不受此值约束 |
| `reportEnabled` | boolean | `true` | 定时上报开关; 依赖 `enabled`, 关闭时心跳留在队列, 手动重试仍可用 |
| `includeTokens` | boolean | `true` | 是否上报 Token 用量; 依赖 `enabled`, 仅作用于之后新入队的心跳 |
| `includePrompts` | boolean | `true` | 是否上报提示词长度; 依赖 `enabled`, 仅作用于之后新入队的心跳 |
| `debug` | boolean | `false` | 调试日志开关; 与上报独立, 环境变量 `WAKATIME_DEBUG=1` 也可开启 |
| `tableBorders` | boolean | `true` | 战绩表是否显示表格边框; 纯展示项 |
| `digitGrouping` | `thousand` / `myriad` | `thousand` | 战绩数值的数位分隔符: 千位或万位; 纯展示项 |

### 环境变量

| 环境变量 | 用途 |
|:---:|:---:|
| `WAKATIME_API_KEY` | 写入槽 API Key;优先于落盘配置, 不落盘 |
| `WAKATIME_OAUTH_TOKEN` | 读取槽个人 OAuth 访问令牌; 优先于落盘配置, 不落盘 |
| `WAKATIME_HOME` | 覆盖 WakaTime 官方配置文件主目录, 仅读取 `WAKATIME_HOME/.wakatime.cfg` |
| `XDG_CONFIG_HOME` | WakaTime 官方配置文件 XDG 配置根目录, 仅绝对路径生效 |
| `WAKATIME_CONFIG_DIR` | 覆盖本插件凭证与数据目录 |
| `DSH_HOME` | 指定 dsh home |
| `WAKATIME_DEBUG=1` | 开启插件调试日志 |

### Agent 工具

| 工具 | 功能 |
|:---:|:---:|
| `wakatime_config` | `op=get` 读取全部配置与逐槽打码凭证; `op=set` 修改单个配置项; `op=set_credential` 按 `slot` 保存或更换某一槽凭证(仅覆盖, 不回显明文) |
| `wakatime_logout` | 清除本地两槽凭证, 本地战绩保留; 被环境变量占住的槽位跳过并提示 |
| `wakatime_status` | 查看逐槽打码状态, 写权限探测, 同账号结论, 上报运行态与数据侧只读态 |
| `wakatime_stats` | 查看聚合后的 Agent 协作战绩, 与 Web 战绩表同源 |

## 兼容性

- 支持范围: `>=0.4.0-rc.1 <0.4.1-0 || >=0.3.0-rc.1 <0.4.0-0`, 即 0.4.0 线的 `0.4.0-rc.1` 至 `0.4.1-0` 之前, 以及 0.3 线的 `0.3.0-rc.1` 至 `0.4.0-0` 之前; 两段范围之外(包括早于 `0.3.0-rc.1` 的版本)不再支持. `engines.dsh` 与七个 DSH 宿主包 peer 均声明该范围.
- Node.js: 插件自身 `>=22`; 当前支持范围内的 DSH 宿主还要求 `^24.22.3 || >=26.13.1`.
- peer 依赖: `@deepseek-ai/cordis` `^4.2.0`、`@deepseek-ai/schemastery` `^3.20.0`、`react` `^19.0.0`(可选); 其余七个 DSH 宿主包为 `@deepseek-ai/dsh-client-locale`、`@deepseek-ai/dsh-client-ui-conversation`、`@deepseek-ai/dsh-client-ui-renderer`、`@deepseek-ai/dsh-client-ui-slots`、`@deepseek-ai/dsh-llm`、`@deepseek-ai/dsh-session`、`@deepseek-ai/dsh-tools`, peer 范围均为上述两段式 DSH 支持范围.

## 开发与发布

```bash
pnpm typecheck
pnpm check:i18n
pnpm build
pnpm pack
```

- `pnpm typecheck`: 执行 `tsc --noEmit`.
- `pnpm check:i18n`: 校验翻译键集、浏览器字典、以及两版 README 的版本徽章与兼容范围字面量.
- `pnpm build`: 调用 `scripts/build.mjs` 执行 tsdown 构建; 可用 `WAKATIME_BUILD_TMP` 覆盖临时目录.
- `pnpm pack`: 调用 `scripts/pack.mjs` 打包并把 tarball 收拢到 `release/`, 同时刷新 `dsh-wakatime-plugin-latest.tgz`; 可用 `WAKATIME_PACK_DEST` 覆盖产物目录.

## 版权与许可

Copyright (c) 2026 [JularDepick](https://github.com/JularDepick). 本项目按 [Apache-2.0](./LICENSE) 许可发布, 详见 [COPYRIGHT](./COPYRIGHT).
