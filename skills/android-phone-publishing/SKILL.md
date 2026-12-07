---
name: android-phone-publishing
description: 用麦田和已有 ADB 操作安卓小红书及 X 编辑器，逐张核对账号、素材和文案，按 owner 的单项授权提交一次并核验本人主页。
---

# Android 手机发布

麦田需要 Node.js ≥ 22.5、系统 `adb`、设备已安装 ADBKeyboard、已配对且已有 ADB 会话。Direct 模式在 `android.address` 写手机的 LAN 或 Tailscale IPv4 与 `:5555`。Forwarder 模式写 `"mode":"forwarder","address":"127.0.0.1:15555"`，由 owner 另行维护现有转发。麦田只消费该端点。原附件中的 Linux systemd 安装器、硬编码手机地址和代理 Python 进程属于原部署环境。运行时无需安装 npm 依赖或启动转发器。操作与取证边界见 [三平台发布与复盘](../../docs/deterministic-publishing.md)。

预检使用当前已连接的设备。用 `MAITIAN_CONFIG` 可以指定已有配置文件：

```sh
MAITIAN_CONFIG=/absolute/path/config.json node src/android/preflight.mjs
```

通过要求 `get-state=device`、`dumpsys power` 明确报告 `mWakefulness=Awake`、`dumpsys window policy` 显示未锁屏证据、`wm size` 返回一个物理尺寸和至多一个覆盖尺寸，且能从 `settings get secure default_input_method` 读出原输入法组件。HyperOS 的 `KeyguardServiceDelegate` 段允许标题末尾省略冒号，段内必须有 `showing=false` 和 `inputRestricted=false`。读数缺失、有矛盾或格式改变时停手。命令不配对、不调用 `adb connect`，也不唤醒、解锁、切换输入法或打开应用。`scripts/phone_preflight.sh` 调用同一入口。

## 逐步截图审核

1. 用 `node src/hub.mjs run "<工程目录>" --only xhs` 或 `--only x` 登记现有发布工程、保存快照并获取第一张截图。已有项目可以先 `plan`，排期记录不授权发帖。失败或待复核时返回同一结构，包含绝对封面、配图、视频路径、标题、正文、话题、诊断和截图路径。
2. 打开输出中最新的本地 PNG，逐张目视确认前台应用、当前页面、正要点击的控件、字段焦点和当前内容。当前截图和已验证控件同时支持下一步时，才传回输出中的 `review` 值。每次动作后再看新图，继续前重新取凭据。截图变化使旧凭据失效，单步命令不接受坐标参数。坐标来自控件的当前 bounds，附件的 1080×2400 参考位置经实际尺寸缩放后必须落在对应控件中。
3. 核对小红书底栏「我」页上的当前用户昵称和小红书号，再从底栏正中央红色加号进入。X 可在首页打开导航抽屉核对当前登录 handle，回到首页后用右下角浮动加号打开草稿并再次核对编辑器账号。内容里的同名、作者简介和他人主页不能作为身份依据。账号不匹配就停，交给 owner 处理。只填写经核对的新建空白编辑器。
4. 合成图片/视频先以唯一文件名推送到 `DCIM/MaitianMuse` 并发媒体扫描。选择时每张截图都核对专用相册、文件名、媒体格和顺序。小红书图文使用 `mode: "images"` 和 `images` 工程相对路径列表，视频使用 `mode: "video"`、`video` 或工程顶层 `video`，封面从 `covers` 取得。相册仅显示缩略图、看不到确切文件名或选择状态时，请带着交接中的文件人工确认。勿随意选首张或用私有相册内容代替。
5. 聚焦后每个字段只广播一次 UTF-8 Base64。保留输入前后的截图，逐字核对标题、换行、话题和正文。当前动作若需要清除已精确确认属于本次的字段，只使用一次 `ADB_CLEAR_TEXT`。每次输入后的 `finally` 先恢复会话读出的原输入法并回读，失败时尝试受控 `android.fallbackIme`（默认 `com.iflytek.inputmethod.miui/.FlyIME`）并报告实际恢复结果。麦田的预填保留编辑器。

```sh
node src/hub.mjs android-step <期ID> xhs
node src/hub.mjs android-step <期ID> xhs --review <当前截图凭据>
```

B 站和 Chrome 小红书由 owner 提交。Android 小红书与 X 的普通 `run` 把预填内容留在编辑器。

## 单项授权发布

只有收到 owner 对本期、该平台的明确立即发布指令，才可在当次执行中使用对应授权参数。网页、守护进程、普通运行和排期仅准备草稿或取证。排期尚未到点、编辑器已设定时、当前命令带 `--draft`、`--manual` 或 `--verify` 时保留人工处理。小红书在 `config.manual` 里也保留人工提交。授权参数和截图凭据按平台使用。

先取得提交确认截图。Codex 逐张核对「我」页当前主账号与编辑器发帖身份、精确标题和正文、全部配图或视频与封面，以及立即发布设置。关联账号不作凭据。账号证据不全时交给 owner，保持手机现有登录。小红书再次运行纯净文案校验，现场以实际编辑页的唯一「发布笔记」控件为准。确定无误后在带本期授权的命令中传入最新截图凭据。安卓两平台的提交凭据有效期为 5 分钟，当前截图或控件树变化会要求重新审核。

```sh
node src/hub.mjs submit <期ID> xhs --authorize-xhs
node src/hub.mjs submit <期ID> xhs --authorize-xhs --review <当前截图凭据>
node src/hub.mjs android-step <期ID> xhs --verify
node src/hub.mjs android-step <期ID> xhs --verify --review <当前截图凭据>
```

```sh
node src/hub.mjs submit <期ID> x --authorize-x
node src/hub.mjs submit <期ID> x --authorize-x --review <当前截图凭据>
node src/hub.mjs android-step <期ID> x --verify
node src/hub.mjs android-step <期ID> x --verify --review <当前截图凭据>
```

点击前先保存提交标记。超时、重复提示或结果不明时，只能走 `--verify`。从本人主页首条或置顶卡片确认同一篇新作品。小红书须核实公开可见、作者昵称与小红书号、精确标题及正文、发布时间和该笔记永久链接。X 核对作者、完整正文、新帖子 ID、时间、公开可见和永久链接。证据完整后保存证明截图并记为已发布。owner 人工提交后也用 `--verify`。

核验完成或清除本会话草稿后，麦田回读原输入法并返回 HOME。X 本人档案能证明账号但缺少作品链接时允许准备草稿，单项发布仍要求可核验的主页基线。锁屏、身份不符或未知窗口时暂停动作。证据不足时维持待核验状态，下一次可从 HOME 按截图重新打开小红书续验。

## 通道诊断与边界

1. `unauthorized` 时由 owner 检查已有 ADB host 信任或重新配对。读取和操作都应先停。
2. Forwarder 端点失败先查现有本地监听和服务健康。无需麦田重复安装或后台拉起。
3. 本地通道正常而设备 `offline` 时，核对无线调试开关、手机当前 WLAN/Tailscale 地址和已有 ADB 目标。
4. ADB 读数正常且首次打开身份核对页面的短滑无变化时，最多重试一次。打开新稿或最终提交后若缺少预期页面证据，保留会话记录并停止，由 owner 核对手机现场。
5. Owner 核实某项后继续查下一条假设。锁屏、证据冲突和界面不明时停手。已保存的 `inFlight` 表示动作结果不明，需人工检查现场。有提交标记时仅走核验。

`/sdcard/_shot.png` 在每次拉回后的 `finally` 立即删除并读回目录核对，UI 树临时文件也清理。截图存于工程的 `发布档案/android-<平台>`，仅在受控本地路径查看，注意工程在共享盘时的访问边界。不要将整份 ADB 输出、设备截图、账号信息或凭证发到群聊。

标题、简介、正文、标签、备注、声明的素材文字和 UTF-8 文字文件由同一纯净文案校验拦截联系方式、引流、二维码文字和外链。图片像素、视频画面、未声明字幕及二维码图案需逐张目检，静态表单校验无法扫描。合成回归证明操作边界，真机界面版本和未暴露可访问性数据需重新取证。
