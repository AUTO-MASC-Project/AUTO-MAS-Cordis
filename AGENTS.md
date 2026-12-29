# MASuzuran 协作约定

MASuzuran（仓库 AUTO-MAS-Cordis）是 AUTO-MAS 在 Cordis 上的重写。现在是公开的测试版本，不保证可用。

本文件是唯一入口，只写通用规则。动手前按任务读对应的 skill，只读用得上的。

## 名称

- 项目名写作 MASuzuran。MAS 是 Management And Scheduling（管理与调度），Suzuran 是铃兰，两词共用一个 S。不再写 AUTO-MASC、MASC、MASzuran。
- 指原版时写 AUTO-MAS。单独的「MAS」逐处看指的是谁，不全局替换。
- 名称只改给人看的文案。代码标识（`mas.*` 服务、`mas/*` 事件、`MAS_*` 环境变量等）和用户数据的位置、格式保持不变。
- 命令行命令是 `masuzuran`，不保留 `maszuran`、`auto-masc`、`auto-mas`。
- npm 包名、GitHub 组织名和仓库名、现有链接暂不改，是否更换由用户决定。

## 架构原则

1. 分层：宿主（Desktop，运行 Runtime 的外壳）→ Runtime（装配插件）→ 中间件（设计好的公共能力，如通知中心、调度器、计划表、运行环境）→ 插件（如通知渠道、专项适配）。
2. 一切即插件。Runtime 只做装配，具体功能由内置插件提供。
3. 插件推荐基于中间件开发，也可以直接对接 Runtime。专项适配必须用 SDK 提供的运行生命周期，不自己另做一套。
4. 插件遵守 Cordis 开发范式：用 `inject` / `want` / `provide` 声明依赖，在自己的作用域里注册，停用和热重载时释放全部资源。
5. 契约覆盖常见情况，做不到的在代码里向开发者声明例外。没声明就越界的行为算缺陷。
6. Runtime 和中间件不出现专项 ID、渠道 ID 或专项专用的格式判断，打包元数据里的清单也算。
7. 同一件事只在一个地方做。Runtime 或中间件做了的，插件不重复做。
8. 改接口先改契约，同一任务内同步实现、文档和交叉引用。

契约、文档和代码里沿用的「宿主」多数指 Runtime；只有讲 Desktop 时才指上面的宿主。

## 协作

- 回复、文档、界面文案、注释、提示语用中文。一律写「用户」。
- 小步推进，按功能分批。每次改动完成就提交一次，不必等用户要求。提交只含本次任务的文件。
- 多个会话可能共用同一个检出：不还原、不覆盖别人未提交的改动。
- 推送、发版、部署只在用户明确要求时做。
- 选用某个 skill 不扩大授权范围。
- 汇报写明验证了什么、没验证什么。别人（包括别的 AI）对代码或原版功能的说法，自己读源码核实后再用。
- 会影响真实用户或已发布数据的破坏性改动，先问用户。
- 账号、密码、令牌和本机路径不写进仓库和提交。

## 兼容

- 测试阶段允许破坏性变更：不写数据迁移、别名、退役 ID 表，不做旧宿主回退。旧名称、旧入口、旧包和重复实现直接删除。
- 已有的配置和数据尽量保持可读。确实要破坏时，在提交说明和汇报里写明。
- 宿主、SDK 或 Runtime 有大改动时，外部插件仓同步适配后才可用。
- 旧版 AUTO-MAS 数据的导入功能保留，导入后由用户手动启用。
- 正式公开发布时重新确认本节。

## 代码

- Node 24 以上、ESM、TypeScript。导入路径带 `.ts` 后缀，行尾按 `.gitattributes`。
- Windows 是首要平台。只在某个平台可用的功能要明确标出并提醒开发者。

## 按任务读 skill

| 任务 | skill |
| --- | --- |
| 开发或修复普通插件（含核心插件内部功能） | `masuzuran-development` |
| 专项适配插件（MAA、BAAH、SRC 等） | `adapter-development` |
| Runtime 装配、SDK、Desktop 接口 | `runtime-development` |
| 通知、调度、计划、权限等中间件与契约 | `contract-change` |
| 控制台页面、表单、布局、主题 | `webui-development` |
| 测试、验收、浏览器测试 | `testing` |
| 版本号、打包、npm 发布、插件市场 | `plugin-release` |
| 任何提交 | `git-commit-format` |

skill 正文在 `.claude/skills/<名称>/SKILL.md`，`.agents/skills/` 下只有指向它们的指引。规则里标「（待实现）」的，是已经定下但代码还没跟上：新代码按规则写，不要照现状扩展。

细节在 [docs/](docs/)，契约总纲见 [docs/contracts/README.md](docs/contracts/README.md)。
