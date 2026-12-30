# WeqBot

> [!note]
>
> 纯协议独立bot框架，非常美味欢迎品鉴

入门与使用请参考[文档站](https://devvveq.github.io/WeqBotDocs/)：
下载安装、登录与凭据、配置、运行原理、事件推送、OneBot 接口。

### OneBot 发送字体

`send_msg` 的可选参数 `font_id` 仅用于群聊，接受 1 到 65535 的整数。私聊传入该参数会返回参数错误。

```json
{ "action": "send_msg", "params": { "group_id": 12345, "message": "你好", "font_id": 22045 } }
```

发送时显式写入 `font1=0`（`37.19.56`），将字体 ID 的低 16 位交换字节后加上
`0x10000`，写入 `font2`（`37.19.15`）。真机群聊已验证 `22045` 可以通过
`font2=0x11D56` 发送。同一字体 ID 的 `font2=0x184EA` 和 `0x484EA` 在测试中显示为同一款字体。

### 查询入群特效

`@weqbot/protocol` 导出的 `getGroupJoinEffects(native, session)` 使用当前 SSO 会话的 `sessionId` 和 `uin` 查询该账号在各群的入群特效。请求省略手机版本号。每条结果包含群号 `groupId`、特效号 `effectId`、开启状态 `enabled` 和特效名称 `effectName`。

### 开发

修改文档时，先推送 [WeqBotDocs](https://github.com/DevvveQ/WeqBotDocs) 的提交，再更新主仓里的 `docs` 指针。CI 会递归检出子模块。

```bash
git clone --recurse-submodules https://github.com/DevvveQ/WeqBot.git
cd WeqBot
pnpm install
pnpm dev
```

### 固定宿主（weq-bot）

受控发布包使用固定入口 `weq-bot`（Windows `weq-bot.exe`）配同目录 `weq-bot.sig`，同一程序承载 CLI、WebUI 与 `--serve` daemon。入口只执行随包清单中的 `cli.mjs` / `daemon.mjs`，加载前校验宿主签名、全部外部文件摘要、release manifest 原始字节签名、平台摘要与 `.nbp_sec` 密封，并通过进程内握手确认 `bot` 角色和初始化状态。普通 Node 与外部 `--native-dir` 不会获得受保护权限。

- 构建：`pnpm build:webui && pnpm native:fetch && pnpm build:host`（`--build-sea` 需要 Node 26.13.1 或兼容 26.x；可用 `WEQBOT_SEA_NODE` 指定）
- 发布链：`node scripts/build-candidate.mjs` → `node scripts/release-handoff.mjs` → 受控环境 `node scripts/sign-handoff.mjs` → `node scripts/package-release.mjs` → `node scripts/verify-release-set.mjs` → `GH_REPO=<owner/repo> node scripts/publish-release.mjs --repo <owner/repo> ...`；所有 `gh release` 请求显式绑定目标仓库，先确认仓库可达并区分「Release 不存在」与查询失败（其他失败立即停止，不创建或写入）；候选/签名/验证/发布分离，默认 tag 工作流只产出按摘要核对的离线交接包，不发布未签候选
- 两种最终变体都通过固定入口启动，内置固定运行时；`with-node` 只额外附带官方 Node 22.23.5 分发包中的目标 `node`/`node.exe`（从 `nodejs.org/dist` 下载并校验 `SHASUMS256.txt`、归档/二进制摘要与可执行位，缓存同样复核）
- 发布必须校验五端两变体完整十包与 `SHA256SUMS.txt`（共 11 件）以及各包 `release.json` 的身份（tag/version/源码提交/目标/变体）；创建和更新已有 Release 都上传完整集合
- 签名：独立受控步骤执行 `node scripts/sign-handoff.mjs ...` 或本地阶段 `node scripts/sign-host.mjs <host-dir> bot`（私钥不进入普通构建、测试或分发）
- 自动受控签名/发布默认关闭；`vars.WEQBOT_CONTROLLED_SIGNING=true` 时还须设置受保护、经审核且已合入的不可变 `vars.WEQBOT_TRUSTED_TOOLS_COMMIT` 与受保护环境 `weqbot-release-signing` 的 `WEQBOT_RELEASE_SIGNING_KEY`；签名与发布只执行该工具提交的脚本，候选源码提交通过 `identity` job 固定，签名前/发布前用 `verify-release-tag.mjs` 复核 tag 未漂移
- 本地测试夹具：`node scripts/verify-host-fixture.mjs --native <test-host-proofs 构建产物>`；完整离线发布链 `node scripts/verify-release-chain.mjs --native <...>`
- 版本巡检：`pnpm native:watch`（或手动触发 `Native release watch` 工作流）只读查询最新正式 tag，校验清单签名、五端资产摘要/大小/密封/ABI 与到期提示，把精确候选 pin 与 diff 写到 `.native-candidates/`；不自动覆盖 `native/pinned.json`，缺 E 新角色或 B 扫描接口时标记阻塞待配套正式 native，同 tag 漂移、降级、预发布与重复候选均有保护
- 无真实账号的受保护自检：`weq-bot --self-check <wrapper.node>`（内部 `checkSigner(..., 1)`）
