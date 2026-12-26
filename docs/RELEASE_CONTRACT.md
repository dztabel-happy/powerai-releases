# PowerAI 发布契约

## 1. 发布边界

- dev、正式版构建与发布验收统一由本公开仓库的 GitHub Actions 执行。
- 本仓库公开发布工作流、安装包、自动更新元数据、发行说明及专用测试产生的验收结果。
- 源代码和发布凭据不得写入 Git 历史、制品、缓存或日志。
- 桌面端内置的部分 Kit 由构建作业从私有仓库取源码编译，版本标签和提交钉在 Desktop 源码里。
  “Fetch pinned kit sources”是唯一拿到 Kit 只读密钥的步骤；取源码和编译的输出只留在 runner 上，
  源码不缓存、不上传。macOS 作业在准备签名凭据之前编译 Kit。

新增一个从源码构建的 Kit：

1. 在 Kit 仓库登记新的只读 Deploy Key，私钥存为本仓库 `release` environment 的 `<KIT>_CORE_DEPLOY_KEY`。
2. 把这个名字加进 `build-release.yml`、`windows-document-candidate.yml` 和 `acceptance-failure-continuity.yml`
   的“Fetch pinned kit sources”；三处不一致时测试失败。先合并到 main。
3. 在 Desktop 的 `scripts/prepareBundledKits.js` 加一段 `source` 配置。

### Source selection and approval

- Every manual run that accepts a source ref needs one `release-approval` before a
  job receives a private-source key. The run name shows the selection to approve.
  Source refs are full commit SHAs; only the spreadsheet harness also accepts `main`,
  and it records the commit it used.
- `build-release.yml` keeps its single approval. Its installed-update and macOS
  acceptance calls do not ask again, because their refs and version equal the
  inputs approved in that run on main. Any other caller or selection does ask.
- A release checks out `refs/heads/main` of both source repositories and stops unless
  each tip is the approved commit. Candidates check out the approved SHA itself.
- Checkouts in these workflows do not persist credentials for later build steps.
- A release stops unless each packaged app contains a nonempty `LICENSE`, its own
  `THIRD_PARTY_NOTICES.txt` and the Agent's `THIRD_PARTY_NOTICES.txt`. Enable this
  only once main of both source repositories produces these files; older commits
  cannot be released afterwards. The `arm64-candidate` mode and the standalone
  workflows do not require them.

## 2. 版本规则

- 使用 SemVer，应用版本、Git tag 和更新元数据版本必须一致。
- 正式通道使用 `vX.Y.Z`；dev 预发布使用 `vX.Y.Z-dev.N`（点号，顺接下一个正式版：
  `0.1.33 → 0.1.34-dev.1 → 0.1.34-dev.2 → 0.1.34`）。
- 版本号带预发布段时，Release 必须标记为 `prerelease` 且不得占据 `latest` 指针。
- **正式版必须由产品负责人明确确认后才能发布；未确认时一律发 dev 版。**
- 完整流程（通道、镜像目录与保留策略、客户端行为、命令）见 powerai-desktop 仓库的
  `docs/contributing/release.md`。
- 已发布版本及其制品不可覆盖或重新上传；修复必须提升版本号。

## 3. 必需制品

当前发布通道提供 Windows x64 与 macOS arm64。Windows 安装包暂不签名，Release 说明必须明确标注；macOS 用 Developer ID 签名并经 Apple 公证。

Windows 构建完立即发布；macOS 提交 Apple 后交给 `finalize-notarization`，公证通过后把 macOS 制品追加到同一个 Release。主工作流继续等待完整镜像与两平台验收，只有实际通过才报告整版完成。Mac 排队不阻止 Windows 制品先行可用。
Apple 排队时间不可预测，让发布等它是 2026-08 之前 macOS 停滞的直接原因。

macOS 仅提供 arm64（Apple Silicon）。Intel 机型不在当前发布范围内。

### macOS arm64

- `PowerAI-X.Y.Z-mac-arm64.dmg`
- `PowerAI-X.Y.Z-mac-arm64.zip`
- 对应 blockmap
- `latest-arm64-mac.yml`
- 兼容通道需要时发布 `latest-mac.yml`

### Windows（当前）

- `PowerAI-X.Y.Z-win-x64.exe`
- 对应 blockmap
- `latest.yml`
- `PowerAI-X.Y.Z-win-x64.zip`
- `powerai-staged-update.json`（Windows 秒切更新 ZIP 的版本、大小和 SHA-512）
- 发布 ARM64 时增加安装包、blockmap 与 `latest-win-arm64.yml`

所有平台共用 `release-provenance.json`，记录 Desktop / Agent 来源提交及制品 SHA-256。
macOS 追加制品时扩展同一份来源清单；不得修改已发布 Windows 制品的摘要。

## 4. 原子发布

原子性以**平台**为单位，不以 Release 为单位：每个平台的安装包与它的更新元数据
必须同时出现，跨平台则允许先后。macOS 要等 Apple 公证，而 Apple 的排队时间没有
上界；把整个 Release 绑在它上面，就是 2026-08 之前 macOS 停滞的直接原因。

Windows（发布时立即完成）：

1. 从固定且已合并的源代码提交构建。
2. 完成制品验证。
3. 创建 Draft Release 并上传 Windows 全部制品。
4. 校验文件名、版本、大小、摘要和更新元数据引用。
5. 重新下载远端制品逐字节核对，一致后转为正式（dev 版标记 prerelease 且不取 latest）。

macOS（公证通过后追加到同一个 Release）：

1. 与 Windows 同一次运行、同一组提交，签名后提交 Apple，**不等待结果**。
2. 已发布的 Release 上挂 `notary-state.json` 作为待办标记。
3. 上传待办标记后自动派发该版本的 `finalize-notarization`；每半小时的定时轮询保留为重试。Apple 判定 Accepted 后 staple、重建 dmg/zip。
4. 只校验并**追加** macOS 制品与 `latest-arm64-mac.yml`/`latest-mac.yml`，
   逐字节核对。**不得重传 Windows 制品**（它们已在公开下载中），
   **不得重设 Release 的 latest 指针**（该指针属于发布它的那条产线；在这里重设
   等于把它交给最后完成公证的版本，而那未必是最新版本）。
5. 终态必须清除标记：Accepted 追加后清除；Invalid 只在作业日志记录状态和 submission id（不公开 Apple 日志），改标题后清除；
   待公证包超出保留期后改标题并清除。轮询按计划运行，留下无法完成的标记
   等于每 30 分钟失败一次，永不停止。

禁止先发布更新元数据、后补安装包；否则客户端可能发现一个无法下载的版本。

## 5. 客户端体验

- 后台检查到新版本后，在侧栏“设置”右侧显示蓝色“更新”按钮，不强制弹窗。
- 用户点击后开始下载并显示进度。
- 下载完成后按钮变为“重启更新”；用户确认后退出并安装。
- “设置 → 关于 → 检查更新”保留为手动入口。
- 更新失败必须保留当前可用版本，并向用户显示可重试错误。

## 6. 发布验收

### 自动串联

只需派发一次 `build-release.yml` 并完成既有的 `release-approval` 审批。无需人工继续派发公证、升级验收或手工同步 VPS：

1. 构建前冻结本次版本、两仓源码提交、发布工具提交、运行编号及可用的旧版本。升级起点按所选架构选取较早的同通道公开版本；缺少完整来源则提前失败。
2. Windows 构建必须完成表格预览、真实模型图片、标题栏、23 项故障连续性验收。缺少凭据、脚本、结果或跳过必需验收均阻止发布。
3. Windows 发布后等待 VPS 定时镜像到达本次来源清单，再自动调用安装态升级验收。旧安装包必须先通过原始发布来源清单的 SHA-256 核对。
4. 自动派发公证收尾，同时等待五个 Mac 制品、来源清单和公共镜像一致，且待办标记已移除。公证工作流的绿色空跑不代表制品完成。
5. 在 macOS runner 下载正式发布包，验证清单、签名、公证、装订、Gatekeeper 和包内 Agent 来源，再对原包运行表格预览、提前切换/关闭、保存、重新打开和外部重载验收；运行前后验证原包关键文件未改变。
6. 主工作流依据各阶段状态及真实验收 JSON 汇总结果。缺失、失败、跳过、版本或源码不一致均报告 `NOT ACCEPTED`。报告、来源计划及验收证据保留 90 天。

同一时间只允许一条发布链运行，防止较新版本改变正在验收的通道；架构候选验证使用独立并发组。Windows 镜像等待上限 35 分钟，完整公证/镜像等待上限 90 分钟。超过时限会明确失败，公证定时任务仍会继续；待外部故障消除后可重跑失败作业，不覆盖或重复发布已有制品。

总结果显示在原始 Build 工作流和 Job Summary 中，沿用 GitHub Actions 的工作流通知。是否收到邮件或网页通知取决于账户的 Actions 通知设置；流水线不另行发送 Slack 或邮件。正常运行无需盯守，失败会留下可定位的阶段和用例状态。

### 公开验收诊断

工作流日志、Job Summary 和 artifact 都是公开的。验收脚本的输出、证据和截图只写在 runner 上，完整的本地核对（包括全部 23 项故障连续性用例）在 runner 上读取它们。随后工作流只发布 `scripts/public-acceptance.mjs` 新生成的 JSON：已知标识、布尔值、有界数值、摘要，以及状态或阶段。请求与回答文本、错误信息、路径、截图、日志和证据目录一律不上传；步骤失败、被取消或没有留下证据时也一样，此时状态会如实标明，作业仍然失败。需要比用例和阶段更深入的诊断时，在私有 Desktop 仓库复现。

Mac 构建、公证与正式包验收使用 `macos-15`；`macos-14` 将于 2026-11-02 退役，2026-10-12 起安排间歇停机，见 [GitHub runner 公告](https://github.com/actions/runner-images/issues/13518)。

### 独立复核

安装态升级验收也保留本仓库的手工入口，私有 `powerai-desktop` 不保留重复的 Actions 入口：

```bash
gh workflow run verify-desktop-update.yml --repo dztabel-happy/powerai-releases --ref main \
  -f desktop_ref=<40位验收脚本提交> \
  -f from_version=0.1.38 -f to_version=0.1.39 \
  -f target_channel=stable -f require_windows_signature=false
```

`desktop_ref` 固定验收脚本版本，与安装包自身的来源清单分别记录。测试脚本保留在私有源码仓库，通过现有 `release` environment 的只读密钥读取；不上传源码目录或用户真实数据。

dev 验收选择 `target_channel=dev`：从冻结的旧安装版进入关于页，必要时打开预发布开关后更新；自动串联默认选择较早的 dev，独立入口也可验证正式版进入 dev。目标必须是该通道当前最高的公开版本；正式版比 dev 新时，dev 通道指向正式版，验收仍应成立。`require_windows_signature` 只控制来源安装包及旧程序的 Authenticode 检查，与工作流所在仓库是否公开无关。

升级状态同时写入日志、Job Summary 和保留 90 天的 artifact；artifact 包含状态字段、通过后的验收摘要和来源安装包校验，原始验收 JSON 与诊断只留在 runner 上。上传步骤保持独立，不能用上传失败掩盖功能判据，也不能把功能失败改报通过。升级和 swap helper 等验收仍可独立手动运行，不重复构建或覆盖已发布安装包。

此工作流在 Windows runner 上使用隔离的合成测试配置，采用 controlled relaunch，检查版本升级、测试标记保留、
文档转换和窗口安全区。它不替代首次自动重启、真实账号、完整历史库迁移、手机 relay 或 macOS 安装态升级验收；原始 route=unknown 也不得改写成已经证明了某条升级路径。

内测版本发布后，在真实 Windows 机器上使用已经安装的旧版本验证：

1. 发现新版本；
2. 下载进度与状态正确；
3. 重启并完成安装；
4. 应用版本已提升；
5. 用户会话和设置完整；
6. 首次启动完成固定版本、校验和受信任的 LibreOffice 安装，并以真实 DOCX → PDF 转换证明可用；
7. Windows 原生窗控的安全区有效，应用按钮不得进入最小化、最大化和关闭按钮区域；
8. 更新失败不会造成重启循环或不可启动状态。

上述验收用于确认真实机器上的 Windows Installer、网络、LibreOffice、原生窗控和用户数据行为，不阻塞内测安装包发布。发现问题时停止该版本分发，并以更高版本修复。

macOS 每次发布必须满足：Developer ID 签名（`codesign --verify --deep --strict`
且 Authority 为 Developer ID Application）、Apple 公证通过并 staple、
`spctl --assess` 放行。这三项由 `finalize-notarization` 强制执行，任何一项不过
就不追加 macOS 制品。

2026-08-31 的 macOS 历史验收记录覆盖更新发现、下载与校验：本机
0.1.0 arm64 包在隔离环境启动，从镜像 dev 通道解析出 `latest-arm64` 频道、发现
`0.1.38-dev.1`、下载 337MB zip 并通过 sha512 校验，界面给出"重启更新"。落盘
文件的 sha512 与 Release 中的制品逐字节一致。该记录未覆盖实际安装和新版启动，
不能作为完整旧版→新版升级通过的证据；涉及更新链路改动时应另行记录安装态结果。

每个引入 macOS 制品的自动发布现在均在 CI 上下载正式包验签并运行表格验收，替代此前 dev 版只做尺寸核对的惯例。它覆盖真实包运行，不代表 Mac 安装态自动升级、真实模型对话或任意 OOXML 内容逐字节保真；涉及这些能力时另行补充对应实测。

## 7. 回滚

不覆盖旧 Release。出现问题时停止当前版本分发并发布版本号更高的修复版本；客户端不得静默降级。

## 8. 制品保留

- GitHub Release 中的安装包、更新元数据和来源证明是发布记录，不自动删除。
- GitHub Actions 构建中间产物保留 1 天，只用于同一次工作流内传递。唯一例外是
  待公证的 macOS 签名包（`macos-pending`，保留 14 天）：它要跨工作流交给
  `finalize-notarization`，且必须活过 Apple 的排队时间。本自动发布链的来源计划、验收结果和公开状态文件保留 90 天；原始诊断和截图不上传。
- 清理 Actions 中间产物不得删除 Release 资产，也不得改变已发布版本。

## macOS recovery trust boundary

`notary-state.json` and `release-provenance.json` are replaceable release assets, so
`finalize-notarization` only uses them to find a build. Before any private checkout,
`scripts/notary-handoff.mjs` requires GitHub's record of a `build-release.yml` run on
main with one attempt whose guard, approval and macOS jobs all succeeded, and the
release plan and signed app those jobs uploaded. The run itself may still be in
progress, because it waits for the finalizer. Once Apple has answered, the marker
must equal the state file uploaded with the signed app.

Only a verified rejection or a proven expiry changes the release and drops its marker.
Apple's `Invalid` and `Rejected` both count as a rejection, and both require that same
match with the signed app's state file before any cleanup.
A mismatch or a failed request changes nothing: other pending releases continue, the
run ends red, and the next poll tries again. A persistent mismatch needs a maintainer
to inspect the marker. No approval prompt is added to scheduled recovery.

Renaming the guard, approval or macOS job in `build-release.yml`, or changing the
`macos-pending` retention, requires the same change in `notary-handoff.mjs`.

### Interrupted macOS publication

The finalizer refuses a release whose provenance already lists all five macOS assets
while `notary-state.json` remains: an earlier run stopped after publishing. This says
nothing about whether the files are intact. Nothing is changed automatically, and
polls stay red until a maintainer finishes these steps:

1. Check that no finalizer run is active. Compare the version, both source commits and
   build URL in `release-provenance.json` with the build run's `release-plan` artifact.
2. Download every asset the provenance lists, Windows included. Each SHA-256 must equal
   both the provenance entry and the digest GitHub shows for that asset.
3. If anything is missing or different, stop. Keep the marker, do not replace assets,
   and ship a fix under a higher version.
4. If everything matches, delete only the `notary-state.json` asset. Then correct the
   release notes to say that macOS arm64 is signed and notarized.
5. Run `verify-macos-release.yml` with that version and those commits. It checks the
   signature, notarization and runtime, and refuses to run while the marker exists. If
   it fails, stop distribution and ship a higher version.
6. Use "Re-run failed jobs" on the original build to refresh its final result, never
   "Re-run all jobs", which stops because the tag exists. If a newer release has since
   replaced it in the channel, that result stays failed; keep the step 5 run as evidence.

If `release-provenance.json` itself is missing, for example because its replacement
upload was interrupted, the finalizer also refuses and changes nothing. Preserve the
release, its assets and the marker until a maintainer has verified them against the
approved build run and its `release-plan`. There is no automatic repair, and the steps
above do not apply without a provenance file to compare against.

## Pre-merge Windows document tools check

For Desktop or Agent changes affecting bundled Windows document executables, their
launchers, install locations or native build dependencies, run
`windows-document-candidate.yml` on this repository's main branch. Use the
reviewed Desktop and Agent commit SHAs. Attach the run link to the PR and require
the run to pass for that source pair before merging. It checks Windows x64;
`windows_arm64=true` adds ARM64 when an ARM64 package is going to be shipped. Rerun
after a change to the candidate code. Extend the installed smoke test when another
native tool needs a different real operation.

A Desktop change that only upgrades bundled kits to released versions (version,
commit and skill, as written by Desktop's `bumpBundledKit.js`) does not need this
run when each version passed the Windows tests of its own repository. The release
build installs the package of every Windows architecture it ships, starts each kit
and publishes nothing when a check fails.

Each runner builds the installer with the release build action, installs it,
extracts known text with its private pdftotext and reads back a Word document
created by its installed DocxKit launcher. It starts every bundled kit and compares
its version with the pin in the Desktop checkout, and for kits built from a private
source tag the recorded commit too, and logs both. Success is recorded in the job
summary with the source commits. On failure the job log names the phase, and
an installed-tool status with command names and exit codes, but no tool output, is
retained for three days when produced. The
workflow has read-only repository permissions and does not publish installers.

## Windows ARM64 (optional architecture)

The release workflow keeps Windows x64 and macOS arm64 as its default. Setting
`windows_arm64=true` adds a native `windows-11-arm` build from the **same Desktop
and Agent commits**, with the same packaged acceptance gates. No separate product
branch or application identity is used. Both selected Windows jobs must pass before
Windows publication. macOS notarization is unchanged.

For pre-merge certification, use `mode=arm64-candidate`: only the ARM64 job runs,
full 40-character source commits remain required, and the existing approval and
private-source environments still apply. This mode accepts feature commits but
**cannot publish a release or a notarization marker**. Its installer is retained as
a short-lived Actions artifact. `mode=release` still requires current main tips.

Windows x64 keeps `latest.yml` and `powerai-staged-update.json` without a format
change. ARM64 adds `latest-win-arm64.yml` and `powerai-staged-update-arm64.json`.
The ARM64 metadata is renamed from its isolated build output before flattening,
so it cannot replace x64 metadata. Both architectures are verified against their
own installer/ZIP hashes and recorded in the same release provenance. The mirror
already copies and verifies these assets without architecture-specific logic.

`windows-release.mjs prepare|provenance|verify` takes an optional final target
argument: `x64` (the unchanged default), `arm64`, or `all`. Candidate verification
is not a production capacity, physical laptop, or long-running task claim.

## VPS 镜像与备份

VPS 的定时任务每 10 分钟同步公开 Release。`latest/` 保留当前正式版，`dev/` 保留当前 dev；更新采用校验后原子替换。为增量升级保留必要的历史 blockmap。未发布 Windows ARM64 时保留它上一次真实发布的五个文件和原始来源清单；`hold/` 是独立保留目录，不随发布清理。

镜像脚本的 `.previous-*` 仅用于原子交换回滚，成功后自动清理，不会每次发版积累一整份备份。`/var/backups/powerai-mirror-*` 是维护脚本时人工创建的事故恢复快照，不属于日常发布流程；端到端验收通过并保存小型维护记录后，才删除明确指定的旧快照。快照使用硬链接，禁止改写或 chmod 链接中的制品；删除只解除备份目录引用。
