<div align="center">

<img src="build/icon.ico" width="96" alt="不停、百宝箱图标">

<h1>不停、百宝箱</h1>

<p><strong>江湖七宝所制，轻巧灵便，却能装入大量物品的传说中的名贵行囊。</strong></p>

<p>个人桌面工具箱（Windows x64，Electron）。托盘常驻、本地运行，所有用户数据只保存在本机。</p>

<p>
  <a href="https://github.com/chenhanzxc/buting-box/releases/latest"><img src="https://img.shields.io/badge/version-0.2.8-4f46e5?style=flat-square" alt="version 0.2.8"></a>
  <a href="https://chenhanzxc.github.io/buting-box/"><img src="https://img.shields.io/badge/Windows-10%2F11%20x64-0078D6?style=flat-square&amp;logo=windows" alt="Windows 10/11 x64"></a>
  <a href="#数据与隐私"><img src="https://img.shields.io/badge/local--first-yes-2e7d32?style=flat-square" alt="local first"></a>
  <a href="https://chenhanzxc.github.io/buting-box/"><img src="https://img.shields.io/badge/Pages-online-4f46e5?style=flat-square" alt="GitHub Pages online"></a>
</p>

<p>
  <a href="https://chenhanzxc.github.io/buting-box/">下载站</a> ·
  <a href="https://github.com/chenhanzxc/buting-box/releases">GitHub Releases</a>
</p>

<hr>

</div>

## 功能

| 模块 | 说明 |
| --- | --- |
| 总览 | 版本、今日执行与下次发送时间、运行环境自检、数据位置 |
| 早睡说说 | QQ 空间头像快捷登录、登录态本机保存免反复确认；默认 23:00 前后随机延时发图文说说，配图自动去重；可设文案、延时范围、配图开关与发送后关机，成功弹 60 秒倒计时可取消；可选每日 22:30 自检，异常时通知 |
| 截图工具 | 实时框选 + 延迟截图（0 / 3 / 5 / 10 秒），默认全屏选区（不含任务栏）、单击出工具条、双击完成、右键 / Esc 取消，菜单弹窗也能截 |
| 剪贴板 | 文字 / 图片 / 文件历史 + 常用语（可置顶、排序、按使用次数、从历史一键收藏），全局快捷键唤起面板（不抢焦点、Esc 关闭、置顶不进任务栏），点击记录粘回原窗口（管理员窗口需手动 Ctrl+V） |
| 计算器 | 全局快捷键唤起，随手算数 |
| 百宝囊 | 本地软件清单，支持导入导出、显示使用次数；新装软件检测（关闭 / 提示 / 自动三档，7 天巡检）；从清单卸载并清理残留 |
| 自动登录 | 可选微信 / QQ 自动登录（默认关闭），检测到登录窗口自动完成并收进托盘 |
| QQ 机器人通知 | 发说说成功 / 失败推送到 QQ 单聊，设置页填 AppID / AppSecret 并可测试；Secret 只存本机 |
| 消息中心 | 发送、关机、新装软件、新版本等通知，右上角未读角标 |
| 外观 | 浅色 / 深色 / 跟随时间（默认跟随时间，19:00 后切深色） |
| 快捷键 | 全局快捷键可在设置页修改 |
| 设置 / 数据 / 日志 | 设置分常规 / 账号与通知 / 工具与检测 / 数据与备份四类；一键备份 / 恢复本地数据、导出脱敏排查包；本地运行日志 |

## 快速开始

1. 从下载站获取 Windows 安装包并安装，客户端启动后驻留托盘。
2. 打开「早睡说说」页，开启「启用定时任务」。默认 23:00 发送，随机延时 1–59 分钟；文案默认「早睡身体好」。
3. 点「登录一次」完成 QQ 授权（5 分钟内有效），登录态保存在本机浏览器配置目录。首次未配置时需扫码登录一次。
4. 想提前试发就点「立即测试」；发送成功后弹客户端自己的 60 秒深色倒计时窗口，到点才执行关机，点「不关机」即取消（不依赖 `shutdown /a`，也不会弹 Windows 蓝色关机框）；客户端被强关则不会关机。
5. 用快捷键唤起截图（可预设延迟截取菜单、弹窗）、剪贴板和计算器；在「百宝囊」管理已安装软件。
6. 按需在设置页开启：微信 / QQ 自动登录、发说说结果推送到 QQ 机器人。首次使用 QQ 机器人需先给机器人发一条消息完成握手，并在 QQ 允许主动消息。
7. 定期到「设置 → 数据与备份」点「备份到本地」保存数据；迁移或重装后用「从备份恢复」，恢复前会自动再留一份安全快照。

## 运行环境

- Windows 10 / 11 x64；客户端本体已打包 Electron，无需单独安装。
- **仅发说说模块需要**本机 Python 3 + Playwright + Chromium。客户端会自动探测带 playwright 的解释器，一般无需手动设置 `python` 命令：

```bash
pip install playwright
python -m playwright install chromium
```

## 快捷键

以下为默认值，均可在客户端「快捷键」页修改：

| 功能 | 默认快捷键 |
| --- | --- |
| 剪贴板面板 | `Alt + A` |
| 计算器 | `Alt + D` |
| 截图工具 | `Alt + S` |
| 显示 / 隐藏主窗口 | `Ctrl + Alt + Z` |
| 立即发送说说 | `Ctrl + Shift + Alt + P` |

截图遮罩内：默认全屏选区，单击显示工具条，双击完成，右键或 Esc 取消，Enter 确认保存。延迟截图在截图页设置 0 / 3 / 5 / 10 秒（也可自定义），快捷键按设定延迟直接开始，期间主窗口隐藏、屏幕顶部显示倒计时。

## 数据与隐私

- 用户数据（设置、剪贴板历史、通知、工具清单、软件快照、日志）保存在 `%APPDATA%\buting-box`，不随安装包分发。
- QQ 登录态保存在设置页指定的浏览器配置目录（Playwright persistent context 的 userDataDir），路径只写在本机设置里，不进仓库、不上传。
- 截图保存在设置页指定的目录。
- **数据与备份**生成的 ZIP 含设置、清单、剪贴板历史、通知、日志和 QQ 登录配置——属于敏感文件，请只存本机并自行保管，不要外发。导出的排查包已剔除登录态和密钥，仅含脱敏设置与日志。
- QQ 机器人 AppSecret 只写在本机 `settings.json`，不回传界面、不写日志。配置文件采用原子写入，损坏时自动另存备份再回退默认值，不会静默覆盖丢失设置。
- 客户端只向 GitHub Releases 检查版本，不上传本地数据。自动化操作 QQ 有账号风控风险，建议低频发送。
- 客户端以普通权限运行，开机自启无 UAC 授权弹窗；安装包未签名，首次运行 Windows 可能提示“未知发布者”。登录凭据只保存在本机，不要放进安装包或仓库。
- 受 Windows UIPI 限制，普通权限的客户端无法把剪贴板内容模拟粘贴到以管理员权限运行的窗口（如高权限的 WorkBuddy）。粘贴到普通权限窗口不受影响。

<details>
<summary>Windows 兜底任务</summary>

计划任务 `QQZoneDailyPost`（每天 23:00）用于客户端未运行时兜底发说说。客户端启动时会自动同步任务里的程序路径和解释器；客户端在线时兜底任务会跳过，避免重复发送。

</details>

<details>
<summary>目录结构</summary>

```
buting-box/
├── src/
│   ├── main/              主进程：托盘、调度、设置、更新、通知、软件检测、卸载、自动登录、QQ 机器人、数据备份、Windows 编码
│   │   ├── modules/       qzone.js 发说说封装
│   │   ├── auto-login.js / qq-bot.js / data-backup.js / win-encoding.js
│   │   ├── cliphistory.js / software-watch.js / screenshot.js / scheduler.js
│   │   └── store.js / json-store.js / updater.js / config.js / main.js
│   ├── renderer/          界面：总览 / 说说 / 截图 / 剪贴板 / 百宝囊 / 设置 / 日志 / 关机倒计时
│   └── preload.js
├── tools/                 qzone_poster.py、qzone_fallback.py、screen_grab.py、win_focus_helper.ps1、win_auto_login.ps1、win_hotkey_blocker.ps1
├── site/                  GitHub Pages 下载站
├── build/                 图标与图标生成脚本
└── .github/workflows/     标签触发构建发布、站点部署
```

</details>

<details>
<summary>本地开发</summary>

```bash
npm install
npm start          # 启动客户端
npm run dist       # 构建 Windows NSIS 安装包，输出到 dist/
```

</details>
