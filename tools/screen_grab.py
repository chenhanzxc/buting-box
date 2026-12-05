# -*- coding: utf-8 -*-
"""常驻抓屏助手：从 stdin 读命令，GDI 抓屏后把 PNG 的 base64 写到 stdout。
命令协议（每行一条）：
  grab <width> <height>   按指定逻辑尺寸抓主屏，输出 "OK <base64>\n"
  ping                    输出 "PONG\n"
  quit                    退出
ImageGrab 走 Windows GDI，单次抓屏约 25ms，比 Electron desktopCapturer 快一个数量级。
"""
import sys
import io
import base64

try:
    from PIL import ImageGrab
    HAS_PIL = True
except Exception:
    HAS_PIL = False

# stdout 强制无缓冲、UTF-8，保证按行协议即时送达
try:
    sys.stdout.reconfigure(encoding='utf-8', newline='\n', line_buffering=True)
except Exception:
    pass


def grab(width, height):
    img = ImageGrab.grab()
    # 若指定尺寸与抓到的不一致，缩放过去，保证与 display.bounds 换算一致
    if width > 0 and height > 0 and img.size != (width, height):
        img = img.resize((width, height))
    buf = io.BytesIO()
    img.save(buf, format='PNG')
    return base64.b64encode(buf.getvalue()).decode('ascii')


def main():
    if not HAS_PIL:
        print('ERR PIL unavailable', flush=True)
        return
    # 预热一次，让 GDI/PIL 完成初始化
    try:
        ImageGrab.grab()
    except Exception:
        pass
    print('READY', flush=True)
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        parts = line.split()
        cmd = parts[0]
        if cmd == 'quit':
            break
        if cmd == 'ping':
            print('PONG', flush=True)
            continue
        if cmd == 'grab':
            try:
                w = int(parts[1]) if len(parts) > 1 else 0
                h = int(parts[2]) if len(parts) > 2 else 0
                data = grab(w, h)
                print('OK ' + data, flush=True)
            except Exception as e:
                print('ERR ' + str(e).replace('\n', ' '), flush=True)
            continue
        print('ERR unknown command', flush=True)


if __name__ == '__main__':
    main()
