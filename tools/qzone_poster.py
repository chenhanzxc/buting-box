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

配图去重: 必应最近 8 张图按「最新优先 + 跳过已用过」挑选，用历史文件记录，
避免每天随机抽导致连续几天配同一张图；8 张用尽后自动循环。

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
CONTENT = os.environ.get("BUTING_MESSAGE") or "早睡身体好"
QZONE_URL = "https://qzone.qq.com/"
BING_API = "https://cn.bing.com/HPImageArchive.aspx?format=js&idx=0&n=8&mkt=zh-CN"
BING_BASE = "https://cn.bing.com"
IMAGE_HISTORY_FILE = Path(
    os.environ.get("BUTING_IMAGE_HISTORY") or str(LOG_FILE.parent / "qzone_image_history.json")
)
IMAGE_HISTORY_LIMIT = 30  # 保留最近 30 张用过的图片标识，避免历史无限增长
IMAGE_UPLOAD_SELECTOR = "#qz_app_imageReader_1, input[type=file]"
# 单实例锁文件：与 profile 同侧的日志目录下，防止两个发布进程抢同一浏览器配置目录。
# 用 Windows 文件独占锁，进程退出（含被强杀）时由系统自动释放，不会留陈旧锁。
LOCK_FILE = LOG_FILE.parent / "qzone_poster.lock"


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


def _is_logged_in(page) -> bool:
    """粗略判断是否已进入空间（而非登录页）。"""
    try:
        frame_el = page.locator("#login_frame")
        if frame_el.count() > 0 and frame_el.first.is_visible():
            return False
    except Exception:
        pass
    url = page.url.lower()
    if "login" in url and "qzone" not in url:
        return False
    return True


def ensure_login(page) -> bool:
    """打开空间；若未登录则点击 PC 客户端头像快捷登录。"""
    page.goto(QZONE_URL, wait_until="domcontentloaded", timeout=60000)
    page.wait_for_timeout(3000)

    if _is_logged_in(page):
        log.info("已处于登录态")
        return True

    log.info("未登录，尝试点击 QQ 客户端头像快捷登录")
    frame = _login_frame(page)
    if frame is None:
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
    return True


def open_mood_app(page):
    """点击可见的“说说”入口，返回 mood 应用所在的 frame locator。"""
    if page.locator("#app_canvas_frame").count() == 0:
        entries = page.get_by_text("说说", exact=True)
        clicked = False
        deadline = time.time() + 20
        while time.time() < deadline and not clicked:
            for i in range(entries.count()):
                try:
                    el = entries.nth(i)
                    if el.is_visible():
                        el.click(timeout=8000)
                        clicked = True
                        break
                except Exception:
                    continue
            if not clicked:
                page.wait_for_timeout(1000)
        if not clicked:
            raise RuntimeError("未找到可见的“说说”入口，页面可能尚未加载完成")
    page.wait_for_selector("#app_canvas_frame", timeout=30000)
    page.wait_for_timeout(2000)
    return page.frame_locator("#app_canvas_frame")


def find_editor(page):
    """定位说说应用内当前可见的真实输入框。"""
    frame = open_mood_app(page)
    selectors = [
        '[id*="substitutor_content"]:visible',
        'div.textinput.textarea[contenteditable="true"]:visible',
        '[id*="substitutor_content"]',
    ]
    for selector in selectors:
        loc = frame.locator(selector)
        if loc.count() > 0:
            return loc.first
    return None


def click_publish(page) -> bool:
    """点击 mood 应用内的“发表”按钮。"""
    frame = page.frame_locator("#app_canvas_frame")
    candidates = [
        frame.locator("a.btn-post"),
        frame.locator('a:has-text("发表")'),
    ]
    for btn in candidates:
        try:
            if btn.count() > 0 and btn.first.is_visible():
                btn.first.click(timeout=10000)
                return True
        except Exception:
            continue
    try:
        page.keyboard.press("Control+Enter")
        return True
    except Exception:
        return False


def _open_context(playwright):
    """启动浏览器；偶发启动失败时自动重试，避免每天都漏发。"""
    last_exc = None
    for attempt in range(1, 4):
        try:
            return playwright.chromium.launch_persistent_context(
                user_data_dir=str(PROFILE_DIR),
                headless=False,
                args=[
                    "--disable-blink-features=AutomationControlled",
                    "--start-maximized",
                ],
            )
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
    """读取已用过的配图标识；文件损坏返回空列表，不影响发布。"""
    try:
        if IMAGE_HISTORY_FILE.exists():
            data = json.loads(IMAGE_HISTORY_FILE.read_text(encoding="utf-8"))
            if isinstance(data, list):
                return [str(x) for x in data]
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


def fetch_daily_image() -> Path | None:
    """从必应最近 8 张图里挑一张最新且未用过的下载；失败返回 None。"""
    headers = {"User-Agent": "Mozilla/5.0"}
    history = load_image_history()
    used = set(history)
    try:
        req = urllib.request.Request(BING_API, headers=headers)
        with urllib.request.urlopen(req, timeout=20) as resp:
            payload = json.loads(resp.read().decode("utf-8"))
        images = payload.get("images") or []
        if not images:
            raise RuntimeError("接口未返回图片")

        # images 已按日期从新到旧排列，优先挑最新且没用过的
        candidates = [
            im for im in images
            if im.get("url") and _image_key(im) not in used
        ]
        if not candidates:
            log.info("必应最近 %d 张图已全部用过，清空历史重新开始", len(images))
            history = []
            candidates = [im for im in images if im.get("url")]

        last_exc = None
        for im in candidates:
            key = _image_key(im)
            image_url = BING_BASE + im["url"]
            try:
                with urllib.request.urlopen(
                    urllib.request.Request(image_url, headers=headers), timeout=30
                ) as resp:
                    blob = resp.read()
                if len(blob) < 10000:
                    raise RuntimeError(f"图片过小: {len(blob)} bytes")
                tmp = tempfile.NamedTemporaryFile(
                    prefix="qzone_daily_", suffix=".jpg", delete=False
                )
                tmp.write(blob)
                tmp.close()
                path = Path(tmp.name)

                history.append(key)
                save_image_history(history)
                log.info(
                    "已下载每日图片: %s (%d bytes)，标题: %s，标识: %s（历史 %d 条）",
                    path, len(blob), im.get("title", ""), key, len(history),
                )
                return path
            except Exception as exc:
                last_exc = exc
                log.warning("下载图片失败，尝试下一张: %s", exc)
        raise last_exc or RuntimeError("所有候选图片下载失败")
    except Exception as exc:
        log.warning("获取每日图片失败，本次改为纯文字发布: %s", exc)
        return None


def fill_editor(page, editor, content: str = CONTENT) -> None:
    """先清空残留草稿，再输入文案，避免多次运行累积重复文字。"""
    editor.click()
    page.keyboard.press("Control+A")
    page.keyboard.press("Backspace")
    page.keyboard.insert_text(content)


def attach_image(page, image_path: Path) -> bool:
    """把临时图片上传到说说编辑框；成功返回 True。"""
    frame = page.frame_locator("#app_canvas_frame")
    try:
        uploader = frame.locator(IMAGE_UPLOAD_SELECTOR).first
        uploader.wait_for(state="attached", timeout=20000)
        uploader.set_input_files(str(image_path), timeout=20000)
        log.info("图片已提交上传，等待 QQ 服务器返回")
        frame.locator(".img-item").first.wait_for(state="attached", timeout=40000)
        page.wait_for_timeout(1500)
        count = frame.locator(".img-item").count()
        if count > 0:
            log.info("图片上传成功，编辑器中已有 %d 张图", count)
            return True
        log.warning("图片上传后未发现预览项")
        return False
    except Exception as exc:
        log.warning("图片上传失败，本次改为纯文字发布: %s", exc)
        return False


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
    image_path = fetch_daily_image() if with_image else None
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
                frame = page.frame_locator("#app_canvas_frame")
                editor.wait_for(state="visible", timeout=10000)
                fill_editor(page, editor)
                try:
                    print("填入内容:", editor.text_content())
                except Exception:
                    print("填入内容: (输入框暂时不可见，跳过诊断)")
                if image_path is not None and attach_image(page, image_path):
                    print("配图已上传")
                    try:
                        visible = frame.locator('[id*="substitutor_content"]:visible')
                        print("配图后可见输入框数:", visible.count())
                        if visible.count():
                            print("配图后文案:", visible.first.text_content())
                    except Exception:
                        print("配图后输入框诊断跳过")
                print("发表按钮 a.btn-post:", frame.locator("a.btn-post").count(), "个")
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
    if not passed:
        raise SystemExit(1)


@single_instance
def post(with_image: bool = True) -> None:
    ok = False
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
                    page.screenshot(path=str(BASE_DIR / "qzone_error.png"))
                    raise RuntimeError("未找到说说输入框，已保存截图 qzone_error.png")

                before_count = page.frame_locator("#QM_Feeds_Iframe").get_by_text(CONTENT, exact=True).count()
                editor.wait_for(state="visible", timeout=10000)
                fill_editor(page, editor)
                log.info("已填入文案: %s", CONTENT)

                if image_path is not None:
                    if attach_image(page, image_path):
                        log.info("已为说说配图")
                    else:
                        log.warning("配图失败，本次仅发文字")

                if not click_publish(page):
                    raise RuntimeError("未找到发表按钮且快捷键无效")

                # 发表按钮点击成功即视为发布成功。动态检测只写日志作参考，
                # 不参与成功判定：QQ 空间动态刷新常慢于轮询窗口，
                # 旧逻辑因此把已发出的说说误判为失败（退出码 1）。
                ok = True
                log.info("已点击发表按钮，发布动作执行成功")

                feed = page.frame_locator("#QM_Feeds_Iframe")
                after_count = before_count
                deadline = time.time() + 20
                while time.time() < deadline:
                    page.wait_for_timeout(2000)
                    after_count = feed.get_by_text(CONTENT, exact=True).count()
                    if after_count > before_count:
                        break
                if after_count > before_count:
                    log.info("动态已刷新，文案数量由 %d 增至 %d", before_count, after_count)
                else:
                    log.info("20 秒内动态未刷新（QQ 空间可能延迟），不影响发布成功判定")
                print("发布成功")

            except Exception as exc:
                log.exception("发布失败: %s", exc)
                if page is not None:
                    try:
                        stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
                        page.screenshot(path=str(BASE_DIR / f"qzone_fail_{stamp}.png"))
                    except Exception:
                        pass
                print(f"发布失败: {exc}")
            finally:
                if context is not None:
                    context.close()
    except Exception as exc:
        log.exception("发布失败（含浏览器启动）: %s", exc)
        print(f"发布失败: {exc}")
    finally:
        if image_path is not None:
            try:
                image_path.unlink()
                log.info("临时图片已删除: %s", image_path)
            except Exception as exc:
                log.warning("删除临时图片失败: %s", exc)

    log.info("======== 结束 ========")
    if not ok:
        raise SystemExit(1)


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
                if _is_logged_in(page):
                    print("已经处于登录态，无需操作")
                    log.info("登录引导：已经处于登录态")
                    return
                print("请在打开的浏览器里完成登录：")
                print("  1. 页面若出现二维码，用手机 QQ 扫一扫并确认登录；若出现客户端头像，点它再在手机 QQ 点授权")
                print("  2. 若出现『访问此设备上的其他应用和服务』提示，点【允许】")
                print("完成后这里会自动继续，请勿关闭浏览器窗口。")
                deadline = time.time() + 300
                while time.time() < deadline:
                    page.wait_for_timeout(2000)
                    if _is_logged_in(page):
                        # 刚跳进空间时 cookie 可能还在写入，立刻关浏览器会丢失登录态；
                        # 再留几秒并二次确认，让持久化上下文把 cookie 完整落盘。
                        print("登录成功，正在保存登录态，请勿关闭浏览器……")
                        log.info("登录引导：检测到已进入空间，等待 cookie 落盘")
                        stable = True
                        for _ in range(3):
                            page.wait_for_timeout(2000)
                            if not _is_logged_in(page):
                                stable = False
                                break
                        if not stable:
                            log.warning("登录态不稳定，继续等待")
                            continue
                        print("登录态已保存，浏览器即将自动关闭")
                        log.info("登录引导完成，登录态已保存到配置目录")
                        page.wait_for_timeout(2000)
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
