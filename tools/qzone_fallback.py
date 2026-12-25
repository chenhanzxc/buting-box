# -*- coding: utf-8 -*-
"""
Windows 计划任务兜底入口（QQZoneDailyPost）。

每天到点由 Windows 计划任务调用，只在「百宝箱客户端进程未运行」时补发说说，
避免与客户端内置调度器重复发送。判定顺序：
  1. 定时任务已关闭 -> 跳过
  2. 客户端进程正在运行 -> 由客户端调度器负责，跳过
  3. 今日已发送（标记文件存在）-> 跳过
  4. 其余情况：按客户端设置补发一条，成功后写当日标记

设置来源与客户端一致：%APPDATA%\\buting-box\\settings.json
"""

import json
import os
import subprocess
import sys
from datetime import datetime
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
APPDATA = Path(os.environ.get("APPDATA") or (Path.home() / "AppData" / "Roaming"))
USER_DATA = APPDATA / "buting-box"
LOG_DIR = USER_DATA / "logs"
SETTINGS_FILE = USER_DATA / "settings.json"
LOG_FILE = LOG_DIR / "qzone_fallback.log"
APP_EXE = "不停、百宝箱.exe"


def log(msg):
    try:
        LOG_DIR.mkdir(parents=True, exist_ok=True)
        with LOG_FILE.open("a", encoding="utf-8") as f:
            f.write("[%s] %s\n" % (datetime.now().strftime("%Y-%m-%d %H:%M:%S"), msg))
    except Exception:
        pass


def load_settings():
    defaults = {
        "enabled": False,
        "time": "23:00",
        "message": "早睡身体好",
        "randomDelay": True,
        "delayMin": 1,
        "delayMax": 59,
        "withImage": True,
        "profileDir": "",
    }
    try:
        data = json.loads(SETTINGS_FILE.read_text(encoding="utf-8"))
        for key in defaults:
            if key in data:
                defaults[key] = data[key]
    except Exception as exc:
        log("读取设置失败，使用默认值：%s" % exc)
    return defaults


def client_running():
    try:
        r = subprocess.run(
            ["tasklist", "/FI", "IMAGENAME eq %s" % APP_EXE, "/NH"],
            capture_output=True,
            timeout=20,
        )
        # 中文进程名在 GBK 终端里可能乱码，但 .exe 是 ASCII；用字节判断，兼容任意编码
        out = r.stdout or b""
        if isinstance(out, str):
            out = out.encode("utf-8", "ignore")
        return b".exe" in out.lower()
    except Exception as exc:
        log("检测客户端进程失败：%s" % exc)
        return False


def marker_path(day=None):
    # 12-23 修复：归属「任务触发当天」，随机延时+发送跨零点后不占第二天名额
    target_day = day or datetime.now().strftime("%Y-%m-%d")
    return LOG_DIR / ("sent-%s.marker" % target_day)


def browsers_root():
    candidates = [
        os.environ.get("PLAYWRIGHT_BROWSERS_PATH"),
        os.path.join(os.environ.get("LOCALAPPDATA", ""), "ms-playwright"),
    ]
    for c in candidates:
        if c and Path(c).exists():
            return c
    return ""


# 已登录的浏览器配置目录：路径属于用户本机信息，不写死在代码里。
# 优先从环境变量读取（由客户端注册计划任务时注入），否则回退到
# settings.json 的 profileDir；两者都没有时用全新配置（首次需扫码登录一次）。
LEGACY_PROFILES = [
    os.environ.get("BUTING_QZONE_PROFILE", ""),
]


def python_candidates():
    """列出可能带 playwright 的解释器，顺序与客户端 qzone.js 一致。"""
    out = []

    def add(cmd, prefix=()):
        value = [cmd, *prefix]
        if value not in out:
            out.append(value)

    add(sys.executable)
    add("python")
    add("python3")
    add("py", ["-3"])
    local = os.environ.get("LOCALAPPDATA", "")
    if local:
        base = os.path.join(local, "Programs", "Python")
        try:
            for directory in sorted(os.listdir(base), reverse=True):
                exe = os.path.join(base, directory, "python.exe")
                if os.path.isfile(exe):
                    add(exe)
        except Exception:
            pass
        add(os.path.join(local, "Programs", "Python", "Python312", "python.exe"))
    return out


def resolve_python():
    """实测 import playwright，避免使用系统里没装依赖的那个 python。"""
    for cmd in python_candidates():
        try:
            r = subprocess.run(
                [*cmd, "-c", "import playwright"],
                capture_output=True,
                timeout=12,
            )
            if r.returncode == 0:
                return cmd
        except Exception:
            continue
    return [sys.executable]


def resolve_profile(settings):
    configured = str(settings.get("profileDir") or "")
    if configured and Path(configured).exists():
        return configured
    for candidate in LEGACY_PROFILES:
        if Path(candidate).exists():
            return candidate
    return ""


def main():
    log("==== 兜底任务触发 ====")
    target_day = datetime.now().strftime("%Y-%m-%d")
    settings = load_settings()
    if not settings.get("enabled"):
        log("定时发送已关闭，跳过")
        return 0

    if client_running():
        log("客户端正在运行，由客户端调度器负责，跳过")
        return 0

    marker = marker_path(target_day)
    if marker.exists():
        log("今日已发送（%s），跳过" % marker.name)
        return 0

    script = BASE_DIR / "qzone_poster.py"
    python_cmd = resolve_python()
    env = os.environ.copy()
    env["BUTING_MESSAGE"] = str(settings.get("message") or "早睡身体好")
    env["BUTING_QZONE_LOG"] = str(LOG_DIR / "qzone_poster.log")
    env["BUTING_IMAGE_HISTORY"] = str(LOG_DIR / "qzone_image_history.json")
    root = browsers_root()
    if root:
        env["PLAYWRIGHT_BROWSERS_PATH"] = root
    profile = resolve_profile(settings)
    if profile:
        env["BUTING_QZONE_PROFILE"] = profile

    args = [*python_cmd, str(script), "--post"]
    if settings.get("randomDelay"):
        try:
            dmin = max(0, int(settings.get("delayMin", 1)))
            dmax = max(dmin, int(settings.get("delayMax", 59)))
        except Exception:
            dmin, dmax = 1, 59
        args = [
            *python_cmd, str(script), "--post-random-delay",
            "--delay-min", str(dmin), "--delay-max", str(dmax),
        ]
    if not settings.get("withImage", True):
        args.append("--no-image")

    log(
        "客户端未运行，补发中（解释器=%s，配置目录=%s）：%s"
        % (" ".join(python_cmd), profile or "默认", " ".join(args))
    )
    try:
        r = subprocess.run(args, cwd=str(BASE_DIR), env=env)
        code = r.returncode
    except Exception as exc:
        log("启动发送脚本失败：%s" % exc)
        return 1

    if code == 0:
        try:
            LOG_DIR.mkdir(parents=True, exist_ok=True)
            marker.write_text(datetime.now().strftime("%Y-%m-%d %H:%M:%S"), encoding="utf-8")
            log("兜底补发成功（动态已核实），已写当日标记")
        except Exception as exc:
            log("写当日标记失败：%s" % exc)
    elif code == 2:
        # 退出码 2 = 待确认（点了发表但没核实到新说说）：不写 marker、
        # 不重试（避免重复发），留待用户到空间核对。
        log("兜底补发待确认（退出码 2），未写当日标记、不重试，请到 QQ 空间核对")
    else:
        log("兜底补发失败，退出码 %s" % code)
    return code


if __name__ == "__main__":
    raise SystemExit(main())
