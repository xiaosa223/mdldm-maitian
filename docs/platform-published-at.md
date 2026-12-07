# 每个平台的发布时间

同一期作品可以在各平台不同时间公开。SQLite 的 `tasks` 保存 `published_at`、`published_title` 和 `public_evidence`。确认公开时写入 UTC 时间，旧库中已有的时间和标题保留。历史记录缺少公开证据时，重新核验后才参与同龄复盘。定时、审核和转码各有状态，平台侧时间另存为 `platform_phase_at`。

`hub sync` 接受秒或毫秒时间戳、中文日期和带时区的 ISO 时间。工程 `publish.json` 和数据库快照的 `published_at` 使用北京时间展示，`发布记录.json` 的 `publishedAt` 使用 ISO 时间。网页可展示逐平台状态、采样年龄以及缺证据、未满龄和缺测。详情见[三平台发布与复盘](deterministic-publishing.md)。

`node --test tests/published-at.test.mjs tests/deterministic-publishing.test.mjs` 覆盖旧库迁移、元信息保留和按公开时间取样。
