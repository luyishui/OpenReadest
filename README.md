# OpenReadest · Local-First E-Reader with WebDAV Sync

<p>
  <img src="./assets/logo.png" alt="OpenReadest logo" width="96" height="96" align="right" />
</p>

**Read quietly. Sync on your own terms.** A clean, account-free e-reader for EPUB, PDF, FB2, MOBI and CBZ — with rock-solid WebDAV sync to your own private cloud.

*No account · No telemetry · No subscription · Just books*

**English** · [简体中文](./README_ZH.md) · [Why OpenReadest](#-why-openreadest) · [Screenshots](#-screenshots) · [Download](#-download--install) · [WebDAV Setup](#-webdav-setup) · [License](#-license)

[![OpenReadest repository stats, updated daily](https://raw.githubusercontent.com/luyishui/OpenReadest/stats/stats/card.svg)](https://github.com/luyishui/OpenReadest/blob/stats/stats/history.json)
[![OpenReadest README views](https://tally.yukis.sh/counters/github/luyishui-openreadest/badge?theme=rule34)](https://tally.yukis.sh/counters/github/luyishui-openreadest)

*Repository stats update daily via GitHub Actions · README views is a third-party counter, not unique visitors*

---

## ✨ Why OpenReadest

OpenReadest is an unofficial fork of [Readest](https://github.com/readest/readest) that strips away accounts, cloud storage, subscriptions and telemetry, and focuses on reading itself — plus a much stronger WebDAV story for private clouds and self-hosted servers such as Jianguoyun, Nextcloud, Synology and generic WebDAV NAS.

- **Open and read, no sign-up** — no login, no subscription, no network required for local reading.
- **Your data stays yours** — books, notes and reading progress live on your own device and sync only to the WebDAV server you choose.
- **Enhanced WebDAV sync** — two-way incremental sync, multi-device progress merging, conflict strategies and optional auto-sync.
- **Every mainstream format** — EPUB, PDF, FB2, MOBI and CBZ in one reader.
- **Thoughtful reading tools** — highlights and annotations, bookmarks, full-text search, local dictionaries with pinyin lookup, cross-book word notes, reading statistics and online book sources.
- **Available everywhere** — desktop, mobile and web builds, with signed in-app updates.

## 📸 Screenshots

| | |
| :---: | :---: |
| [![Library bookshelf](./assets/screenshots/01-library.png)](./assets/screenshots/01-library.png) **Library** — a clean, local-first bookshelf with covers, reading progress and status. | [![Reader view](./assets/screenshots/02-reader.png)](./assets/screenshots/02-reader.png) **Reader** — distraction-free reading with a chapter sidebar and comfortable typography. |
| [![WebDAV center](./assets/screenshots/03-webdav.png)](./assets/screenshots/03-webdav.png) **WebDAV Center** — connect your private cloud, pick conflict rules and control sync direction. | [![Online book sources](./assets/screenshots/04-book-sources.png)](./assets/screenshots/04-book-sources.png) **Online Book Sources** — add OPDS catalogs, Z-Library accounts or JSON sources in the source manager. |
| [![Typography settings](./assets/screenshots/05-reader-typography.png)](./assets/screenshots/05-reader-typography.png) **Font & Layout** — fine-tune fonts, size, weight, spacing, themes and reading layout. | [![Language and dictionaries](./assets/screenshots/06-dictionary.png)](./assets/screenshots/06-dictionary.png) **Language & Local Dictionaries** — interface language, translation options and local StarDict / MDict dictionary import. |

*Screenshots captured from the OpenReadest web build with public-domain sample books.*

## 📚 Feature Comparison

| Capability | Upstream Readest | OpenReadest |
| :--- | :---: | :---: |
| EPUB / PDF / FB2 / MOBI / CBZ reading | ✅ | ✅ |
| Highlights, bookmarks and reading progress | ✅ | ✅ |
| Desktop and mobile apps | ✅ | ✅ |
| Online book sources | — | ✅ |
| Local dictionaries / cross-book word notes | — | ✅ |
| Reading statistics | — | ✅ |
| WebDAV sync | Partial / no built-in scenario | ✅ Enhanced |
| Signed in-app updates | ✅ | ✅ |
| Unlimited AI read-aloud | ✅ | ❌ |
| DeepL translation | ✅ | ❌ |

> **Tip:** For the full feature set (AI read-aloud, DeepL translation and more), use upstream Readest: <https://github.com/readest/readest>

## 🧹 Removed Capabilities

To keep the app lean and private, this fork removes:

- Account sign-in
- Upstream cloud storage
- Paid subscriptions and features
- Telemetry and error reporting
- Discord Rich Presence
- Upstream Readest cloud-sync entry from the KOReader plugin

## ⬇️ Download & Install

- Grab builds for **Windows**, **Android**, **Linux** and **iOS** from [GitHub Releases](https://github.com/luyishui/OpenReadest/releases).
- Release builds include signed in-app update metadata, so the app can check for and install updates directly.
- For local testing, build artifacts can be placed in the repository's `release/` directory.

## ☁️ WebDAV Setup

1. Open the library page menu → **WebDAV Center**.
2. Fill in the server URL, username, password (or app password) and remote directory.
3. Click **Test Connection**, then save.
4. Pick a sync direction or two-way sync, and optionally enable auto-sync.

**Server examples**

| Service | Example URL |
| :--- | :--- |
| Jianguoyun (坚果云) | `https://dav.jianguoyun.com/dav` |
| Nextcloud | `https://your-cloud.example.com/remote.php/dav/files/<username>` |
| Synology / NAS | `https://your-nas.example.com:5006` |

Use a dedicated directory (for example `/OpenReadest`) so other apps do not interfere. When syncing from the web build, make sure the WebDAV server allows cross-origin requests.

## ⚠️ Disclaimer

**OpenReadest is an independent fork of [Readest](https://github.com/readest/readest) and is not affiliated with or endorsed by the upstream project.**

1. **Independence** — OpenReadest and `readest/readest` are separate projects with their own roadmap and release schedule.
2. **Feature differences** — additions and removals in this fork reflect this project's direction only.
3. **Feedback** — if you hit a problem in this fork or have a feature request, please open an issue in this repository ([luyishui/OpenReadest](https://github.com/luyishui/OpenReadest)) rather than contacting upstream maintainers.
4. **Respect for upstream** — all credit for the original project belongs to its authors. This fork is distributed under the same license (AGPL-3.0).

Many thanks to [Readest](https://github.com/readest/readest) for the excellent foundation!

## 📄 License

- Upstream project: Readest (<https://github.com/readest/readest>); original copyright belongs to Bilingify LLC and Readest contributors.
- Fork modifications: copyright belongs to luyishui.
- License text: see [LICENSE](LICENSE) — AGPL-3.0.
- Fork attribution and additional copyright notes: see [NOTICE.md](NOTICE.md).
- Third-party components retain their own licenses and notices; full details are kept in the repository's notice files.

If you redistribute a modified version, keep the upstream copyright, license text and third-party license notices intact.

## 💖 Support OpenReadest

If OpenReadest is useful to you, consider supporting its ongoing maintenance and development:

![OpenReadest donation QR code](./assets/donate.jpg)
