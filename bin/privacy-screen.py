#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Hermes助手 · 远程控制隐私防护屏（关闭屏幕黑屏 / 图片屏保 + 拦截现场键鼠）

- 全屏置顶、点击穿透、不抢焦点的窗口，本地屏幕被黑屏或指定图片覆盖；
- SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE) 让窗口不出现在远程抓屏里，远程仍看到真实桌面；
- 低级键盘/鼠标钩子吞掉物理输入，带 INJECTED 标记的远程注入输入放行；
- 父进程（看板 Node 服务）退出时自动结束，远程会话结束由服务端主动结束。"""
import sys, os, time, argparse, threading, ctypes
from ctypes import wintypes

try:
    import tkinter as tk
    from PIL import Image, ImageTk, ImageOps
except Exception as exc:
    sys.stderr.write('缺少界面组件：%s\n' % exc)
    sys.exit(2)

user32 = ctypes.windll.user32
k32 = ctypes.windll.kernel32
LOG = os.environ.get('HERMES_PRIVACY_LOG', '')
ULONG_PTR = ctypes.c_size_t


def log(msg):
    try:
        if not LOG:
            return
        with open(LOG, 'a', encoding='utf-8') as f:
            f.write(time.strftime('%H:%M:%S ') + str(msg) + '\n')
    except Exception:
        pass


def screen_rect():
    vx = int(user32.GetSystemMetrics(76)); vy = int(user32.GetSystemMetrics(77))
    vw = int(user32.GetSystemMetrics(78)); vh = int(user32.GetSystemMetrics(79))
    if vw <= 0 or vh <= 0:
        vx, vy = 0, 0
        vw = int(user32.GetSystemMetrics(0)); vh = int(user32.GetSystemMetrics(1))
    return vx, vy, max(1, vw), max(1, vh)


class KBDLLHOOKSTRUCT(ctypes.Structure):
    _fields_ = [('vkCode', wintypes.DWORD), ('scanCode', wintypes.DWORD), ('flags', wintypes.DWORD),
                ('time', wintypes.DWORD), ('dwExtraInfo', ULONG_PTR)]


class MSLLHOOKSTRUCT(ctypes.Structure):
    _fields_ = [('pt', wintypes.POINT), ('mouseData', wintypes.DWORD), ('flags', wintypes.DWORD),
                ('time', wintypes.DWORD), ('dwExtraInfo', ULONG_PTR)]


class MSG(ctypes.Structure):
    _fields_ = [('hwnd', wintypes.HWND), ('message', wintypes.UINT), ('wParam', wintypes.WPARAM),
                ('lParam', wintypes.LPARAM), ('time', wintypes.DWORD), ('pt', wintypes.POINT)]


HOOKPROC = ctypes.WINFUNCTYPE(ctypes.c_ssize_t, ctypes.c_int, wintypes.WPARAM, wintypes.LPARAM)
user32.SetWindowsHookExW.argtypes = [ctypes.c_int, HOOKPROC, wintypes.HINSTANCE, wintypes.DWORD]
user32.SetWindowsHookExW.restype = wintypes.HANDLE
user32.CallNextHookEx.argtypes = [wintypes.HANDLE, ctypes.c_int, wintypes.WPARAM, wintypes.LPARAM]
user32.CallNextHookEx.restype = ctypes.c_ssize_t
user32.UnhookWindowsHookEx.argtypes = [wintypes.HANDLE]
user32.GetMessageW.argtypes = [ctypes.POINTER(MSG), wintypes.HWND, wintypes.UINT, wintypes.UINT]
user32.GetMessageW.restype = ctypes.c_int

_hooks = []


def start_input_hooks():
    def kb_proc(nCode, wParam, lParam):
        try:
            if nCode >= 0:
                info = ctypes.cast(lParam, ctypes.POINTER(KBDLLHOOKSTRUCT)).contents
                if not (info.flags & 0x10):  # LLKHF_INJECTED：远程注入的键放行
                    return 1
        except Exception:
            pass
        return user32.CallNextHookEx(None, nCode, wParam, lParam)

    def ms_proc(nCode, wParam, lParam):
        try:
            if nCode >= 0:
                info = ctypes.cast(lParam, ctypes.POINTER(MSLLHOOKSTRUCT)).contents
                if not (info.flags & 0x01):  # LLMHF_INJECTED：远程注入的鼠标放行
                    return 1
        except Exception:
            pass
        return user32.CallNextHookEx(None, nCode, wParam, lParam)

    kb_cb = HOOKPROC(kb_proc)
    ms_cb = HOOKPROC(ms_proc)

    def loop():
        hk = user32.SetWindowsHookExW(13, kb_cb, None, 0)
        hm = user32.SetWindowsHookExW(14, ms_cb, None, 0)
        _hooks.extend([kb_cb, ms_cb])
        log('hooks kb=%s ms=%s' % (bool(hk), bool(hm)))
        if hk:
            _hooks.append(hk)
        if hm:
            _hooks.append(hm)
        msg = MSG()
        while user32.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
            user32.TranslateMessage(ctypes.byref(msg))
            user32.DispatchMessageW(ctypes.byref(msg))

    t = threading.Thread(target=loop, daemon=True)
    t.start()


def watch_parent(pid, on_exit):
    if pid <= 0:
        return
    PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
    STILL_ACTIVE = 259

    def run():
        while True:
            time.sleep(1.0)
            try:
                h = k32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, int(pid))
                if not h:
                    break
                code = wintypes.DWORD()
                ok = k32.GetExitCodeProcess(h, ctypes.byref(code))
                k32.CloseHandle(h)
                if ok and code.value != STILL_ACTIVE:
                    break
            except Exception:
                pass
        try:
            on_exit()
        except Exception:
            pass
        os._exit(0)

    threading.Thread(target=run, daemon=True).start()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--mode', default='black')
    ap.add_argument('--image', default='')
    ap.add_argument('--parent', type=int, default=0)
    args = ap.parse_args()
    vx, vy, vw, vh = screen_rect()
    root = tk.Tk()
    root.overrideredirect(True)
    root.geometry('%dx%d+%d+%d' % (vw, vh, vx, vy))
    root.configure(bg='black', cursor='none')
    label = None
    photo = None
    if args.mode == 'image' and args.image and os.path.exists(args.image):
        try:
            im = Image.open(args.image).convert('RGB')
            im = ImageOps.fit(im, (vw, vh), method=Image.Resampling.LANCZOS)
            photo = ImageTk.PhotoImage(im, master=root)
            label = tk.Label(root, image=photo, bg='black', bd=0, highlightthickness=0)
            label.pack(fill='both', expand=True)
        except Exception as exc:
            log('image load failed: %s' % exc)
            root.configure(bg='black')
    elif args.mode == 'image':
        root.configure(bg='black')
    root.update_idletasks()
    hwnd = root.winfo_id()
    try:
        parent_hwnd = user32.GetParent(hwnd)
        if parent_hwnd:
            hwnd = parent_hwnd
    except Exception:
        pass
    try:
        GWL_EXSTYLE = -20
        ex = user32.GetWindowLongW(hwnd, GWL_EXSTYLE)
        # WS_EX_TOOLWINDOW | WS_EX_TRANSPARENT(点击穿透) | WS_EX_LAYERED | WS_EX_NOACTIVATE
        ex |= 0x00000080 | 0x00000020 | 0x00080000 | 0x08000000
        user32.SetWindowLongW(hwnd, GWL_EXSTYLE, ex)
        user32.SetLayeredWindowAttributes(hwnd, 0, 255, 0x2)
        user32.SetWindowPos(hwnd, -1, vx, vy, vw, vh, 0x0020 | 0x0001 | 0x0004)  # TOPMOST, NOSIZE? 0x0001=NOSIZE, 0x0004=NOMOVE, 0x0020=FRAMECHANGED
        aff = user32.SetWindowDisplayAffinity(hwnd, 0x11)
        log('shown mode=%s hwnd=%s affinity=%s' % (args.mode, hwnd, bool(aff)))
    except Exception as exc:
        log('window style error: %s' % exc)
    root.attributes('-topmost', True)
    start_input_hooks()
    log('started parent=%s size=%dx%d' % (args.parent, vw, vh))

    def shutdown():
        try:
            for h in _hooks:
                if isinstance(h, int):
                    try:
                        user32.UnhookWindowsHookEx(h)
                    except Exception:
                        pass
            root.quit()
            root.destroy()
        except Exception:
            pass
        os._exit(0)

    watch_parent(args.parent, lambda: root.after(0, shutdown))
    try:
        root.mainloop()
    except Exception:
        pass
    os._exit(0)


if __name__ == '__main__':
    main()
