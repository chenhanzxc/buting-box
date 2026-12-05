# 不停、的百宝箱

个人桌面工具箱（Windows x64，Electron）。托盘常驻、本地运行，所有用户数据只保存在本机。

- 下载站：https://chenhanzxc.github.io/buting-box/
- GitHub Releases：https://github.com/chenhanzxc/buting-box/releases
- 当前版本：`0.2.0`（安装包 `ButingBox-0.2.0-setup.exe`，未签名，首次运行 Windows 可能提示“未知发布者”）

## 功能

| 模块 | 说明 |
| --- | --- |
| 总览 | 版本、下次发送时间、运行环境自检、数据位置 |
| 早睡说说 | Playwright 打开 QQ 空间、头像快捷登录；默认 23:00 前后随机延时发布图文说说，必应每日配图发完即删；可设置文案、延时范围、配图开关和发送后关机 |
| 截图工具 | 实时框选 + 延迟截图（微信没有）：启动即默认全屏选区（不含任务栏），单击显示工具条，双击直接完成，右键 / Esc 取消，Enter 确认保存；可设 0 / 3 / 5 / 10 秒延迟，窗口隐藏并倒计时，适合截菜单、弹窗 |
| 剪贴板 | 文字 / 图片 / 文件历史，全局快捷键唤起面板，点击记录即粘回原窗口 |
| 计算器 | 全局快捷键唤起，随手算数 |
| 百宝囊 | 本地软件清单，支持导入导出；新装软件检测（关闭 / 提示 / 自动三档，7 天巡检）；从清单发起卸载并清理残留 |
| 消息中心 | 发送、关机、新装软件、自动收录、环境自检、发现新版本等通知，右上角未读角标 |
| 外观 | 浅色 / 深色 / 跟随时间（默认跟随时间，19:00 后自动切深色） |
| 快捷键 | 全局快捷键可在设置页修改；设置页枚举项使用自定义分段控件，不出现原生下拉框 |
| 设置 / 日志 | 发送器、主题、更新、自启、软件检测等配置；本地运行日志 |

## 快速开始

1. 从下载站获取 Windows 安装包并安装，客户端启动后驻留托盘。
2. 打开「早睡说说」页，开启「启用定时任务」。默认 23:00 发送，随机延时 1–59 分钟；文案默认「早睡身体好」。
3. 点「登录一次」完成 QQ 授权（5 分钟内有效），登录态保存在本机浏览器配置目录。首次未配置时需扫码登录一次。
4. 想提前试发就点「立即测试」；手动发送成功会弹窗询问是否关机，定时发送成功则按设置直接关机，均留 60 秒缓冲（可用 `shutdown /a` 取消）。
5. 用快捷键唤起截图（可预设延迟截取菜单、弹窗）、剪贴板和计算器；在「百宝囊」管理已安装软件。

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
| 剪贴板面板 | `Ctrl + Shift + V` |
| 计算器 | `Ctrl + Alt + C` |
| 截图工具 | `Ctrl + Alt + S` |
| 显示 / 隐藏主窗口 | `Ctrl + Alt + H` |
| 立即发送说说 | `Ctrl + Alt + P` |

截图遮罩内：默认全屏选区，单击显示工具条，双击完成，右键或 Esc 取消，Enter 确认保存。延迟截图在截图页设置 0 / 3 / 5 / 10 秒（也可自定义），快捷键按设定延迟直接开始，期间主窗口隐藏、屏幕顶部显示倒计时。

## 数据与隐私

- 用户数据（设置、剪贴板历史、通知、工具清单、软件快照、日志）保存在 `%APPDATA%\buting-box`，不随安装包分发。
- QQ 登录态保存在设置页指定的浏览器配置目录（Playwright persistent context 的 userDataDir），路径只写在本机设置里，不进仓库、不上传。
- 截图保存在设置页指定的目录。
- 客户端只向 GitHub Releases 检查版本，不上传本地数据。自动化操作 QQ 有账号风控风险，建议低频发送。

## Windows 兜底任务

计划任务 `QQZoneDailyPost`（每天 23:00）用于客户端未运行时兜底发说说。客户端启动时会自动同步任务里的程序路径和解释器；客户端在线时兜底任务会跳过，避免重复发送。

## 目录结构

```
buting-box/
├── src/
│   ├── main/              主进程：托盘、调度、设置、更新、通知、软件检测、卸载
│   │   └── modules/       qzone.js 发说说封装
│   ├── renderer/          界面：总览 / 说说 / 截图 / 剪贴板 / 百宝囊 / 设置 / 日志
│   └── preload.js
├── tools/                 qzone_poster.py、qzone_fallback.py、screen_grab.py、win_focus_helper.ps1
├── site/                  GitHub Pages 下载站
├── build/                 图标与图标生成脚本
└── .github/workflows/     标签触发构建发布、站点部署
```

## 本地开发

```bash
npm install
npm start          # 启动客户端
npm run dist       # 构建 Windows NSIS 安装包，输出到 dist/
```

## 发版流程

1. 修改 `package.json` 的 `version`。
2. 提交改动到 `main` 并推送；只改 `site/**` 时 Pages 自动重新部署。
3. 打标签并推送，例如：

```bash
git tag v0.2.0
git push origin main
git push origin v0.2.0
```

4. `.github/workflows/release.yml` 在 Windows 上执行 `npm run dist`，把安装包和 `latest.yml` 上传到对应标签的 Release；下载站和客户端更新检查会自动读到最新版本。
5. 本机代理环境可能阻断 `github.com` 的 git 操作（502）；此时需清除代理环境变量后直连推送。

> 安装包未签名，首次运行 Windows 可能提示“未知发布者”。登录凭据只保存在本机，不要放进安装包或仓库。
