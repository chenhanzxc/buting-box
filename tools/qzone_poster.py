# -*- coding: utf-8 -*-
"""
QQ空间每日定时发说说（浏览器自动化方案）

用法:
  python qzone_poster.py --check
      只检测登录态，不发布。用于验证“点击 QQ 客户端头像快捷登录”是否可用。

  python qzone_poster.py --post
      真正执行：检测登录 -> 必要时点头像恢复 -> 填入文案 -> 发表。

  python qzone_poster.py --post-random-delay
      等待 1-59 分钟随机时长后再发布，供 Windows 计划任务每天 23:00 调用。

文案默认: 早睡身体好，可由环境变量 BUTING_MESSAGE 覆盖；
每次发布会配一张必应每日美图，图片从系统临时目录读取，
发布后（含失败）立即删除，不做本地留存。

配图去重: 拉取必应 idx=0 与 idx=8 两页共约 16 张候选，按「跳过最近用过的」
挑选，历史记录图片标识 + 使用日期（兼容旧版纯字符串列表）。候选全部用过时
选「最久没用过」的一张而不是清空历史，避免几天内重复；演练不写历史。

可选环境变量:
  BUTING_MESSAGE        说说文案
  BUTING_QZONE_PROFILE  浏览器配置目录（默认脚本同目录 qzone-bot-profile-g2）
  BUTING_QZONE_LOG      日志文件路径（默认脚本同目录 qzone_poster.log）
  BUTING_IMAGE_HISTORY  配图去重历史文件（默认日志文件同目录 qzone_image_history.json）

稳定性加固（同步自【定时自动发QQ说说方案】12-02 修复）：
  - 配置目录由损坏的 qzone-bot-profile-g 换成 qzone-bot-profile-g2
  - 浏览器启动失败自动重试 3 次，避免偶发崩溃导致整天漏发
  - 浏览器启动异常纳入日志，漏发时能查到原因
"""

import argparse
import functools
import json
import logging
import os
import random
import re
import tempfile
import time
import urllib.request
try:
    import msvcrt  # Windows 文件锁，仅用于单实例互斥
except ImportError:
    msvcrt = None
from datetime import datetime, timedelta
from pathlib import Path

from playwright.sync_api import sync_playwright, TimeoutError as PlaywrightTimeoutError

BASE_DIR = Path(__file__).resolve().parent
PROFILE_DIR = Path(os.environ.get("BUTING_QZONE_PROFILE") or str(BASE_DIR / "qzone-bot-profile-g2"))
LOG_FILE = Path(os.environ.get("BUTING_QZONE_LOG") or str(BASE_DIR / "qzone_poster.log"))
# 失败诊断截图跟日志同目录（客户端运行时由 qzone.js 指到 userData/logs），
# 绝不写回脚本所在的 tools 目录——否则重新打包/提交时会把 QQ 空间个人页截进产物。
SHOT_DIR = LOG_FILE.parent
CONTENT = os.environ.get("BUTING_MESSAGE") or "早睡身体好"
QZONE_URL = "https://qzone.qq.com/"
BING_API = "https://cn.bing.com/HPImageArchive.aspx?format=js&idx={idx}&n=8&mkt=zh-CN"
BING_PAGES = (0, 8)  # 必应接口硬上限：单次 n 恒返回 8 张，idx>8 钳制到最早批次；
# 实测 idx=16/24 返回的仍是 idx=8 那批，加页无效反增两次请求，故固定 (0,8) 约 16 张池子。
# 池子上限 16 张下，近期排除配合 IMAGE_RECENT_DAYS=3 才有真实轮换余量。
BING_BASE = "https://cn.bing.com"
# 12-16 A1：主图源改为 picsum 大池（必应归档只有 15 张死池子，翻页/换市场都无效）。
# picsum 数字 id 稳定唯一，list 接口一页 100 张、总量上千，历史里出现过的 id 永久排除；
# 一页全用过就自动翻下一页「换池子」。必应降级保留，picsum 整体不可达时才用。
PICSUM_API = "https://picsum.photos/v2/list?page={page}&limit=100"
PICSUM_IMAGE = "https://picsum.photos/id/{pid}/1920/1080"
PICSUM_MAX_PAGES = 10  # 最多翻 10 页 = 1000 张候选，历史保留 60 条，够用多年
PICSUM_KEY_PREFIX = "picsum:"
# 最近一次选图结果，供演练（自检）判定配图是否重复与留痕；不落盘，仅进程内。
_LAST_IMAGE_CHOICE = {"key": "", "duplicate": False, "source": ""}
IMAGE_HISTORY_FILE = Path(
    os.environ.get("BUTING_IMAGE_HISTORY") or str(LOG_FILE.parent / "qzone_image_history.json")
)
IMAGE_HISTORY_LIMIT = 60  # 保留最近 60 条用过的图片记录（标识+日期），避免历史无限增长
IMAGE_RECENT_DAYS = 3  # 硬性排除最近 N 天用过的图；必应池子仅 16 张，7 天会导致天天重复形同虚设，降到 3 配 16 张才有余量
POST_VERIFY_SECONDS = 90  # 发表后核验动态的最长等待；超时无新说说判「待确认」，绝不报成功
IMAGE_FETCH_RETRIES = 3  # 必应接口/图片下载偶发 5xx（如 567）时的重试次数，避免轻易降级纯文字
IMAGE_FETCH_RETRY_DELAY = 2  # 重试间隔基数（秒），递增：第2次等2s、第3次等4s
IMAGE_UPLOAD_SELECTOR = "#qz_app_imageReader_1, input[type=file]"
# 12-22 本机实测：QQ 空间新版上传控件异步挂载耗时约 17 秒（不点任何按钮），
# 8000ms 等待会偶发超时→降级纯文字。放宽到 25000ms 留出余量；控件一出现就立即返回，
# 快的场次不会多等。注意：只可放宽，不可缩短（历史多次缩短到 1500/4000ms 均翻车）。
IMAGE_UPLOAD_WAIT_MS = 25000
# 单实例锁文件：与 profile 同侧的日志目录下，防止两个发布进程抢同一浏览器配置目录。
# 用 Windows 文件独占锁，进程退出（含被强杀）时由系统自动释放，不会留陈旧锁。
LOCK_FILE = LOG_FILE.parent / "qzone_poster.lock"
# 12-25：单轮发布的失败分类标志（进程内，不落盘），供 post() 决定是否重开浏览器再试 1 轮。
#   browser_crash = 浏览器/页面/上下文被意外关闭（尚未走到发表，重开可救）
#   login_expired = QQ 空间登录态被服务端判失效，需用户扫码（重开救不了，不重试）
_POST_FLAGS = {"browser_crash": False, "login_expired": False}


def _is_browser_crash(exc) -> bool:
    """判定是否为浏览器进程/页面意外关闭（Playwright TargetClosed 等）。"""
    text = f"{type(exc).__name__}: {exc}".lower()
    return any(k in text for k in (
        "targetclosed", "target closed", "browser has been closed",
        "frame was detached", "connection closed", "page closed",
    ))


# 登录 cookie 快照：与日志同目录（userData/logs，覆盖安装不会清空）。
# QQ 空间的关键 cookie（uin/skey）有时是会话级，Playwright 关闭浏览器时不落盘，
# 导致「登录引导说成功、下次打开又未登录」。这里显式存一份，下次启动注入回去。
COOKIE_SNAPSHOT = LOG_FILE.parent / "qzone_cookies.json"
# 图片上传成功范围的状态文件：与日志同目录（userData/logs，覆盖安装不会清空）。
# 12-15：旧版把成功范围只存在进程内 _UPLOAD_SCOPE，发说说每次都是新 Python 进程，
# 缓存永远从 None 开始，每次都白撞 editor/main 两个错误范围各 8 秒超时才到 old_frame。
# 这里持久化到文件，下次启动读入，直接命中上次成功的范围。
UPLOAD_SCOPE_FILE = LOG_FILE.parent / "qzone_upload_scope.json"
VALID_UPLOAD_SCOPES = ("editor", "main", "mood_frame", "old_frame")


def _acquire_instance_lock():
    """拿到独占锁返回文件句柄，拿不到返回 None。非 Windows 直接放行。"""
    if msvcrt is None:
        return "no-lock-on-this-platform"
    try:
        LOCK_FILE.parent.mkdir(parents=True, exist_ok=True)
        fh = LOCK_FILE.open("a+")
        fh.seek(0)
        msvcrt.locking(fh.fileno(), msvcrt.LK_NBLCK, 1)
        fh.seek(0)
        fh.truncate()
        fh.write(str(os.getpid()))
        fh.flush()
        return fh
    except OSError as exc:
        log.warning("已有发布实例在运行，本次跳过（锁文件 %s）：%s", LOCK_FILE, exc)
        print("已有发说说实例正在运行，本次跳过，避免重复发布")
        return None


def _release_instance_lock(fh):
    if not fh or fh == "no-lock-on-this-platform":
        return
    try:
        fh.seek(0)
        msvcrt.locking(fh.fileno(), msvcrt.LK_UNLCK, 1)
    except Exception:
        pass
    try:
        fh.close()
    except Exception:
        pass


def single_instance(func):
    """包住会启动浏览器的入口；重复实例直接跳过，不写入 marker。"""
    @functools.wraps(func)
    def wrapper(*args, **kwargs):
        fh = _acquire_instance_lock()
        if fh is None:
            return False
        try:
            return func(*args, **kwargs)
        finally:
            _release_instance_lock(fh)
    return wrapper


logging.basicConfig(
    filename=LOG_FILE,
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    encoding="utf-8",
)
log = logging.getLogger("qzone")


def _login_frame(page):
    """获取当前页面的 QQ 登录 iframe。"""
    return page.frame(name="login_frame") or page.frame(url=lambda u: "ptlogin2" in u)


def _has_active_login_frame(page) -> bool:
    """页面主文档或任一 iframe 里是否出现 QQ 登录框（xui.ptlogin2 / ptlogin）。

    这是『服务端不认当前登录态』的铁证：即使 context 里有 cookie，只要被
    重定向到 i.qq.com 中转页并挂出 ptlogin2 登录框，就说明 cookie 是死票。"""
    try:
        url = (page.url or "").lower()
        if "ptlogin" in url or "xui.ptlogin2" in url:
            return True
        for frame in page.frames:
            try:
                fu = (frame.url or "").lower()
                if "ptlogin2" in fu or "ptlogin" in fu:
                    return True
            except Exception:
                continue
    except Exception:
        pass
    return False


def _at_personal_home(page) -> bool:
    """页面是否已稳定停在个人空间主页（user.qzone.qq.com/数字QQ号）且无登录框。"""
    try:
        url = (page.url or "").lower()
        if "user.qzone.qq.com" not in url:
            return False
        if _has_active_login_frame(page):
            return False
        return bool(re.search(r"user\.qzone\.qq\.com/\d{5,}", url))
    except Exception:
        return False


def _cookies_logged_in(cookies) -> bool:
    """从 cookie 列表判断有效登录态：QQ 域下须同时有 uin 与 skey/pskey/superkey。

    12-15 修复：快照注入与登录检测曾各写一套标准——注入处只要任一关键项
    （如长期没过期的 superkey）就跳过注入，登录检测却要 uin+auth 双全，
    导致 profile 只剩 superkey 时误判「已有登录 cookie」、白等 20 秒再走
    快捷登录。统一用本函数判定，杜绝两处标准再次分叉。"""
    uin = ""
    auth = ""
    for c in cookies:
        domain = (c.get("domain") or "").lower()
        if "qq.com" not in domain:
            continue
        name = (c.get("name") or "").lower()
        value = c.get("value") or ""
        if name in ("uin", "p_uin") and value and value not in ("0", "0null", "null"):
            uin = value.lstrip("o")  # 有时形如 o123456
        if name in ("skey", "pskey", "superkey") and value:
            auth = value
    return bool(uin and auth)


def _has_login_cookies(page) -> bool:
    """正向登录证据：QQ 域下同时存在有效 uin 与 skey/pskey（登录后才会下发）。
    未登录时 uin 常为 0/空且没有 skey，不能仅凭 uin 判断。"""
    try:
        cookies = page.context.cookies()
    except Exception:
        return False
    return _cookies_logged_in(cookies)


def _cookie_summary(page) -> str:
    """轻量诊断：记录 qq.com 域下 cookie 数量与关键名，确认登录态是否落盘。"""
    try:
        cookies = page.context.cookies()
        qq = [c for c in cookies if "qq.com" in (c.get("domain") or "")]
        names = sorted({c.get("name") for c in qq if c.get("name")})
        keys = [n for n in names if n.lower() in ("uin", "p_uin", "skey", "pskey", "superkey")]
        return f"{len(qq)} 个 qq.com cookie，关键项={keys or '无'}"
    except Exception as exc:
        return f"读取 cookie 失败: {exc}"


def save_cookie_snapshot(context) -> int:
    """把当前浏览器里所有 QQ 域 cookie 显式存盘，并转成长期 cookie。

    两个关键修复（旧版只存 5 个关键项且保留 expires=-1，导致死票）：
      1) 全量保存：i.qq.com 中转页校验登录态时除了 uin/skey，还会用到若干
         辅助 cookie；只存 5 个关键项会在中转页被判未登录、弹回登录框。
         因此保存所有 qq.com/qzone.qq.com/ptlogin2.qq.com 等 QQ 系域 cookie。
      2) 长期化：会话级 cookie（expires=-1）在浏览器关闭后即失效，注入回去
         也是死票。把 -1/0 统一改成一个远期时间戳，让 persistent context
         真正把登录态落盘、跨会话保持。
    返回保存的条数。"""
    try:
        cookies = context.cookies()
        # 所有 QQ 系域：qq.com / qzone.qq.com / ptlogin2.qq.com / i.qq.com 等
        keep = [
            c for c in cookies
            if "qq.com" in (c.get("domain") or "").lower()
            and (c.get("name") or "") and (c.get("value") or "")
        ]
        if not keep:
            log.warning("cookie 快照：当前没有 QQ 域 cookie，未保存")
            return 0
        # 会话/短期 cookie 统一转成一个远期时间戳（默认 2 年），确保落盘且跨会话有效
        long_expires = int(time.time()) + 2 * 365 * 24 * 3600
        clean = []
        for c in keep:
            expiry = c.get("expires")
            # -1（会话）/0/非数字 都视为需要长期化；已有明确远期时间的保留
            if not isinstance(expiry, (int, float)) or expiry <= 0:
                expiry = long_expires
            item = {
                "name": c.get("name"),
                "value": c.get("value"),
                "domain": c.get("domain"),
                "path": c.get("path") or "/",
                "expires": int(expiry),
            }
            if c.get("httpOnly") is not None:
                item["httpOnly"] = bool(c["httpOnly"])
            if c.get("secure") is not None:
                item["secure"] = bool(c["secure"])
            if c.get("sameSite"):
                item["sameSite"] = c["sameSite"]
            clean.append(item)
        tmp = COOKIE_SNAPSHOT.with_suffix(".tmp")
        tmp.write_text(json.dumps(clean, ensure_ascii=False), encoding="utf-8")
        tmp.replace(COOKIE_SNAPSHOT)
        log.info("cookie 快照已保存 %d 条（含辅助域、会话级已转长期）到 %s", len(clean), COOKIE_SNAPSHOT)
        return len(clean)
    except Exception as exc:
        log.warning("保存 cookie 快照失败: %s", exc)
        return 0


def clear_cookie_snapshot() -> None:
    """登录态被判失效时删除死票快照，避免下次启动又注入过期 cookie 跳过扫码。"""
    try:
        if COOKIE_SNAPSHOT.exists():
            COOKIE_SNAPSHOT.unlink()
            log.info("已清除失效的 cookie 快照: %s", COOKIE_SNAPSHOT)
    except Exception as exc:
        log.warning("清除 cookie 快照失败: %s", exc)


def restore_cookie_snapshot(context) -> int:
    """若当前 profile 缺关键登录 cookie，但存在快照，则注入回去。
    返回注入的条数。仅在没有有效登录 cookie 时才注入，避免用旧 cookie 覆盖新登录态。"""
    if not COOKIE_SNAPSHOT.exists():
        return 0
    try:
        current = context.cookies()
        # 与 _has_login_cookies 共用同一判定：必须 uin+auth 双全才算已登录。
        # 旧版只看「任一关键项」，profile 只剩长期 superkey 时会误判有效、
        # 跳过注入，随后 ensure_login 又判未登录，白等 20 秒走快捷登录。
        if _cookies_logged_in(current):
            log.info("profile 已有有效登录 cookie（uin+auth 齐全），跳过快照注入")
            return 0
        saved = json.loads(COOKIE_SNAPSHOT.read_text(encoding="utf-8"))
        if not isinstance(saved, list) or not saved:
            return 0
        context.add_cookies(saved)
        log.info("已从快照注入 %d 条登录 cookie", len(saved))
        return len(saved)
    except Exception as exc:
        log.warning("注入 cookie 快照失败: %s", exc)
        return 0


def _is_logged_in(page) -> bool:
    """正向判断是否已进入空间主页（而非登录页 / 尚未加载完的中间态）。

    旧逻辑用「没看到 #login_frame 就当已登录」的反向推断：新设备首次打开时
    登录 iframe 是异步注入的，前几秒 count()=0，于是被误判为已登录，
    login_once 立刻打印「登录态已保存」退出，实际 cookie 为空 —— 形成
    「引导假成功 → 发送仍失败」的死循环。现改为必须有正向证据才算登录：
      1) 有效登录 cookie（最可靠）；2) 空间主页特征元素；3) 已登录个人空间 URL。
    页面还在加载、没有任何正向证据时一律返回 False（继续等 / 走登录流程）。

    注意顺序：有效 cookie 必须最先判定。已登录的浏览器打开 qzone.qq.com 时，
    登录 iframe 常异步注入并短暂可见，若先判登录框，会把「已登录却被中间态」
    误判为未登录，进而错误地走快捷登录流程。"""
    try:
        url = (page.url or "").lower()
        # 正向证据 1（最高优先级）：有效登录 cookie。
        # cookie 是持久化的登录凭据，不受页面加载中间态影响。
        if _has_login_cookies(page):
            return True
        # 明确的登录页 URL：ptlogin 或独立的登录地址，直接判未登录
        if "ptlogin" in url or "xui.ptlogin2" in url:
            return False
        # 登录框可见 = 未登录
        try:
            frame_el = page.locator("#login_frame")
            if frame_el.count() > 0 and frame_el.first.is_visible():
                return False
        except Exception:
            pass
        # 正向证据 2：空间主页特征元素（好友动态 / 应用画布 / 个人资料卡）
        for sel in ("#QM_Feeds_Iframe", "#app_canvas_frame", "#QM_Profile_Layout"):
            try:
                if page.locator(sel).count() > 0:
                    return True
            except Exception:
                continue
        # 正向证据 3：已登录的个人空间地址 user.qzone.qq.com/<uin>
        if re.search(r"user\.qzone\.qq\.com/\d{5,}", url):
            return True
    except Exception:
        pass
    return False


def _login_uin(page) -> str:
    """从登录 cookie 里取数字 QQ 号（uin 形如 o123456，去掉开头的 o）。"""
    try:
        for c in page.context.cookies():
            name = (c.get("name") or "").lower()
            domain = c.get("domain") or ""
            if name in ("uin", "p_uin") and "qq.com" in domain:
                v = (c.get("value") or "").strip()
                if v[:1].lower() == "o":
                    v = v[1:]
                if v.isdigit() and len(v) >= 5:
                    return v
    except Exception as exc:
        log.debug("读取 uin 失败: %s", exc)
    return ""


def ensure_home(page) -> bool:
    """已登录后主动进入个人空间主页，并校验服务端是否真的认可登录态。

    『我来说一句』输入框只在个人空间；qzone.qq.com 门户页即使有 cookie 也
    不会自动跳。旧实现只看 URL/元素，且超时后仍 return True，导致死票（服务端
    已失效的会话 cookie）一路骗过判定、最后卡在 i.qq.com 中转页找不到输入框。
    现在：只要出现 ptlogin 登录框或被弹回中转页且迟迟进不去个人空间，就判为
    死票——清除失效快照并返回 False，让上层明确提示重新扫码。"""
    if _at_personal_home(page):
        log.info("已在个人空间: %s", page.url)
        return True
    uin = _login_uin(page)
    target = f"https://user.qzone.qq.com/{uin}" if uin else "https://user.qzone.qq.com/"
    log.info("已登录，主动进入个人空间: %s", target)
    try:
        page.goto(target, wait_until="domcontentloaded", timeout=60000)
    except Exception as exc:
        log.warning("进入个人空间失败: %s", exc)
        return False
    home_selectors = (
        'textarea[placeholder*="我来说一句"]',
        '[contenteditable="true"]',
        '#QM_Feeds_Iframe',
        '#QM_Profile_Layout',
    )
    deadline = time.time() + 30
    bounced_hits = 0
    while time.time() < deadline:
        cur = (page.url or "").lower()
        # 服务端认可：稳定停在个人空间主页（带 QQ 号），且无登录框
        if _at_personal_home(page):
            log.info("个人空间已加载（服务端认可登录态）: %s", page.url)
            return True
        # 明确死票：出现登录框，或被重定向到 i.qq.com 中转页
        if _has_active_login_frame(page) or "i.qq.com" in cur:
            bounced_hits += 1
            if bounced_hits >= 3:  # 连续 3 次，排除跳转瞬间中间态
                log.warning("登录态被服务端判失效：弹回中转页/登录框（url=%s），清除死票快照", page.url)
                clear_cookie_snapshot()
                return False
        else:
            bounced_hits = 0
        # 主页特征命中也算成功（有些版本 URL 带参数，_at_personal_home 可能不匹配）
        for sel in home_selectors:
            try:
                if page.locator(sel).count() > 0 and not _has_active_login_frame(page):
                    log.info("个人空间已加载（命中 %s）", sel)
                    return True
            except Exception:
                pass
        page.wait_for_timeout(1000)
    # 超时仍未进入个人空间 = 登录态未被认可，按死票处理
    log.warning("个人空间加载超时，未能进入主页（url=%s），判定登录态失效、清除死票快照", page.url)
    clear_cookie_snapshot()
    return False


def ensure_login(page) -> bool:
    """打开空间；若未登录则点击 PC 客户端头像快捷登录。"""
    page.goto(QZONE_URL, wait_until="domcontentloaded", timeout=60000)
    log.info("打开空间后登录态诊断: %s", _cookie_summary(page))

    # 已登录用户打开空间时，页面可能先闪现登录框再异步跳转，或 cookie 需片刻生效。
    # 轮询等待最多 20 秒，避免固定等 3 秒就误判未登录、错误地走快捷登录流程。
    deadline = time.time() + 20
    stable_hits = 0
    while time.time() < deadline:
        page.wait_for_timeout(1000)
        if _is_logged_in(page):
            stable_hits += 1
            if stable_hits >= 2:  # 连续两次命中，确认不是中间态
                log.info("已处于登录态（cookie=%s）", _cookie_summary(page))
                # 有 cookie ≠ 已在个人空间主页。qzone.qq.com 门户页不会自动跳转，
                # 必须主动进 user.qzone.qq.com/<uin> 才能找到发说说输入框。
                ok = ensure_home(page)
                if ok:
                    # 每次确认登录有效都刷新快照：会话级 cookie 浏览器一关就丢，
                    # 没快照兜底的话下次发说说又要重新登录（QQ 授权过期后会退化成手机确认）。
                    saved = save_cookie_snapshot(page.context)
                    log.info("已登录态刷新 cookie 快照 %d 条", saved)
                return ok
        else:
            stable_hits = 0

    log.info("未登录，尝试点击 QQ 客户端头像快捷登录")
    frame = _login_frame(page)
    if frame is None:
        _POST_FLAGS["login_expired"] = True
        log.warning("未找到登录 iframe")
        return False
    try:
        avatars = frame.locator(".qlogin_list a.face, .qlogin_list a")
        count = avatars.count()
        if count == 0:
            deadline = time.time() + 20
            while time.time() < deadline and count == 0:
                page.wait_for_timeout(1000)
                count = avatars.count()
        if count == 0:
            _POST_FLAGS["login_expired"] = True
            log.warning("登录页只提供扫码登录，没有可点击的客户端头像；请在百宝箱点『登录一次』用手机 QQ 扫码授权")
            return False
        avatars.first.click(timeout=10000)
        log.info("已点击快捷登录头像（共发现 %d 个候选）", count)
    except Exception as exc:
        log.error("快捷登录点击失败: %s", exc)
        return False

    try:
        page.wait_for_selector("#login_frame", state="detached", timeout=60000)
    except PlaywrightTimeoutError:
        page.wait_for_timeout(5000)

    if not _is_logged_in(page):
        log.error("快捷登录后仍未进入空间，可能需要手机 QQ 确认")
        return False
    log.info("快捷登录成功")
    ok = ensure_home(page)
    if ok:
        # 关键修复：快捷登录成功也要显式存快照。以前只有「登录一次」扫码才存，
        # 靠快捷登录发的机器永远没快照，QQ 授权一过期就退化成每次手机确认。
        saved = save_cookie_snapshot(page.context)
        log.info("快捷登录成功后已保存 cookie 快照 %d 条", saved)
    return ok


_EDITOR_SCOPE = {"mode": "main", "frame": None}
# 12-15：记住图片上传实际成功的范围（main/frame/old），下次优先试它。
# 旧版固定按 [编辑器scope, page, app_canvas] 顺序，前两个常各超时 8 秒才到第三个。
_UPLOAD_SCOPE = {"key": None}


def load_upload_scope() -> None:
    """从状态文件读入上次成功的上传范围；坏文件/非法值一律忽略，不影响发布。"""
    try:
        if not UPLOAD_SCOPE_FILE.exists():
            return
        data = json.loads(UPLOAD_SCOPE_FILE.read_text(encoding="utf-8"))
        key = data.get("key") if isinstance(data, dict) else None
        if key in VALID_UPLOAD_SCOPES:
            _UPLOAD_SCOPE["key"] = key
            log.info("已读入上传范围缓存: %s（跳过错误范围试探）", key)
        else:
            log.info("上传范围缓存值无效(%r)，本次重新探测", key)
    except Exception as exc:
        log.warning("读入上传范围缓存失败（本次重新探测）: %s", exc)


def save_upload_scope(key: str) -> None:
    """记住成功的上传范围，原子写避免半截文件；失败不影响发布。"""
    if key not in VALID_UPLOAD_SCOPES:
        return
    _UPLOAD_SCOPE["key"] = key
    try:
        UPLOAD_SCOPE_FILE.parent.mkdir(parents=True, exist_ok=True)
        tmp = UPLOAD_SCOPE_FILE.with_suffix(".tmp")
        tmp.write_text(json.dumps({"key": key}, ensure_ascii=False), encoding="utf-8")
        tmp.replace(UPLOAD_SCOPE_FILE)
    except Exception as exc:
        log.warning("保存上传范围缓存失败: %s", exc)


def dump_page_diagnostics(page, tag):
    """把失败现场的可编辑元素/按钮/frame 结构写进日志。

    排查包一定会带 logs/qzone_poster.log，但不一定带失败截图，
    所以诊断信息必须进日志：即使本次选择器没写对，下一轮也能据此一次写死。"""
    log.info("[诊断:%s] url=%s", tag, page.url)
    try:
        log.info("[诊断:%s] title=%s", tag, page.title())
    except Exception:
        pass
    probes = [
        "textarea", '[contenteditable="true"]', "input[type=file]",
        "button", "a.btn-post", '[class*="publish"]', '[class*="post"]',
    ]
    for sel in probes:
        try:
            loc = page.locator(sel)
            total = loc.count()
        except Exception:
            continue
        shown = 0
        for i in range(total):
            try:
                el = loc.nth(i)
                if not el.is_visible():
                    continue
                info = el.evaluate(
                    "e => ({tag:e.tagName,id:e.id,"
                    "cls:String(e.className||'').slice(0,100),"
                    "ph:e.getAttribute('placeholder')||'',"
                    "txt:(e.textContent||'').trim().slice(0,40)})"
                )
                log.info("[诊断:%s] %s[%d/%d] %s", tag, sel, i, total, info)
                shown += 1
                if shown >= 8:
                    break
            except Exception:
                continue
    try:
        for f in page.frames:
            furl = (f.url or "")
            log.info("[诊断:%s] frame name=%s url=%s", tag, f.name, furl[:180])
            if "mood" not in furl and "qzone" not in furl:
                continue
            # 对承载说说应用的 frame，额外 dump 内部可编辑元素/按钮，
            # 便于下一轮把选择器一次写死（这次日志只 dump 了主文档）。
            for sel in ["textarea", '[contenteditable="true"]',
                        '[id*="substitutor"]', "a.btn-post",
                        "button", '[class*="publish"]', '[class*="post"]']:
                try:
                    loc = f.locator(sel)
                    total = loc.count()
                except Exception:
                    continue
                shown = 0
                for i in range(total):
                    try:
                        el = loc.nth(i)
                        if not el.is_visible():
                            continue
                        info = el.evaluate(
                            "e => ({tag:e.tagName,id:e.id,"
                            "cls:String(e.className||'').slice(0,100),"
                            "ph:e.getAttribute('placeholder')||'',"
                            "txt:(e.textContent||'').trim().slice(0,40)})"
                        )
                        log.info("[诊断:%s]   frame[%s] %s[%d/%d] %s",
                                 tag, furl[:60], sel, i, total, info)
                        shown += 1
                        if shown >= 8:
                            break
                    except Exception:
                        continue
    except Exception:
        pass


def _find_mood_frame(page):
    """找出 mood_v6 说说应用 iframe（可能尚未挂载，返回 None）。"""
    for fr in page.frames:
        furl = fr.url or ""
        if fr.name == "app_canvas_frame" or "mood_v6" in furl or "/mood/" in furl or "app=mood" in furl:
            return fr
    return None


def _ensure_mood_frame(page, wait_seconds=8):
    """上传控件在主文档找不到时，点「说说」入口触发 mood_v6 iframe 挂载并等待返回。"""
    fr = _find_mood_frame(page)
    if fr is not None:
        return fr
    try:
        entries = page.get_by_text("说说", exact=True)
        for i in range(min(entries.count(), 8)):
            el = entries.nth(i)
            if el.is_visible():
                el.click(timeout=4000)
                log.info("上传控件缺失，点击「说说」入口触发 mood 应用加载")
                break
    except Exception as exc:
        log.warning("点击「说说」入口触发上传控件未成功: %s", exc)
    deadline = time.time() + wait_seconds
    while time.time() < deadline:
        page.wait_for_timeout(400)
        fr = _find_mood_frame(page)
        if fr is not None:
            return fr
    return None


def _editor_scope(page):
    """返回编辑器所在的查找范围：主页 / mood_v6 iframe / 老版 app_canvas_frame。

    mood_v6 的 iframe 没有稳定 name/id（只有 url），不能在 CSS 选择器里选中，
    所以找到后直接保存 Frame 对象本身；Frame 与 FrameLocator 一样支持
    .locator()/.get_by_role()，调用方无需区分。"""
    saved = _EDITOR_SCOPE.get("frame")
    if saved is not None:
        try:
            if not saved.is_detached():
                return saved
        except Exception:
            pass
    if _EDITOR_SCOPE.get("mode") == "frame":
        if page.locator("#app_canvas_frame").count() > 0:
            return page.frame_locator("#app_canvas_frame")
        _EDITOR_SCOPE["mode"] = "main"
    return page


def _visible_first(scope, selectors):
    """按候选顺序找第一个可见元素，返回 (locator, selector)；找不到返回 (None, None)。"""
    for sel in selectors:
        try:
            loc = scope.locator(sel)
            count = loc.count()
            for i in range(count):
                if loc.nth(i).is_visible():
                    return loc.nth(i), sel
        except Exception:
            continue
    return None, None


def find_editor(page):
    """定位说说输入框：优先新版个人主页的内联编辑器，回退老版 mood iframe。

    新版 QQ 空间把发说说的『我来说一句』直接放在个人主页主文档里，
    不再使用 #app_canvas_frame 弹窗；旧逻辑死等该 iframe 30 秒必然超时。"""
    main_selectors = [
        'textarea[placeholder*="我来说一句"]',
        'div[contenteditable="true"]:has-text("我来说一句")',
        '[contenteditable="true"][data-placeholder]',
        '[contenteditable="true"]',
        'textarea[placeholder*="说"]',
    ]
    loc, sel = _visible_first(page, main_selectors)
    if loc is not None:
        _EDITOR_SCOPE["mode"] = "main"
        _EDITOR_SCOPE["frame"] = None
        log.info("找到主页内联说说输入框: %s", sel)
        return loc

    # 新版空间：说说编辑器在 mood_v6 iframe 里（name=app_canvas_frame，
    # 内部输入框 id 形如 $1_substitutor_content）。关键时序：刚进个人空间时
    # 这个 iframe 根本没挂载，必须先点「说说」入口它才会创建，然后内部
    # 异步渲染（先「正在加载中...」再出输入框）。诊断 dump 之所以能看到
    # iframe，正是因为它在失败后才跑、那时「点说说」已触发挂载。
    # 第一步：点「说说」入口，触发 mood iframe 挂载（若尚未挂载）。
    if _find_mood_frame(page) is None:
        entries = page.get_by_text("说说", exact=True)
        clicked = False
        click_deadline = time.time() + 12
        while time.time() < click_deadline and not clicked:
            for i in range(entries.count()):
                try:
                    el = entries.nth(i)
                    if el.is_visible():
                        el.click(timeout=6000)
                        clicked = True
                        log.info("已点击「说说」入口触发编辑器加载")
                        break
                except Exception:
                    continue
            if not clicked:
                page.wait_for_timeout(1000)

    # 第二步：轮询等待 iframe 挂载 + 内部输入框渲染完成。
    mood_frame = _find_mood_frame(page)
    deadline = time.time() + 18
    while time.time() < deadline:
        if mood_frame is None:
            page.wait_for_timeout(500)
            mood_frame = _find_mood_frame(page)
            continue
        try:
            if mood_frame.locator('#qz_poster_editor_v4_container, div.textarea.c_tx3[contenteditable="true"]').count() > 0:
                break
        except Exception:
            pass
        page.wait_for_timeout(500)

    if mood_frame is not None:
        furl = mood_frame.url or ""
        log.info("检查 mood 应用 frame: %s", furl[:160])
        # 真正的可见输入框是 #qz_poster_editor_v4_container（class="textarea c_tx3"），
        # 而 $1_substitutor_content 只是隐藏模板（x:idprefix 机制，永不显示）。
        # 候选按稳定 id > class 顺序，全程要可见。
        loc, sel = _visible_first(mood_frame, [
            '#qz_poster_editor_v4_container',
            'div.textarea.c_tx3[contenteditable="true"]',
            '[id*="qz_poster_editor"][contenteditable="true"]',
            '[contenteditable="true"]:visible',
        ])
        if loc is not None:
            _EDITOR_SCOPE["mode"] = "mood_frame"
            _EDITOR_SCOPE["frame"] = mood_frame
            log.info("找到 mood_v6 iframe 内说说输入框: %s（frame=%s）", sel, furl[:120])
            return loc
        else:
            log.warning("mood_v6 iframe 等待后仍无输入框，继续尝试其它方式")

    # 兜底：老版 iframe locator 方式
    try:
        page.wait_for_selector("#app_canvas_frame", timeout=5000)
        frame = page.frame_locator("#app_canvas_frame")
        loc, sel = _visible_first(frame, [
            '[id*="substitutor_content"]:visible',
            'div.textinput.textarea[contenteditable="true"]',
            '[id*="substitutor_content"]',
        ])
        if loc is not None:
            _EDITOR_SCOPE["mode"] = "frame"
            log.info("找到 iframe 内说说输入框: %s", sel)
            return loc
    except Exception:
        pass

    dump_page_diagnostics(page, "find_editor")
    log.warning("未找到可见的说说输入框（主页与 iframe 均已尝试）")
    return None


def _save_post_shot(page, tag):
    """发表后留一张截图便于追溯。文件名固定（qzone_after_post_*.png）覆盖旧图，
    只写 SHOT_DIR（userData/logs），不进 tools 产物，也进不了排查包（只收 .log/.json）。"""
    try:
        # 固定文件名覆盖旧图，避免每天留一张长期堆积；只留最近一次发表后的现场。
        page.screenshot(path=str(SHOT_DIR / f"qzone_after_post_{tag}.png"))
        log.info("已保存发表后截图: qzone_after_post_%s.png", tag)
    except Exception as exc:
        log.warning("保存发表后截图失败（不影响发布）: %s", exc)


def _feed_count(page, text):
    """统计动态列表里含文案的说说条数。

    12-15 修复：旧版 get_by_text(text, exact=True) 精确匹配，说说文案在页面里
    常带前后空白/嵌套节点，exact 命中 0 → 真成功被误判待确认。改为子串匹配，
    但必须排除编辑器草稿区（contenteditable 内的文案是待发表的，不算已发布动态），
    否则发表失败时编辑器残留文案会被误计成成功。
    """
    scopes = []
    try:
        if page.locator("#QM_Feeds_Iframe").count() > 0:
            scopes.append(page.frame_locator("#QM_Feeds_Iframe"))
    except Exception:
        pass
    scopes.append(page)
    for scope in scopes:
        try:
            loc = scope.locator(f"text={text}")  # 子串匹配（带引号才是 exact）
            total = min(loc.count(), 60)
            hits = 0
            for i in range(total):
                el = loc.nth(i)
                try:
                    # 跳过编辑器草稿：contenteditable 元素及其祖先里的文案不算动态。
                    if el.locator('xpath=ancestor-or-self::*[@contenteditable="true"]').count() > 0:
                        continue
                    if el.is_visible():
                        hits += 1
                except Exception:
                    continue
            if hits > 0:
                return hits
        except Exception:
            continue
    return 0


def click_publish(page) -> bool:
    """点击发表按钮：兼容新版主页内联编辑器与老版 mood 应用。"""
    scope = _editor_scope(page)
    candidates = [
        scope.locator("a.btn-post, button.btn-post"),
        scope.locator('a:has-text("发表"), button:has-text("发表"), div:has-text("发表")'),
        scope.get_by_role("button", name="发表"),
        page.locator('a.btn-post, button:has-text("发表")'),
    ]
    for btn in candidates:
        try:
            if btn.count() > 0 and btn.first.is_visible():
                btn.first.click(timeout=10000)
                log.info("已点击发表按钮")
                return True
        except Exception:
            continue
    try:
        page.keyboard.press("Control+Enter")
        log.info("未找到可见发表按钮，改用 Ctrl+Enter 提交")
        return True
    except Exception:
        return False


def _open_context(playwright):
    """启动浏览器；偶发启动失败时自动重试，避免每天都漏发。"""
    last_exc = None
    for attempt in range(1, 4):
        try:
            context = playwright.chromium.launch_persistent_context(
                user_data_dir=str(PROFILE_DIR),
                headless=False,
                args=[
                    "--disable-blink-features=AutomationControlled",
                    "--start-maximized",
                ],
            )
            # profile 里的会话级 cookie 可能没落盘，用显式快照补回来，
            # 避免「登录引导成功、下次发说说又判未登录」。
            restore_cookie_snapshot(context)
            return context
        except Exception as exc:
            last_exc = exc
            log.warning("浏览器启动失败（第 %d/3 次）: %s", attempt, exc)
            if attempt < 3:
                time.sleep(3)
    raise last_exc


def _image_key(img: dict) -> str:
    """提取图片唯一标识（必应 OHR 编号）用于去重。"""
    url = img.get("url", "")
    m = re.search(r"OHR\.[A-Za-z0-9_-]+", url)
    if m:
        return m.group(0)
    return url or str(img.get("startdate", ""))


def load_image_history() -> list:
    """读取配图历史。新格式为 [{"key":标识, "date":"YYYY-MM-DD"}]，
    兼容旧版纯字符串列表（无日期，视为很久以前用过，不参与近 N 天判断）。
    文件损坏返回空列表，不影响发布。
    """
    try:
        if IMAGE_HISTORY_FILE.exists():
            data = json.loads(IMAGE_HISTORY_FILE.read_text(encoding="utf-8"))
            if not isinstance(data, list):
                return []
            records = []
            for item in data:
                if isinstance(item, dict) and item.get("key"):
                    records.append({"key": str(item["key"]), "date": str(item.get("date") or "")})
                elif isinstance(item, str) and item:
                    records.append({"key": item, "date": ""})
            return records
    except Exception as exc:
        log.warning("读取配图历史失败（忽略）: %s", exc)
    return []


def save_image_history(history: list) -> None:
    """保存配图历史，只保留最近 IMAGE_HISTORY_LIMIT 条。"""
    try:
        IMAGE_HISTORY_FILE.parent.mkdir(parents=True, exist_ok=True)
        IMAGE_HISTORY_FILE.write_text(
            json.dumps(history[-IMAGE_HISTORY_LIMIT:], ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
    except Exception as exc:
        log.warning("保存配图历史失败（不影响发布）: %s", exc)


def _date_of(records: list, key: str) -> str:
    """取某标识最近一次的使用日期；同一 key 多条时取最大的日期。"""
    dates = [r.get("date", "") for r in records if r.get("key") == key and r.get("date")]
    return max(dates) if dates else ""


def _within_recent_days(date_str: str, today: datetime) -> bool:
    """判断日期是否在最近 IMAGE_RECENT_DAYS 天内（含今天）；无日期视为不是近期。"""
    if not date_str:
        return False
    try:
        used = datetime.strptime(date_str[:10], "%Y-%m-%d")
        return 0 <= (today - used).days < IMAGE_RECENT_DAYS
    except Exception:
        return False


def fetch_bing_image(record_history: bool = True) -> Path | None:
    """降级图源：从必应两页约 16 张候选里挑一张未近期用过的下载；失败返回 None。

    仅当 picsum 主图源整体不可达时调用。必应是 15 张死池子，会重复，
    但作为「总比纯文字强」的最后兜底保留。
    record_history=False 供演练使用：演练没真发，不写历史、不消耗候选标识。
    """
    headers = {"User-Agent": "Mozilla/5.0"}
    history = load_image_history()
    today = datetime.now()
    try:
        # 必应接口偶发 HTTP 567/5xx（12-14 23:07 就撞上一次，直接降级纯文字，
        # 而纯文字路径编辑器定位不稳导致说说没发出去）。这里对整批拉取做重试，
        # 尽量在配图流程内自愈，不走纯文字降级分支。
        images, seen = [], set()
        last_api_exc = None
        for attempt in range(1, IMAGE_FETCH_RETRIES + 1):
            images, seen = [], set()
            try:
                for page in BING_PAGES:
                    req = urllib.request.Request(BING_API.format(idx=page), headers=headers)
                    with urllib.request.urlopen(req, timeout=20) as resp:
                        payload = json.loads(resp.read().decode("utf-8"))
                    for im in (payload.get("images") or []):
                        key = _image_key(im)
                        if im.get("url") and key not in seen:
                            seen.add(key)
                            images.append(im)
                if not images:
                    raise RuntimeError("接口未返回图片")
                last_api_exc = None
                break
            except Exception as exc:
                last_api_exc = exc
                log.warning("必应候选池拉取失败（第 %d/%d 次）: %s", attempt, IMAGE_FETCH_RETRIES, exc)
                if attempt < IMAGE_FETCH_RETRIES:
                    time.sleep(IMAGE_FETCH_RETRY_DELAY * attempt)
        if last_api_exc is not None:
            raise last_api_exc
        if not images:
            raise RuntimeError("接口未返回图片")
        log.info("必应候选池：%d 张（%d 页）", len(images), len(BING_PAGES))

        # 硬性排除最近 N 天用过的；其余候选里优先挑从没用过的，
        # 全用过则挑「最久没用过」的一张（按历史日期升序），绝不清空历史。
        recent = {r["key"] for r in history if _within_recent_days(r.get("date", ""), today)}
        fresh = [im for im in images if _image_key(im) not in {r["key"] for r in history}]
        usable = [im for im in images if _image_key(im) not in recent]
        if usable:
            candidates = [im for im in usable if im in fresh] or usable
            if any(im in fresh for im in usable):
                log.info("挑选中：优先从没用过的图（%d 张）", len(fresh))
            else:
                candidates.sort(key=lambda im: _date_of(history, _image_key(im)) or "0000-00-00")
                log.info("近 %d 天内可用的图都已用过，改挑最久没用的一张", IMAGE_RECENT_DAYS)
        else:
            # 极端情况：候选池全部在近 N 天用过，放宽到池内最久没用的一张
            candidates = list(images)
            candidates.sort(key=lambda im: _date_of(history, _image_key(im)) or "0000-00-00")
            log.warning("候选池全部在最近 %d 天用过，放宽限制取最久没用的一张", IMAGE_RECENT_DAYS)

        last_exc = None
        for im in candidates:
            key = _image_key(im)
            image_url = BING_BASE + im["url"]
            try:
                blob = b""
                # 单张图片下载也做重试：偶发 5xx/连接中断不该轻易放弃这张图。
                for dl_attempt in range(1, IMAGE_FETCH_RETRIES + 1):
                    try:
                        with urllib.request.urlopen(
                            urllib.request.Request(image_url, headers=headers), timeout=30
                        ) as resp:
                            blob = resp.read()
                        if len(blob) >= 10000:
                            break
                        raise RuntimeError(f"图片过小: {len(blob)} bytes")
                    except Exception as dl_exc:
                        last_exc = dl_exc
                        log.warning("下载图片失败（第 %d/%d 次）: %s", dl_attempt, IMAGE_FETCH_RETRIES, dl_exc)
                        if dl_attempt < IMAGE_FETCH_RETRIES:
                            time.sleep(IMAGE_FETCH_RETRY_DELAY * dl_attempt)
                if len(blob) < 10000:
                    raise last_exc or RuntimeError("图片下载后仍过小")
                tmp = tempfile.NamedTemporaryFile(
                    prefix="qzone_daily_", suffix=".jpg", delete=False
                )
                tmp.write(blob)
                tmp.close()
                path = Path(tmp.name)

                # 12-16 自检：必应池子小会复用旧图，用历史比对判 duplicate，供 22:30 自检抓重复。
                # 必须在 append 之前判定，否则会把刚写入的自己算成重复。
                _LAST_IMAGE_CHOICE.update({
                    "key": key, "duplicate": key in {r["key"] for r in history}, "source": "bing"
                })
                if record_history:
                    history.append({"key": key, "date": today.strftime("%Y-%m-%d")})
                    save_image_history(history)
                log.info(
                    "已下载每日图片: %s (%d bytes)，标题: %s，标识: %s%s（历史 %d 条）",
                    path, len(blob), im.get("title", ""), key,
                    "" if record_history else "（演练未记历史）", len(history),
                )
                return path
            except Exception as exc:
                last_exc = exc
                log.warning("下载图片失败，尝试下一张: %s", exc)
        raise last_exc or RuntimeError("所有候选图片下载失败")
    except Exception as exc:
        log.warning("获取每日图片失败，本次改为纯文字发布: %s", exc)
        return None


def fetch_picsum_image(record_history: bool = True) -> Path | None:
    """A1 主图源：picsum 大池按数字 id 永久去重，一页全用过自动翻下一页换池。

    - 历史里出现过的 id（picsum:<id>）永久排除，不再复用（根治必应 15 张死池重复）。
    - 每页 100 张随机洗牌后挑一张没用过的；整页都用过才翻下一页，最多 PICSUM_MAX_PAGES 页。
    - 旧的必应 OHR key 与 picsum 前缀天然隔离，不会误判重复。
    - 下载失败重试，单张失败换下一张；全部翻完仍失败返回 None 交给必应降级。
    - record_history=False（演练）不写历史、不消耗候选。
    """
    headers = {"User-Agent": "Mozilla/5.0"}
    history = load_image_history()
    used_keys = {r["key"] for r in history}
    today = datetime.now()
    last_exc = None
    seen_pages = 0
    try:
        for page in range(1, PICSUM_MAX_PAGES + 1):
            last_api_exc = None
            items = []
            for attempt in range(1, IMAGE_FETCH_RETRIES + 1):
                try:
                    req = urllib.request.Request(PICSUM_API.format(page=page), headers=headers)
                    with urllib.request.urlopen(req, timeout=20) as resp:
                        items = json.loads(resp.read().decode("utf-8"))
                    if not isinstance(items, list) or not items:
                        raise RuntimeError(f"第 {page} 页返回空列表")
                    last_api_exc = None
                    break
                except Exception as exc:
                    last_api_exc = exc
                    log.warning("picsum 列表拉取失败（页 %d，第 %d/%d 次）: %s", page, attempt, IMAGE_FETCH_RETRIES, exc)
                    if attempt < IMAGE_FETCH_RETRIES:
                        time.sleep(IMAGE_FETCH_RETRY_DELAY * attempt)
            if last_api_exc is not None or not items:
                last_exc = last_api_exc or RuntimeError("picsum 列表为空")
                continue
            seen_pages += 1
            # 只保留没用过的 id；按 id 生成稳定 key，和旧的必应 key 隔离
            fresh = []
            for im in items:
                pid = str(im.get("id", ""))
                if not pid:
                    continue
                key = f"{PICSUM_KEY_PREFIX}{pid}"
                if key not in used_keys:
                    fresh.append((key, im))
            log.info("picsum 第 %d 页：候选 %d 张，未用过 %d 张", page, len(items), len(fresh))
            if not fresh:
                log.info("picsum 第 %d 页全部用过，自动翻下一页换池", page)
                continue
            random.shuffle(fresh)
            for key, im in fresh:
                url = PICSUM_IMAGE.format(pid=im["id"])
                try:
                    blob = b""
                    for dl_attempt in range(1, IMAGE_FETCH_RETRIES + 1):
                        try:
                            with urllib.request.urlopen(
                                urllib.request.Request(url, headers=headers), timeout=30
                            ) as resp:
                                blob = resp.read()
                            if len(blob) >= 10000:
                                break
                            raise RuntimeError(f"图片过小: {len(blob)} bytes")
                        except Exception as dl_exc:
                            last_exc = dl_exc
                            log.warning("picsum 下载失败（第 %d/%d 次）: %s", dl_attempt, IMAGE_FETCH_RETRIES, dl_exc)
                            if dl_attempt < IMAGE_FETCH_RETRIES:
                                time.sleep(IMAGE_FETCH_RETRY_DELAY * dl_attempt)
                    if len(blob) < 10000:
                        raise last_exc or RuntimeError("图片下载后仍过小")
                    tmp = tempfile.NamedTemporaryFile(prefix="qzone_daily_", suffix=".jpg", delete=False)
                    tmp.write(blob)
                    tmp.close()
                    path = Path(tmp.name)
                    if record_history:
                        history.append({"key": key, "date": today.strftime("%Y-%m-%d")})
                        save_image_history(history)
                    _LAST_IMAGE_CHOICE.update({
                        "key": key, "duplicate": key in used_keys, "source": "picsum"
                    })
                    log.info(
                        "已下载每日图片: %s (%d bytes)，来源 picsum id=%s，标识: %s%s（历史 %d 条）",
                        path, len(blob), im.get("id"), key,
                        "" if record_history else "（演练未记历史）", len(history),
                    )
                    return path
                except Exception as exc:
                    last_exc = exc
                    log.warning("picsum 该图下载失败，换下一张: %s", exc)
        raise last_exc or RuntimeError(f"picsum 翻了 {seen_pages} 页仍无可用图")
    except Exception as exc:
        log.warning("picsum 图源失败: %s", exc)
        return None


def fetch_daily_image(record_history: bool = True) -> Path | None:
    """统一取图入口：picsum 大池优先，整体失败才降级必应；都失败返回 None 走纯文字。"""
    path = fetch_picsum_image(record_history)
    if path is not None:
        return path
    log.warning("picsum 未取到图，降级必应归档")
    path = fetch_bing_image(record_history)
    if path is not None:
        # 降级到必应时补记来源，供自检识别（必应池子小，duplicate 由历史比对）
        _LAST_IMAGE_CHOICE.update({"source": "bing"})
    return path


def fill_editor(page, editor, content: str = CONTENT) -> None:
    """先清空残留草稿，再输入文案，避免多次运行累积重复文字。"""
    editor.click()
    page.keyboard.press("Control+A")
    page.keyboard.press("Backspace")
    page.keyboard.insert_text(content)


def attach_image(page, image_path: Path) -> bool:
    """把临时图片上传到说说编辑框；主页/iframe 两种模式都尝试。

    等待至少 25000ms（12-22 放宽）：QQ 空间上传控件是异步加载的，实测慢时约 17 秒
    才挂载；历史上短等待（1500/4000/8000）都曾超时→降级纯文字（09:07、12-15 10:08、
    12-19、12-21、12-22 本机演练）。成功范围会在 editor/old_frame 之间摇摆，
    "记住上次范围"只用来排序优先试探，绝不缩短等待。

    12-22 修复偶发只发文字：find_editor 命中「主页内联输入框」时 _editor_scope
    返回的就是 page 本身，旧代码 [("editor", page), ("main", page)] 实际是同一个
    范围重试两遍，控件若不在主文档就必然双超时降级。现在候选按对象身份去重，
    且第一轮失败后主动点「说说」触发 mood_v6 iframe 挂载，补一个真正不同的范围。
    """
    scope = _editor_scope(page)
    candidates = []
    seen = set()

    def add_candidate(key, current, ident=None):
        if current is None:
            return
        marker = ident if ident is not None else id(current)
        if marker in seen:
            return
        seen.add(marker)
        candidates.append((key, current))

    add_candidate("editor", scope)
    add_candidate("main", page)
    preferred = _UPLOAD_SCOPE.get("key")
    if preferred:
        candidates.sort(key=lambda x: x[0] != preferred)  # 上次成功的排最前（等待不缩短）

    def try_upload(key, current):
        try:
            uploader = current.locator(IMAGE_UPLOAD_SELECTOR).first
            uploader.wait_for(state="attached", timeout=IMAGE_UPLOAD_WAIT_MS)
            uploader.set_input_files(str(image_path), timeout=20000)
            log.info("图片已提交上传（范围=%s），等待 QQ 服务器返回", key)
            page.wait_for_timeout(1500)
            preview = current.locator(".img-item, .img-item-box, [class*='img-item']")
            try:
                preview.first.wait_for(state="attached", timeout=15000)
            except Exception:
                pass
            count = preview.count()
            save_upload_scope(key)
            if count > 0:
                log.info("图片上传成功，编辑器中已有 %d 张图", count)
                return True
            log.warning("图片已提交但未发现预览项，按上传成功处理")
            return True
        except Exception as exc:
            log.warning("图片上传尝试失败（范围=%s，换下一个）: %s", key, exc)
            return False

    tried_mood = False
    i = 0
    while i < len(candidates):
        key, current = candidates[i]
        i += 1
        if try_upload(key, current):
            return True
        # 去重后的真实范围全部失败：主动触发 mood_v6 iframe 挂载，补真正不同的候选
        if not tried_mood and _EDITOR_SCOPE.get("mode") != "mood_frame":
            tried_mood = True
            mood = _ensure_mood_frame(page)
            if mood is not None:
                add_candidate("mood_frame", mood)
            if page.locator("#app_canvas_frame").count() > 0:
                add_candidate("old_frame", page.frame_locator("#app_canvas_frame"), "frame_locator:#app_canvas_frame")
    log.warning("所有范围都未能上传图片，本次改为纯文字发布")
    print("POST_IMAGE_ATTACH_FAILED=1", flush=True)
    return False


def editor_text(page, editor) -> str:
    """读编辑器当前纯文本；元素失效/超时返回空串，不影响发布。"""
    try:
        return (editor.text_content(timeout=3000) or "").strip()
    except Exception:
        return ""


def relocate_editor(page):
    """配图后重新定位可见的输入框。

    QQ 空间在图片上传完成后会重建编辑器 DOM：输入框的 id（qz_poster_editor_v4_container）
    和 class（textarea c_tx3 → textinput textarea c_tx2）都会变，之前保存的 locator 全部失效，
    先填的文字也会随旧 DOM 一起消失。所以必须配图后再重新定位。
    用结构选择器 div.textinput.textarea[contenteditable=true] 精确匹配发说说框——它同时带
    textinput 和 textarea 两个类；评论区输入框是 textinput_default（无 textarea），
    靠这个区别把「我也说一句」评论框排除掉。
    """
    scopes = []
    try:
        sc = _editor_scope(page)
        if sc is not None:
            scopes.append(sc)
    except Exception:
        pass
    for fr in page.frames:
        furl = fr.url or ""
        if fr.name == "app_canvas_frame" or "mood_v6" in furl or "/mood/" in furl or "app=mood" in furl:
            scopes.append(fr)
    # 顺序很关键：带图实测可靠的 c_tx2 结构选择器排第一；纯文字（配图失败降级）
    # 时 DOM 不重建、仍是 c_tx3，才回退到 #qz_poster_editor_v4_container。
    # 该 id 必须加 [contenteditable=true] 限定，确保选中的是真输入框而非外层容器——
    # 12-14 23:07 纯文字降级就栽在这里：文案补进了容器，发表时提交的是空内容。
    selectors = [
        'div.textinput.textarea[contenteditable="true"]',
        '#qz_poster_editor_v4_container[contenteditable="true"]',
        '[id*="qz_poster_editor"][contenteditable="true"]',
        'div.textarea.c_tx3[contenteditable="true"]',
        'div.textarea[contenteditable="true"]',
    ]
    for sc in scopes:
        loc, sel = _visible_first(sc, selectors)
        if loc is not None:
            log.info("配图后重新定位到可见编辑器: %s", sel)
            return loc
    log.warning("配图后未能重新定位编辑器，回退完整查找")
    return find_editor(page)


def ensure_text(page, content: str = CONTENT):
    """发表前确保可见编辑器里有文案；被配图重建冲掉就补填。

    返回可用的编辑器 locator（供调用方读回校验），找不到返回 None。
    只有本框已有别的残留文字时才 Ctrl+A 清空——空框直接插入，避免全选把刚传的图片一起删掉。
    """
    editor = relocate_editor(page)
    if editor is None:
        return None
    txt = editor_text(page, editor)
    if content in txt:
        log.info("发表前文案校验通过: %s", txt[:40])
        return editor
    # 填入 + 回读校验（最多 2 轮）：12-14 23:07 纯文字降级时文案补进了外层容器，
    # 编辑器实际是空的，点发表提交了空内容 → 说说没发出去却判成功。现在填完必须
    # 回读确认文案真的进了可编辑框，读不到就重定位换候选再填一次。
    for attempt in range(1, 3):
        try:
            editor.click(timeout=6000)
            if txt:  # 有残留文字才清空；空框不清，防止 Control+A 选中配图后一起删除
                page.keyboard.press("Control+A")
                page.keyboard.press("Backspace")
            page.keyboard.insert_text(content)
            page.wait_for_timeout(500)
            txt = editor_text(page, editor)
            if content in txt:
                log.info("发表前补填文案并回读确认（第 %d 次）: %s", attempt, txt[:40])
                return editor
            log.warning("第 %d 次补填后回读未发现文案（读到=%r），重新定位编辑器", attempt, txt[:40])
            editor = relocate_editor(page)
            if editor is None:
                return None
            txt = editor_text(page, editor)
        except Exception as exc:
            log.warning("补填文案失败（第 %d 次）: %s", attempt, exc)
            return None
    log.warning("两轮补填后回读仍无文案，放弃填入")
    return None


@single_instance
def check() -> None:
    passed = False
    log.info("======== 登录检测开始 ========")
    try:
        with sync_playwright() as playwright:
            context = None
            try:
                context = _open_context(playwright)
                page = context.pages[0] if context.pages else context.new_page()
                page.set_default_timeout(15000)
                ok = ensure_login(page)
                editor = find_editor(page) if ok else None
                if ok and editor is not None:
                    passed = True
                    msg = "登录正常，且已找到说说输入框"
                    log.info(msg)
                    print(msg)
                elif ok:
                    msg = "登录正常，但未找到说说输入框（需调整选择器）"
                    log.warning(msg)
                    print(msg)
                else:
                    msg = "QQ 空间未登录，请在百宝箱点『登录一次』扫码授权"
                    log.error(msg)
                    print(msg)
            except Exception as exc:
                log.exception("检测异常: %s", exc)
                print(f"检测异常: {exc}")
            finally:
                if context is not None:
                    context.close()
    except Exception as exc:
        log.exception("检测失败（含浏览器启动）: %s", exc)
        print(f"检测失败: {exc}")
    log.info("======== 登录检测结束 ========")
    if not passed:
        raise SystemExit(1)


@single_instance
def dry_run(with_image: bool = False) -> None:
    passed = False
    log.info("======== 发布演练开始（不点击发表，配图=%s）========", with_image)
    # 演练没真发出去，不能写进配图历史，否则会白占一个候选标识
    image_path = fetch_daily_image(record_history=False) if with_image else None
    try:
        with sync_playwright() as playwright:
            context = None
            try:
                context = _open_context(playwright)
                page = context.pages[0] if context.pages else context.new_page()
                page.set_default_timeout(15000)
                if not ensure_login(page):
                    raise RuntimeError("QQ 空间未登录，请在百宝箱点『登录一次』扫码授权")
                editor = find_editor(page)
                if editor is None:
                    raise RuntimeError("未找到输入框")
                scope = _editor_scope(page)
                editor.wait_for(state="visible", timeout=10000)
                # 顺序关键：先配图再填字。配图会重建编辑器 DOM，先填的字会被冲掉。
                if image_path is not None and attach_image(page, image_path):
                    print("配图已上传")
                # 配图后旧 locator 已失效，重新定位可见输入框再填字。
                editor = ensure_text(page)
                if editor is None:
                    raise RuntimeError("配图后未找到可见输入框")
                print("填入内容:", editor_text(page, editor))
                try:
                    print("配图后可见输入框数:", scope.locator(
                        'div.textinput.textarea[contenteditable="true"], #qz_poster_editor_v4_container'
                    ).count())
                except Exception:
                    print("配图后输入框诊断跳过")
                print("发表按钮 a.btn-post:", scope.locator("a.btn-post").count(), "个")
                passed = True
                log.info("演练完成，未点击发表")
            except Exception as exc:
                log.exception("演练失败: %s", exc)
                print(f"演练失败: {exc}")
            finally:
                if context is not None:
                    context.close()
    except Exception as exc:
        log.exception("演练失败（含浏览器启动）: %s", exc)
        print(f"演练失败: {exc}")
    finally:
        if image_path is not None:
            try:
                image_path.unlink()
                log.info("临时图片已删除: %s", image_path)
            except Exception as exc:
                log.warning("删除临时图片失败: %s", exc)
    log.info("======== 发布演练结束 ========")
    # 12-16 自检结构化输出：供 main.js 22:30 定时自检解析，判定配图是否重复/是否取到图。
    # 格式固定为单行 KEY=VALUE，便于 stdout 正则提取；正常演练的用户也可忽略。
    choice = _LAST_IMAGE_CHOICE
    if with_image:
        print(f"SELFCHECK_IMAGE_KEY={choice.get('key') or ''}")
        print(f"SELFCHECK_IMAGE_SOURCE={choice.get('source') or ''}")
        print(f"SELFCHECK_DUPLICATE={'1' if choice.get('duplicate') else '0'}")
        print(f"SELFCHECK_HAS_IMAGE={'1' if image_path is not None else '0'}")
    else:
        print("SELFCHECK_HAS_IMAGE=0")
    if not passed:
        raise SystemExit(1)


def _post_once(with_image: bool = True) -> None:
    # 三态：ok=真成功、pending=待确认、都没中=明确失败。
    ok = False
    pending = False
    log.info("======== 开始发布（配图=%s）========", with_image)
    image_path = fetch_daily_image() if with_image else None
    try:
        with sync_playwright() as playwright:
            context = None
            page = None
            try:
                context = _open_context(playwright)
                page = context.pages[0] if context.pages else context.new_page()
                page.set_default_timeout(15000)

                if not ensure_login(page):
                    raise RuntimeError("QQ 空间未登录。请打开百宝箱 → 早睡说说 → 点『登录一次』，用手机 QQ 扫码授权后再发（只需一次，登录态会保存在本机）")

                editor = find_editor(page)
                if editor is None:
                    page.screenshot(path=str(SHOT_DIR / "qzone_error.png"))
                    raise RuntimeError("未找到说说输入框，已保存截图 logs/qzone_error.png")

                before_count = _feed_count(page, CONTENT)
                # 12-15 23:53 定时失败根因：QQ 空间编辑器异步加载会重建 DOM，
                # find_editor 拿到的 locator 在随后 wait_for 期间失效（刚确认可见，
                # 新 DOM 替换旧节点后 wait_for visible 一直超时）。改成"等待+重新定位"
                # 短重试，拿到真正稳定的可见编辑器再走；最多 3 轮避免无限等待。
                # 注意：这里只等编辑器可见，与配图上传的 8000ms 硬等待无关，别动那个。
                for _v in range(3):
                    try:
                        editor.wait_for(state="visible", timeout=4000)
                        break
                    except Exception:
                        log.warning("编辑器可见性等待超时（第 %d 轮），重新定位后再试", _v + 1)
                        if _v == 2:
                            raise
                        page.wait_for_timeout(1500)
                        editor = find_editor(page)
                        if editor is None:
                            raise RuntimeError("编辑器重建后无法重新定位，已中止以免发出空说说")
                # 顺序关键：先配图再填字。配图上传完成后 QQ 空间会重建编辑器 DOM，
                # 先填的文字会随旧输入框一起消失（12-14 实测确认，就是"只有图没字"的根因）。
                if image_path is not None:
                    if attach_image(page, image_path):
                        log.info("已为说说配图")
                    else:
                        log.warning("配图失败，本次仅发文字")

                # 配图后重新定位可见输入框、填入文案；发表前再校验一次，防止偶发重建冲掉文字。
                editor = ensure_text(page)
                if editor is None:
                    raise RuntimeError("配图后未找到可见输入框，无法填入文案")
                # 发表前回读校验：必须确认文案真的在可见编辑器里，避免「填错框/被冲掉」仍点发表。
                visible_text = editor_text(page, editor)
                if CONTENT not in visible_text:
                    log.warning("发表前回读未发现文案（读到=%r），再补填一次", visible_text[:40])
                    editor = ensure_text(page)
                    visible_text = editor_text(page, editor) if editor is not None else ""
                    if CONTENT not in visible_text:
                        raise RuntimeError("发表前校验失败：可见输入框里没有文案，已中止以免发出空说说")
                log.info("已填入文案并回读确认: %s", CONTENT)

                if not click_publish(page):
                    raise RuntimeError("未找到发表按钮且快捷键无效")
                log.info("已点击发表按钮，开始核验发布结果")

                # 无论成败都留一张发表后截图，便于事后追溯点击后页面到底显示了什么。
                _save_post_shot(page, "clicked")

                # 三态判定（12-14 假成功事故修复 + 12-15 误报待确认修复）：
                #   0 真成功 = 重新加载动态后确实多出一条文案；
                #   2 待确认 = 刷新后窗口内仍没看到新说说、也没有明确报错；
                #   1 明确失败 = 抛异常 / 页面出现明确错误。
                # 关键修复：QQ 空间点完发表后，当前页面的动态列表不会主动插入新说说，
                # 原地数 _feed_count 永远数不到（23:45 那次真发出了却判待确认）。必须
                # 主动重新进入个人空间让动态列表重新渲染，再数。
                # 待确认绝不自动重发，避免重复说说；也绝不报「成功」，避免假成功+误关机。
                page.wait_for_timeout(2000)
                refreshed = False
                try:
                    # 必须显式 reload：ensure_home() 见 URL 还在个人空间会直接返回、
                    # 不真正刷新，动态列表仍是发表前的旧 DOM，等于没刷新。
                    page.reload(wait_until="domcontentloaded", timeout=45000)
                    page.wait_for_timeout(3000)
                    if ensure_home(page):
                        refreshed = True
                        log.info("核验前已显式 reload 个人空间，动态列表重新渲染")
                    else:
                        log.warning("核验前 reload 后未确认在个人空间，就在当前页面核验")
                except Exception as exc:
                    log.warning("核验前刷新异常（继续当前页面核验）: %s", exc)

                after_count = _feed_count(page, CONTENT)
                deadline = time.time() + POST_VERIFY_SECONDS
                while time.time() < deadline:
                    if after_count > before_count:
                        break
                    page.wait_for_timeout(2000)
                    # 周期内多次触发动态加载：滚动到底部 + 偶尔重载，覆盖「首页缓存旧列表」。
                    try:
                        page.mouse.wheel(0, 4000)
                    except Exception:
                        pass
                    after_count = _feed_count(page, CONTENT)
                if after_count > before_count:
                    ok = True
                    log.info(
                        "核验为真成功：动态文案数量由 %d 增至 %d（刷新=%s）",
                        before_count, after_count, refreshed,
                    )
                    print("发布成功")
                else:
                    pending = True
                    log.warning(
                        "%d 秒内未检测到新说说，也没有明确报错，判定为待确认（不重发、不报成功，刷新=%s）",
                        POST_VERIFY_SECONDS, refreshed,
                    )
                    print("发布待确认")

            except Exception as exc:
                if _is_browser_crash(exc):
                    _POST_FLAGS["browser_crash"] = True
                    log.warning("浏览器/页面意外关闭（可重开重试）: %s", exc)
                else:
                    log.exception("发布失败: %s", exc)
                if page is not None:
                    dump_page_diagnostics(page, "post-fail")
                    try:
                        stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
                        page.screenshot(path=str(SHOT_DIR / f"qzone_fail_{stamp}.png"))
                    except Exception:
                        pass
                print(f"发布失败: {exc}")
            finally:
                if context is not None:
                    context.close()
    except Exception as exc:
        if _is_browser_crash(exc):
            _POST_FLAGS["browser_crash"] = True
            log.warning("浏览器意外关闭（含启动阶段，可重开重试）: %s", exc)
        else:
            log.exception("发布失败（含浏览器启动）: %s", exc)
        print(f"发布失败: {exc}")
    finally:
        if image_path is not None:
            try:
                image_path.unlink()
                log.info("临时图片已删除: %s", image_path)
            except Exception as exc:
                log.warning("删除临时图片失败: %s", exc)

    log.info("======== 结束（成功=%s，待确认=%s）========", ok, pending)
    # 退出码三态约定，调用方（qzone.js / qzone_fallback.py）据此区分：
    #   0 = 真成功（动态已确认）  2 = 待确认（点了发表但没看到新说说）  1 = 明确失败
    if ok:
        return
    if pending:
        raise SystemExit(2)
    raise SystemExit(1)


@single_instance
def post(with_image: bool = True) -> None:
    """发布入口；浏览器/页面意外关闭时重开再试 1 轮（仅限尚未确认发表的明确失败）。

    12-25：另一台设备 23:48 定时发送在 ensure_login 期间抛 TargetClosedError，
    浏览器被关后直接退出码 1、当晚不再补发。这里在单实例锁内重试一轮，
    把偶发崩溃与整天漏发隔开；登录态失效（需扫码）不重试，改输出结构化标记给客户端。
    """
    for attempt in (1, 2):
        _POST_FLAGS["browser_crash"] = False
        _POST_FLAGS["login_expired"] = False
        if attempt == 2:
            log.warning("上一轮因浏览器意外关闭中断（尚未确认发表），重开浏览器重试第 2 轮")
        try:
            _post_once(with_image)
            return
        except SystemExit as exc:
            failed = exc.code == 1
            if _POST_FLAGS["login_expired"]:
                print("QZONE_LOGIN_EXPIRED=1")
            if failed and _POST_FLAGS["browser_crash"] and attempt == 1:
                continue
            if _POST_FLAGS["browser_crash"]:
                print("POST_BROWSER_CRASH=1")
            raise


def post_random_delay(min_minutes: int = 1, max_minutes: int = 59, with_image: bool = True) -> None:
    """随机等待后发布，供 23:00 触发的 Windows 计划任务调用。"""
    if min_minutes > max_minutes:
        min_minutes, max_minutes = max_minutes, min_minutes
    minutes = random.randint(min_minutes, max_minutes)
    target = datetime.now() + timedelta(minutes=minutes)
    log.info(
        "随机排期：等待 %d 分钟，预计 %s 发布",
        minutes,
        target.strftime("%Y-%m-%d %H:%M:%S"),
    )
    print(f"随机排期：等待 {minutes} 分钟，预计 {target.strftime('%H:%M')} 发布")
    time.sleep(minutes * 60)
    post(with_image=with_image)


@single_instance
def login_once() -> None:
    """打开浏览器引导完成一次登录，登录态保存在配置目录，供后续发布复用。"""
    log.info("======== 登录引导开始 ========")
    try:
        with sync_playwright() as playwright:
            context = None
            try:
                context = _open_context(playwright)
                page = context.pages[0] if context.pages else context.new_page()
                page.set_default_timeout(15000)
                page.goto(QZONE_URL, wait_until="domcontentloaded", timeout=60000)
                page.wait_for_timeout(3000)
                if _is_logged_in(page) and _has_login_cookies(page):
                    # 关键：cookie 存在 ≠ 服务端认可。必须过 ensure_home 真验证；
                    # 死票会被 ensure_home 判失败并清除快照，于是继续走扫码流程。
                    if ensure_home(page):
                        # 已登录但快照可能缺失（如一直靠快捷登录的机器），趁机补存一份，
                        # 保证下次启动能从快照恢复、不再重新登录。
                        saved = save_cookie_snapshot(context)
                        log.info("登录引导：已经处于登录态（服务端验证通过），快照刷新 %d 条", saved)
                        print("已经处于登录态，无需操作")
                        return
                    log.info("登录引导：旧登录态已失效（快照已清除），请重新扫码")
                print("请在打开的浏览器里完成登录：")
                print("  1. 页面若出现二维码，用手机 QQ 扫一扫并确认登录；若出现客户端头像，点它再在手机 QQ 点授权")
                print("  2. 若出现『访问此设备上的其他应用和服务』提示，点【允许】")
                print("完成后这里会自动继续，请勿关闭浏览器窗口。")
                log.info("登录引导：等待用户扫码（需看到有效登录 cookie 才判定成功）")
                deadline = time.time() + 300
                while time.time() < deadline:
                    page.wait_for_timeout(2000)
                    # 必须同时满足「页面判定已登录」与「有真实登录 cookie」，
                    # 单靠页面元素可能被异步加载的中间态误判。
                    if not _is_logged_in(page) or not _has_login_cookies(page):
                        continue
                    # 刚跳进空间时 cookie 可能还在写入，立刻关浏览器会丢失登录态；
                    # 连续多次确认页面与 cookie 都稳定，让持久化上下文完整落盘。
                    print("登录成功，正在保存登录态，请勿关闭浏览器……")
                    log.info("登录引导：检测到有效登录态，等待 cookie 落盘")
                    stable = True
                    for _ in range(3):
                        page.wait_for_timeout(2000)
                        if not (_is_logged_in(page) and _has_login_cookies(page)):
                            stable = False
                            break
                    if not stable:
                        log.warning("登录态不稳定，继续等待")
                        continue
                    page.wait_for_timeout(2000)
                    if not _has_login_cookies(page):
                        log.warning("cookie 落盘校验未通过，继续等待")
                        continue
                    # 关键：浏览器自身的持久化可能丢掉会话级 cookie，
                    # 显式存一份快照，下次启动 _open_context 时注入回去。
                    saved = save_cookie_snapshot(context)
                    if saved == 0:
                        log.warning("登录态快照为空，本次登录可能未真正下发关键 cookie")
                    print("登录态已保存，浏览器即将自动关闭")
                    log.info("登录引导完成，登录态已保存到配置目录（快照 %d 条）", saved)
                    return
                raise RuntimeError("5 分钟内未完成登录，请重试")
            finally:
                # 关键：必须在 with sync_playwright() 退出（Playwright stop）之前 close，
                # 否则 PersistentContext 来不及把 cookie 写回磁盘，下次打开又要扫码。
                if context is not None:
                    try:
                        context.close()
                    except Exception as exc:
                        log.warning("关闭登录浏览器失败: %s", exc)
    except SystemExit:
        raise
    except Exception as exc:
        log.exception("登录引导失败（含浏览器启动）: %s", exc)
        print(f"登录引导失败: {exc}")
        raise SystemExit(1)
    log.info("======== 登录引导结束 ========")


def main() -> None:
    parser = argparse.ArgumentParser(description="QQ空间每日定时发说说")
    parser.add_argument("--login", action="store_true", help="打开浏览器引导完成一次登录，保存登录态")
    parser.add_argument("--check", action="store_true", help="只检测登录态和输入框，不发布")
    parser.add_argument("--dry-run", action="store_true", help="填入文案但不点击发表")
    parser.add_argument("--dry-run-image", action="store_true", help="填入文案并上传图片，但不点击发表")
    parser.add_argument("--post", action="store_true", help="立即执行发布（默认配图）")
    parser.add_argument(
        "--post-random-delay",
        action="store_true",
        help="随机等待 1-59 分钟后发布（供 Windows 计划任务调用）",
    )
    parser.add_argument("--delay-min", type=int, default=1, help="随机等待最小分钟数")
    parser.add_argument("--delay-max", type=int, default=59, help="随机等待最大分钟数")
    parser.add_argument("--no-image", action="store_true", help="本次不配图，仅发文字")
    args = parser.parse_args()

    # 进程启动时读入上次成功的上传范围；每个命令都是新进程，这里统一读一次。
    load_upload_scope()
    with_image = not args.no_image
    if args.login:
        login_once()
    elif args.post_random_delay:
        post_random_delay(args.delay_min, args.delay_max, with_image=with_image)
    elif args.post:
        post(with_image=with_image)
    elif args.dry_run_image:
        dry_run(with_image=True)
    elif args.dry_run:
        dry_run(with_image=False)
    else:
        check()


if __name__ == "__main__":
    main()
