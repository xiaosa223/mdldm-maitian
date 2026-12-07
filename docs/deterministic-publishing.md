# 三平台发布与复盘

## 准备、交接与提交

`src/publish-manifest.mjs` 生成按期、平台、账号绑定的发布清单。清单包含发布字段、可见性、排期、当前驱动配置和按角色排列的素材 SHA-256，另绑定声明的素材文字文件。具有相同平台、账号、正文和媒体字节的项目共享一个内容摘要，改期号、素材路径或传输驱动不会绕过。素材变动后，已确认的页面需要按新清单重新准备。Android 草稿依靠窗口、控件树和已核对的截图定位当前可逆操作。最终动作另外绑定完整截图哈希，凭据有效期五分钟。

`publication_attempts` 记录不可覆盖的意图清单，`publication_observations` 追加平台状态证据。同账号未决意图阻止另一期接力，已公开也继续保留同稿防重。两表沿用现有 SQLite 库，提交意图使用 `BEGIN IMMEDIATE` 和 SQLite 唯一约束。Android 在发出最终动作之前落盘，设备锁续期、程序重启、切换驱动和强制运行均无法重新授予动作。旧 Android journal 仍可核验，旧草稿的路径摘要不能充当新审批。

B 站只走专用 Chrome 和现有麦田发布助手。先通过创作中心渲染页匹配配置的投稿主 UID，再填稿，最后回读账号、标题、简介、标签、分区、视频文件名与上传完成、封面、可见性和定时。当前适配器为单 P 和单主封面。封面最终裁切和创作声明由 owner 在官方页面确认。完成交接记录为 `handed_off`，owner 点击后才可能观察到审核、转码、定时或公开。公开视频核验使用隔离的无登录浏览器上下文，比对作品 ID、主 UID、标题、简介及时间。字段或版本差异导致证据不足时保持待处理。

### B 站专用 Chrome 接入

首先由 owner 在可信位置确认真实投稿 UID，然后填入 `config.json` 的 `bilibiliAccounts` 中 `id: "default"` 的 `uid`。发布只使用与 `chromeProfile` 和 `chromePort` 一致的独立浏览器，默认端口为 9333。macOS 可以从目标仓库运行：

```bash
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
  --user-data-dir="$PWD/chrome-profile" \
  --remote-debugging-address=127.0.0.1 --remote-debugging-port=9333
```

将 `chromeProfile` 设置为上述独立目录的绝对路径。由 owner 在这个窗口安装麦田发布助手并登录创作中心。检查 `chrome://version` 中的资料路径以及 `lsof -nP -iTCP:9333 -sTCP:LISTEN` 的本机监听，再用 `node src/hub.mjs run <工程目录> --only bilibili` 准备稿件。选用默认 `driver: "direct"`。填稿结果以该独立窗口的渲染 DOM 为准。

## Android 驱动

小红书与 X 共用系统 ADB 短滑、窗口回读和一次性触控协议。进入页面时验证配对、解锁、显示和前台窗口。只有写入与清空才要求回读原输入法、唯一输入焦点和 ADBKeyboard 连接。

草稿清除沿 `hub android-step <期 ID> <xhs|x> --discard-draft`，逐步按截图复核。仅限本会话从空白开始并读回的字段，逐字段确认唯一焦点、已连接的 ADBKeyboard 和清空后的空值。原输入法和 HOME 均读回。清理限定本次 journal 中推送的文件，截图与 XML 的固定远端路径在每次取证后读回删除。异常窗口、锁屏、账号变化及疑似旧稿需要先由 owner 检查现场。

## 复盘

DB 的实际公开时间以平台的公开证据为准，UTC 保存。定时、审核、转码、交接和待公开核验有独立状态。旧库保存原始状态、时间和值。缺少公开证据的旧记录不进同龄统计。第 1、3、7 天分别按每个平台真实公开后 24、72、168 小时截取。用公开后、截止点前的最近样本并显示实际样本年龄，与前期同平台同龄窗口配对。未满龄、缺公开时间和缺样本分别标记。
