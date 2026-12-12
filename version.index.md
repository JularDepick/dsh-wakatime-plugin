# 版本号索引

项目当前版本号: `v0.6.0`

> 读取到本文件时,请先查看Git历史,配置文件,关键文档,然后再向用户汇报确认项目当前的真正版本号并更新(如果需要)

---

> 当项目版本号迭代更新时,下列记录的文件需要被同步更新版本号

version.index.md:3
package.json:3
src/translation/zh-CN.ini:2
src/translation/en-US.ini:2
src/translation/.example_zh-CN.ini:2
README.md:5
README_en-US.md:5
AGENTS.project.md:161  # 版本号索引段的当前版本
AGENTS.project.md:212  # 项目启动段的当前版本
AGENTS.project.md:165-173  # 已定版条目(0.2.2 起逐版一条,最后一条为当前版本)
README.md:65-67  # 升级说明段的 0.3.0 / 0.4.x -> 当前双槽 迁移与混跑警告(历史语境, 不随版本号迭代)
README_en-US.md:65-67  # 同上(英文版)
docs/repo-spec/tag-release-spec.md:15,23  # Tag&Release 规范里的版本号示例(随定版更新)
# 版本文档(v*-*.md)按版本新建,旧版本文档不重命名,故不在同步清单内
# README 的安装示例使用与语言无关的版本占位符, 不含具体版本号, 故不在同步清单内

<!-- 允许Agent继续新增需要被同步更新版本号的地方(只登记被git追踪的文件);dsh 兼容区间等依赖版本区间登记在 AGENTS.project.md「dsh 兼容区间同步位置」 -->
