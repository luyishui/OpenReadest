# OpenReadest · 本地优先的电子书阅读器

<p>
  <img src="./assets/logo.png" alt="OpenReadest logo" width="96" height="96" align="right" />
</p>

**安静阅读，自选同步。** 一款无账号、无订阅、无遥测的纯净电子书阅读器，支持 EPUB、PDF、FB2、MOBI、CBZ，并强化了对接私有云与自建 WebDAV 的同步体验。

*无账号 · 无遥测 · 无订阅 · 只有书*

[English](./README.md) · **简体中文** · [项目亮点](#-为什么选择-openreadest) · [界面截图](#-界面截图) · [下载安装](#-下载安装) · [WebDAV 配置](#-webdav-配置) · [许可证](#-许可证)

[![OpenReadest 仓库数据卡，每日更新](https://raw.githubusercontent.com/luyishui/OpenReadest/stats/stats/card.svg)](https://github.com/luyishui/OpenReadest/blob/stats/stats/history.json)
[![OpenReadest README 浏览量](https://tally.yukis.sh/counters/github/luyishui-openreadest/badge?theme=rule34)](https://tally.yukis.sh/counters/github/luyishui-openreadest)

*仓库数据卡通过 GitHub Actions 每日自动更新 · README 浏览量为第三方计数器，非独立访客数*

---

## ✨ 为什么选择 OpenReadest

OpenReadest 是基于 [Readest](https://github.com/readest/readest) 的非官方 Fork：去掉账号、云空间、付费订阅与遥测，专注于阅读本身，并补齐私有云与自建 WebDAV 场景下的同步体验（坚果云、Nextcloud、群晖、WebDAV NAS 等）。

- **开箱即读，无需账号** — 不登录、不订阅，本地阅读完全离线可用。
- **数据掌握在自己手里** — 书籍、笔记和阅读进度保存在本机，只同步到你自己的 WebDAV 服务器。
- **强化的 WebDAV 同步** — 双向增量同步、多端进度合并、冲突策略与可选自动同步。
- **主流格式全覆盖** — EPUB、PDF、FB2、MOBI、CBZ 一网打尽。
- **贴心的阅读工具** — 划线批注、书签、全文搜索、本地词典与拼音查词、跨书单词笔记、阅读统计、在线书源。
- **多端可用** — 桌面端、移动端与 Web 端，并支持应用内签名更新。

## 📸 界面截图

| | |
| :---: | :---: |
| [![书库](./assets/screenshots/01-library.png)](./assets/screenshots/01-library.png) **书库** — 简洁的本地优先书架，展示封面、阅读进度与状态。 | [![阅读器](./assets/screenshots/02-reader.png)](./assets/screenshots/02-reader.png) **阅读器** — 沉浸式阅读界面，附带章节目录侧栏与舒适排版。 |
| [![WebDAV 中心](./assets/screenshots/03-webdav.png)](./assets/screenshots/03-webdav.png) **WebDAV 中心** — 连接私有云、选择冲突策略并控制同步方向。 | [![在线书源](./assets/screenshots/04-book-sources.png)](./assets/screenshots/04-book-sources.png) **在线书源** — 在书源管理中添加 OPDS 目录、Z-Library 账号或 JSON 书源。 |
| [![字体与排版](./assets/screenshots/05-reader-typography.png)](./assets/screenshots/05-reader-typography.png) **字体与排版** — 细调字体、字号、字重、间距、主题与阅读布局。 | [![语言与本地词典](./assets/screenshots/06-dictionary.png)](./assets/screenshots/06-dictionary.png) **语言与本地词典** — 界面语言、翻译选项以及 StarDict / MDict 本地词典导入。 |

*截图取自 OpenReadest Web 构建，示例书籍均为公版作品。*

## 📚 功能对比

| 能力 | 原版 Readest | OpenReadest |
| :--- | :---: | :---: |
| EPUB / PDF / FB2 / MOBI / CBZ 阅读 | ✅ | ✅ |
| 划线批注、书签与阅读进度 | ✅ | ✅ |
| 桌面端与移动端支持 | ✅ | ✅ |
| 在线书源 | — | ✅ |
| 本地词典 / 跨书单词笔记 | — | ✅ |
| 阅读统计 | — | ✅ |
| WebDAV 同步 | 部分 / 无内置场景 | ✅ 强化 |
| 应用内签名更新 | ✅ | ✅ |
| 无限 AI 朗读 | ✅ | ❌ |
| DeepL 翻译 | ✅ | ❌ |

> **提示：** 如需体验完整功能（AI 朗读、DeepL 翻译等），建议使用原版 Readest：<https://github.com/readest/readest>

## 🧹 已移除能力

为了保持轻量与纯净，本 Fork 移除了以下内容：

- 账号登录
- 原项目云空间
- 付费订阅与功能
- 遥测与错误上报
- Discord Rich Presence
- KOReader 插件中的原 Readest 云同步入口

## ⬇️ 下载安装

- 从 [GitHub Releases](https://github.com/luyishui/OpenReadest/releases) 获取 **Windows**、**Android**、**Linux**、**iOS** 构建。
- 发布包附带签名更新元数据，应用内可以直接检查并安装更新。
- 本地测试时，构建产物可放在仓库根目录的 `release/` 目录中。

## ☁️ WebDAV 配置

1. 打开书库页面菜单 → **WebDAV 中心**。
2. 填写服务器地址、用户名、密码（或应用专用密码）与远端目录。
3. 点击「测试连接」，确认可用后保存。
4. 选择同步方向或双向同步，按需开启自动同步。

**服务端示例**

| 服务 | 地址示例 |
| :--- | :--- |
| 坚果云 | `https://dav.jianguoyun.com/dav` |
| Nextcloud | `https://your-cloud.example.com/remote.php/dav/files/<用户名>` |
| 群晖 / NAS | `https://your-nas.example.com:5006` |

建议使用独立目录（如 `/OpenReadest`），避免与其他程序混用。Web 端同步时，请确保 WebDAV 服务端允许跨域访问。

## ⚠️ 免责声明

**OpenReadest 是基于 [Readest](https://github.com/readest/readest) 的独立 Fork，与原项目没有隶属或合作关系。**

1. **独立性** — 本项目与 `readest/readest` 各自独立运营，拥有不同的更新计划与功能路线。
2. **功能差异** — 本项目在原项目基础上的新增与删改仅代表本项目的方向。
3. **问题反馈** — 使用本 Fork 遇到问题或有功能建议，请直接在本仓库（[luyishui/OpenReadest](https://github.com/luyishui/OpenReadest)）提出，不要打扰原项目开发者。
4. **尊重原项目** — 原项目的所有荣誉归原作者所有，本项目严格遵循原项目的开源协议（AGPL-3.0）进行分发。

感谢 [Readest](https://github.com/readest/readest) 提供的优秀基础！

## 📄 许可证

- 上游项目：Readest（<https://github.com/readest/readest>），原始版权归 Bilingify LLC 与 Readest contributors 所有。
- Fork 修改：OpenReadest 的新增与修改部分版权归 luyishui 所有。
- 许可证文本：详见 [LICENSE](LICENSE)（AGPL-3.0）。
- Fork 归属与额外版权说明：详见 [NOTICE.md](NOTICE.md)。
- 第三方组件继续按各自许可证保留与分发，完整说明见仓库内的相关声明文件。

如果你分发修改后的版本，请继续保留上游版权、许可证文本与第三方许可证声明。

## 💖 支持本项目

如果 OpenReadest 对你有帮助，欢迎支持项目的持续维护与开发：

![OpenReadest 捐赠码](./assets/donate.jpg)
