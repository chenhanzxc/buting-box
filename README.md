# 不停、的百宝箱

个人桌面工具箱。当前内置两个模块：

1. **下载站**：GitHub Pages 静态页，自动指向 GitHub Releases 里的最新 Windows 安装包。
2. **早睡说说**：已接入原【定时自动发QQ说说方案】——Playwright 浏览器自动化 + QQ 客户端头像快捷登录，随机延时后发布图文说说，配图发完即删。

## 目录结构

```
buting-box/
├── src/
│   ├── main/            主进程：托盘、调度、设置、更新、日志
│   │   └── modules/     qzone.js 调用原方案脚本
│   ├── renderer/        客户端界面
│   └── preload.js
├── tools/
│   └── qzone_poster.py  原方案脚本（已改为支持环境变量）
├── site/                GitHub Pages 下载站
├── build/               图标
└── .github/workflows/   打标签自动构建并发布安装包
```

## 本地开发

```bash
npm install
npm start          # 启动客户端
npm run dist       # 构建 Windows NSIS 安装包，输出到 dist/
```

运行说说模块需要本机有 **Python 3 + Playwright**（原方案已依赖），并安装 Chromium：

```bash
pip install playwright
python -m playwright install chromium
```

## 说说模块怎么用

1. 客户端「早睡说说」页有一个 **启用定时任务** 开关，默认关闭。打开后才会按设定时间发送；关闭时点「立即测试」仍可手动发一条。
2. 默认时间是 23:00，开启“定时随机延时”后会在 23:01–23:59 之间随机发；手动测试立即发。
3. 默认配一张必应每日美图（随机取近 8 天），图片下载到系统临时目录，发布后（含失败）立即删除。
4. 文案、延时范围、配图开关、浏览器配置目录都能在界面里改。文案通过 `BUTING_MESSAGE` 传给脚本。
5. 想复用原来已登录的浏览器配置，在设置页「浏览器配置目录」里填入你本机已登录过的 Chromium 用户数据目录（即 Playwright persistent context 的 `userDataDir`）。路径属于本机信息，客户端不会把它写进代码或上传到仓库，只保存在本机 `%APPDATA%\buting-box\settings.json`。首次使用若留空，会用全新配置并需要扫码登录一次。
6. 客户端运行环境需要本机有带 playwright 的 Python；发说说模块会自动探测系统里装了 playwright 的解释器（如 Python312），无需手动配置 `python` 命令。

**当前状态**：系统里原有的 Windows 计划任务 `QQZoneDailyPost`（每天 23:00）仍然启用，客户端的定时任务默认关闭，避免重复发送。以后想让客户端接管，请先停用旧任务：

```powershell
schtasks /Change /TN "QQZoneDailyPost" /DISABLE
```

然后再打开客户端里的「启用定时任务」。

## 发布前必做

把下面几个文件里的 `YOUR_GITHUB_USERNAME` 换成你的 GitHub 用户名：

- `src/main/config.js`（客户端更新检查、下载站地址）
- `site/config.js`（下载站 API 地址）
- `site/index.html` 里的 `#repo-link` 地址

然后：

1. 在 GitHub 上创建仓库 `buting-box`。
2. 仓库 Settings → Pages → Source 选择 `main` 分支的 `/site` 目录，下载站上线。
3. 本地改 `package.json` 的 `version`（如 `0.2.0`），打标签并推送：
   ```bash
   git tag v0.2.0
   git push origin v0.2.0
   ```
4. GitHub Actions 自动构建 `.exe` 并上传到该标签的 Release，下载站和客户端会自动读到最新版本。

> 提醒：自动化操作 QQ 有账号风控风险，建议低频发送、失败只记录。登录凭据只保存在本机，不要放进安装包或仓库。安装包未签名，首次运行 Windows 可能提示“未知发布者”。
