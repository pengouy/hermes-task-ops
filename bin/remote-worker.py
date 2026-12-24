#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Hermes助手 · 远程控制常驻工作进程（只通过标准输入输出与 Node 服务通信，不监听任何端口）

协议：一行一个 JSON 请求 {"id":1,"cmd":"frame","w":960,"q":55}
     一行一个 JSON 响应 {"id":1,"ok":true,...}

支持命令：
  ping                        检查进程
  frame {w,q}                 抓取虚拟桌面并缩成 JPEG，写入 --out 目录的 frame.jpg
  input {action,...}          鼠标/键盘输入（move/click/down/up/wheel/key/text）
安全约束：只接受本机 Node 服务送来的受限指令，坐标范围、文本长度、按键白名单全部在进程内校验。
"""
import sys
import os
import json
import time
import math
import ctypes
from ctypes import wintypes

OUT_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'cache', 'remote')

INPUT_ONLY = '--input-only' in sys.argv
ImageGrab = None
if not INPUT_ONLY:
    try:
        from PIL import Image, ImageGrab
    except Exception as exc:  # pragma: no cover
        print(json.dumps({'event': 'fatal', 'error': '缺少 Pillow：' + str(exc)}), flush=True)
        sys.exit(2)

user32 = ctypes.windll.user32
k32 = ctypes.windll.kernel32
gdi32 = ctypes.windll.gdi32
ES_CONTINUOUS = 0x80000000
ES_SYSTEM_REQUIRED = 0x00000001
ES_DISPLAY_REQUIRED = 0x00000002

# 让进程按物理像素访问屏幕和鼠标坐标，避免系统缩放导致截图和点击位置错位
try:
    ctypes.windll.shcore.SetProcessDpiAwareness(2)
except Exception:
    try:
        user32.SetProcessDPIAware()
    except Exception:
        pass

try:
    user32.SetCursorPos.argtypes = [ctypes.c_int, ctypes.c_int]
    user32.MapVirtualKeyW.argtypes = [ctypes.c_uint, ctypes.c_uint]
    user32.MapVirtualKeyW.restype = ctypes.c_uint
except Exception:
    pass

ULONG_PTR = ctypes.c_size_t


class KEYBDINPUT(ctypes.Structure):
    _fields_ = [
        ('wVk', wintypes.WORD),
        ('wScan', wintypes.WORD),
        ('dwFlags', wintypes.DWORD),
        ('time', wintypes.DWORD),
        ('dwExtraInfo', ULONG_PTR),
    ]


class MOUSEINPUT(ctypes.Structure):
    _fields_ = [
        ('dx', wintypes.LONG),
        ('dy', wintypes.LONG),
        ('mouseData', wintypes.DWORD),
        ('dwFlags', wintypes.DWORD),
        ('time', wintypes.DWORD),
        ('dwExtraInfo', ULONG_PTR),
    ]


class INPUTUNION(ctypes.Union):
    _fields_ = [('ki', KEYBDINPUT), ('mi', MOUSEINPUT)]


class INPUT(ctypes.Structure):
    _fields_ = [('type', wintypes.DWORD), ('union', INPUTUNION)]


try:
    user32.SendInput.argtypes = [wintypes.UINT, ctypes.POINTER(INPUT), ctypes.c_int]
    user32.SendInput.restype = wintypes.UINT
except Exception:
    pass


def _send_input(inp):
    return user32.SendInput(1, ctypes.byref(inp), ctypes.sizeof(INPUT))


KEYEVENTF_KEYUP = 0x0002
KEYEVENTF_EXTENDEDKEY = 0x0001
KEYEVENTF_UNICODE = 0x0004

EXTENDED_VK = {0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2D, 0x2E}

VK = {
    'Enter': 0x0D, 'Tab': 0x09, 'Escape': 0x1B, 'Esc': 0x1B, 'Backspace': 0x08,
    'Delete': 0x2E, 'Insert': 0x2D, 'Home': 0x24, 'End': 0x23,
    'PageUp': 0x21, 'PageDown': 0x22,
    'ArrowUp': 0x26, 'ArrowDown': 0x28, 'ArrowLeft': 0x25, 'ArrowRight': 0x27,
    'Space': 0x20, ' ': 0x20, 'CapsLock': 0x14, 'PrintScreen': 0x2C,
    'Control': 0x11, 'Ctrl': 0x11, 'Alt': 0x12, 'Shift': 0x10, 'Win': 0x5B,
    'F1': 0x70, 'F2': 0x71, 'F3': 0x72, 'F4': 0x73, 'F5': 0x74, 'F6': 0x75,
    'F7': 0x76, 'F8': 0x77, 'F9': 0x78, 'F10': 0x79, 'F11': 0x7A, 'F12': 0x7B,
}

MOD_VK = {'ctrl': 0x11, 'control': 0x11, 'alt': 0x12, 'shift': 0x10, 'win': 0x5B, 'meta': 0x5B}

MOUSE_FLAGS = {
    'left': (0x0002, 0x0004),
    'right': (0x0008, 0x0010),
    'middle': (0x0020, 0x0040),
}
MOUSEEVENTF_WHEEL = 0x0800


def _input_desktop_name():
    try:
        # DESKTOP_READOBJECTS = 0x0001
        h = user32.OpenInputDesktop(0, False, 0x0001)
        if not h:
            return ''
        buf = ctypes.create_unicode_buffer(128)
        need = wintypes.DWORD()
        user32.GetUserObjectInformationW(h, 2, buf, 256, ctypes.byref(need))
        user32.CloseDesktop(h)
        return buf.value
    except Exception:
        return ''


shell32 = ctypes.windll.shell32


def _quns_state():
    try:
        st = wintypes.DWORD()
        if shell32.SHQueryUserNotificationState(ctypes.byref(st)) == 0:
            return int(st.value)
    except Exception:
        pass
    return -1


def _foreground_info():
    try:
        hwnd = user32.GetForegroundWindow()
        if not hwnd:
            return '', ''
        cls = ctypes.create_unicode_buffer(256)
        title = ctypes.create_unicode_buffer(256)
        user32.GetClassNameW(hwnd, cls, 256)
        user32.GetWindowTextW(hwnd, title, 256)
        return cls.value, title.value
    except Exception:
        return '', ''


def _is_lock_screen_window():
    cls, title = _foreground_info()
    low = title.lower()
    if cls == 'Windows.UI.Core.CoreWindow' and ('锁屏' in title or 'lock screen' in low):
        return True
    return False


def _session_locked():
    # 1) Windows 锁屏图片（LockApp）和经典锁屏都在默认桌面，OpenInputDesktop 仍返回 Default，
    #    必须结合 SHQueryUserNotificationState（1=不在场：锁屏、屏保或非活动桌面）和锁屏窗口标题判断。
    if _quns_state() == 1:
        return True
    if _is_lock_screen_window():
        return True
    name = _input_desktop_name()
    if name and name.lower() != 'default':
        return True
    return False


def _lock_state():
    name = _input_desktop_name()
    # OpenInputDesktop 失败通常意味着当前输入桌面是 Winlogon 安全桌面或桌面不可访问，
    # 此时绝不能当作已解锁（否则会谎报解锁成功）。
    if not name:
        return 'locked'
    if name.lower() != 'default':
        return 'locked'
    if _session_locked():
        return 'locked'
    return 'unlocked'


def _screen_rect():
    vx = int(user32.GetSystemMetrics(76))
    vy = int(user32.GetSystemMetrics(77))
    vw = int(user32.GetSystemMetrics(78))
    vh = int(user32.GetSystemMetrics(79))
    if vw <= 0 or vh <= 0:
        vx, vy = 0, 0
        vw = int(user32.GetSystemMetrics(0))
        vh = int(user32.GetSystemMetrics(1))
    return vx, vy, max(1, vw), max(1, vh)


def _clamp01(v):
    try:
        f = float(v)
    except Exception:
        return None
    if not math.isfinite(f):
        return None
    return 0.0 if f < 0 else (1.0 if f > 1 else f)


def _move_to(nx, ny):
    cx = _clamp01(nx)
    cy = _clamp01(ny)
    if cx is None or cy is None:
        raise ValueError('坐标无效')
    vx, vy, vw, vh = _screen_rect()
    x = int(round(vx + cx * max(1, vw - 1)))
    y = int(round(vy + cy * max(1, vh - 1)))
    user32.SetCursorPos(x, y)
    return x, y


def _mouse_event(flags, data=0):
    user32.mouse_event(flags, 0, 0, ctypes.c_uint(data & 0xFFFFFFFF) if data else 0, 0)


def _key_event(vk, up=False, extended=None):
    if extended is None:
        extended = vk in EXTENDED_VK
    inp = INPUT()
    inp.type = 1
    scan = user32.MapVirtualKeyW(vk, 0)
    flags = (KEYEVENTF_KEYUP if up else 0) | (KEYEVENTF_EXTENDEDKEY if extended else 0)
    inp.union.ki = KEYBDINPUT(vk, scan, flags, 0, 0)
    return _send_input(inp)


def _unicode_unit(unit):
    inp = INPUT()
    inp.type = 1
    inp.union.ki = KEYBDINPUT(0, unit & 0xFFFF, KEYEVENTF_UNICODE, 0, 0)
    _send_input(inp)
    inp2 = INPUT()
    inp2.type = 1
    inp2.union.ki = KEYBDINPUT(0, unit & 0xFFFF, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP, 0, 0)
    _send_input(inp2)


def _resolve_key(name):
    raw = str(name or '').strip()
    if raw in VK:
        return VK[raw]
    low = raw.lower()
    if low in VK:
        return VK[low]
    if len(raw) == 1:
        ch = raw.upper()
        if ('A' <= ch <= 'Z') or ('0' <= ch <= '9'):
            return ord(ch)
        punct = {
            ' ': 0x20, '-': 0xBD, '=': 0xBB, ',': 0xBC, '.': 0xBE, '/': 0xBF,
            ';': 0xBA, "'": 0xDE, '[': 0xDB, ']': 0xDD, '\\': 0xDC, '`': 0xC0,
        }
        if raw in punct:
            return punct[raw]
    raise ValueError('不支持的按键：' + raw[:24])


def _press_key(name, mods):
    vk = _resolve_key(name)
    mod_vks = []
    for m in (mods or [])[:4]:
        mv = MOD_VK.get(str(m).lower())
        if mv and mv not in mod_vks:
            mod_vks.append(mv)
    for mv in mod_vks:
        _key_event(mv, False, False)
    _key_event(vk, False)
    _key_event(vk, True)
    for mv in reversed(mod_vks):
        _key_event(mv, True, False)


def _type_text(text):
    s = str(text if text is not None else '')
    if len(s) > 2000:
        raise ValueError('文本过长')
    for ch in s:
        if ch == '\r':
            continue
        if ch == '\n':
            _press_key('Enter', [])
            continue
        if ch == '\t':
            _press_key('Tab', [])
            continue
        data = ch.encode('utf-16-le')
        for i in range(0, len(data), 2):
            unit = data[i] | (data[i + 1] << 8)
            _unicode_unit(unit)
        time.sleep(0.002)


def cmd_ping(req):
    return {'ok': True, 'ts': int(time.time() * 1000), 'screen': _screen_rect()}


class _PROCESSENTRY32W(ctypes.Structure):
    _fields_ = [
        ('dwSize', wintypes.DWORD), ('cntUsage', wintypes.DWORD), ('th32ProcessID', wintypes.DWORD),
        ('th32DefaultHeapID', ctypes.c_size_t), ('th32ModuleID', wintypes.DWORD), ('cntThreads', wintypes.DWORD),
        ('th32ParentProcessID', wintypes.DWORD), ('pcPriClassBase', wintypes.LONG), ('dwFlags', wintypes.DWORD),
        ('szExeFile', wintypes.WCHAR * 260),
    ]


def _logonui_running():
    try:
        k32.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
        k32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
        k32.Process32FirstW.argtypes = [wintypes.HANDLE, ctypes.POINTER(_PROCESSENTRY32W)]
        k32.Process32FirstW.restype = wintypes.BOOL
        k32.Process32NextW.argtypes = [wintypes.HANDLE, ctypes.POINTER(_PROCESSENTRY32W)]
        k32.Process32NextW.restype = wintypes.BOOL
        k32.CloseHandle.argtypes = [wintypes.HANDLE]
        h = k32.CreateToolhelp32Snapshot(0x00000002, 0)
        if not h or h == wintypes.HANDLE(-1).value:
            return False
        try:
            ent = _PROCESSENTRY32W()
            ent.dwSize = ctypes.sizeof(_PROCESSENTRY32W)
            ok = k32.Process32FirstW(h, ctypes.byref(ent))
            while ok:
                if str(ent.szExeFile).lower() == 'logonui.exe':
                    return True
                ok = k32.Process32NextW(h, ctypes.byref(ent))
        finally:
            k32.CloseHandle(h)
    except Exception:
        pass
    return False


def _dismiss_lock_overlay():
    # 只有在确实处于锁屏/屏保时才发送空格+回车；不能按 Shift（Win11 锁屏图片不响应 Shift），
    # 也不能在正常桌面误发空格。
    try:
        if not _session_locked():
            return
        if (_input_desktop_name() or '').lower() != 'default':
            return
        if _is_lock_screen_window() or _quns_state() == 1:
            _press_key('Space', [])
            time.sleep(0.35)
            if _is_lock_screen_window():
                _press_key('Enter', [])
                time.sleep(0.35)
    except Exception:
        pass


def _wake_display():
    # 1) 轻微移动鼠标并恢复，重置系统空闲计时
    try:
        user32.mouse_event(0x0001, 1, 0, 0, 0)
        time.sleep(0.03)
        user32.mouse_event(0x0001, -1, 0, 0, 0)
    except Exception:
        pass
    # 2) 通知所有顶层窗口打开显示器（SC_MONITORPOWER = -1）
    try:
        user32.SendMessageTimeoutW(0xFFFF, 0x0112, 0xF170, -1, 0x0002, 300, None)
    except Exception:
        pass


def cmd_wake(req):
    hold = bool(req.get('hold'))
    try:
        if hold:
            # 远程会话进行中：持续要求显示器与系统保持唤醒（进程退出后自动解除）
            k32.SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED)
        else:
            # 单次唤醒：重置空闲计时并点亮显示器
            k32.SetThreadExecutionState(ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED)
    except Exception:
        pass
    _wake_display()
    _wake_display()
    if not hold:
        _dismiss_lock_overlay()
    state = _lock_state()
    return {'ok': True, 'hold': hold, 'screen': _screen_rect(), 'locked': state == 'locked', 'desktop': state, 'ts': int(time.time() * 1000)}


class _BMIH(ctypes.Structure):
    _fields_ = [
        ('biSize', wintypes.DWORD), ('biWidth', wintypes.LONG), ('biHeight', wintypes.LONG),
        ('biPlanes', wintypes.WORD), ('biBitCount', wintypes.WORD), ('biCompression', wintypes.DWORD),
        ('biSizeImage', wintypes.DWORD), ('biXPelsPerMeter', wintypes.LONG), ('biYPelsPerMeter', wintypes.LONG),
        ('biClrUsed', wintypes.DWORD), ('biClrImportant', wintypes.DWORD),
    ]


class _GdiGrabber:
    """常驻 GDI 抓屏器：复用内存 DC 和 DIB，按横向条带 BitBlt，避开整屏单次拷贝的卡顿。"""
    def __init__(self):
        self.sdc = None
        self.mdc = None
        self.hbmp = None
        self.old = None
        self.mv = None
        self.size = None

    def close(self):
        try:
            if self.mdc and self.old:
                gdi32.SelectObject(self.mdc, self.old)
        except Exception:
            pass
        try:
            if self.mdc and self.hbmp:
                gdi32.DeleteObject(self.hbmp)
        except Exception:
            pass
        try:
            if self.mdc:
                gdi32.DeleteDC(self.mdc)
        except Exception:
            pass
        try:
            if self.sdc:
                user32.ReleaseDC(0, self.sdc)
        except Exception:
            pass
        self.__init__()

    def ensure(self, vx, vy, vw, vh):
        if self.size == (vx, vy, vw, vh) and self.mdc:
            return
        self.close()
        user32.GetDC.argtypes = [wintypes.HWND]
        user32.GetDC.restype = wintypes.HDC
        user32.ReleaseDC.argtypes = [wintypes.HWND, wintypes.HDC]
        gdi32.CreateCompatibleDC.argtypes = [wintypes.HDC]
        gdi32.CreateCompatibleDC.restype = wintypes.HDC
        gdi32.CreateDIBSection.argtypes = [wintypes.HDC, ctypes.c_void_p, wintypes.UINT,
                                           ctypes.POINTER(ctypes.c_void_p), wintypes.HANDLE, wintypes.DWORD]
        gdi32.CreateDIBSection.restype = wintypes.HBITMAP
        gdi32.SelectObject.argtypes = [wintypes.HDC, wintypes.HGDIOBJ]
        gdi32.SelectObject.restype = wintypes.HGDIOBJ
        gdi32.BitBlt.argtypes = [wintypes.HDC, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int,
                                 wintypes.HDC, ctypes.c_int, ctypes.c_int, wintypes.DWORD]
        gdi32.BitBlt.restype = wintypes.BOOL
        gdi32.DeleteObject.argtypes = [wintypes.HGDIOBJ]
        gdi32.DeleteDC.argtypes = [wintypes.HDC]
        self.sdc = user32.GetDC(0)
        if not self.sdc:
            raise RuntimeError('无法获取屏幕设备上下文')
        self.mdc = gdi32.CreateCompatibleDC(self.sdc)
        bmi = _BMIH()
        bmi.biSize = ctypes.sizeof(_BMIH)
        bmi.biWidth = vw
        bmi.biHeight = -vh
        bmi.biPlanes = 1
        bmi.biBitCount = 32
        bmi.biCompression = 0
        bits = ctypes.c_void_p()
        self.hbmp = gdi32.CreateDIBSection(self.mdc, ctypes.byref(bmi), 0, ctypes.byref(bits), None, 0)
        if not self.hbmp or not bits.value:
            raise RuntimeError('无法创建屏幕抓取位图')
        self.old = gdi32.SelectObject(self.mdc, self.hbmp)
        arr = (ctypes.c_ubyte * (vw * vh * 4)).from_address(bits.value)
        self.mv = memoryview(arr)
        self.size = (vx, vy, vw, vh)

    def grab(self):
        vx, vy, vw, vh = _screen_rect()
        self.ensure(vx, vy, vw, vh)
        # 实测整屏单次 BitBlt 约 250ms，按约半屏高的横条拷贝只需约 40-70ms
        strip = max(1, min(540, vh if vh < 540 else (vh + 1) // 2))
        y = 0
        while y < vh:
            h = min(strip, vh - y)
            gdi32.BitBlt(self.mdc, 0, y, vw, h, self.sdc, vx, vy + y, 0x00CC0020)
            y += h
        return Image.frombuffer('RGB', (vw, vh), self.mv, 'raw', 'BGRX', 0, 1)


_GRABBER = _GdiGrabber()


def cmd_frame(req):
    if ImageGrab is None:
        raise RuntimeError('当前进程为输入专用，不能抓屏')
    started = time.time()
    w = int(req.get('w') or 960)
    w = max(480, min(1920, w))
    q = int(req.get('q') or 55)
    q = max(25, min(90, q))
    vx, vy, vw, vh = _screen_rect()
    im = None
    try:
        im = _GRABBER.grab()
    except Exception:
        try:
            im = ImageGrab.grab(all_screens=True)
        except Exception:
            try:
                im = ImageGrab.grab()
            except Exception as exc:
                raise RuntimeError('抓屏失败：' + str(exc))
    if im is None:
        raise RuntimeError('抓屏无结果')
    if im.mode != 'RGB':
        im = im.convert('RGB')
    orig_w, orig_h = im.size
    if orig_w > w:
        nh = max(1, int(round(orig_h * w / float(orig_w))))
        im = im.resize((w, nh), resample=1)  # BILINEAR，速度快
    os.makedirs(OUT_DIR, exist_ok=True)
    tmp = os.path.join(OUT_DIR, 'frame.%d.tmp.jpg' % os.getpid())
    final = os.path.join(OUT_DIR, 'frame.jpg')
    sub = 0 if q >= 78 else 2
    im.save(tmp, 'JPEG', quality=q, optimize=False, subsampling=sub)
    os.replace(tmp, final)
    return {
        'ok': True,
        'w': im.size[0],
        'h': im.size[1],
        'vw': vw,
        'vh': vh,
        'vx': vx,
        'vy': vy,
        'bytes': os.path.getsize(final),
        'ms': int((time.time() - started) * 1000),
        'ts': int(time.time() * 1000),
        'locked': _lock_state() == 'locked',
    }


def _try_inject_password(password):
    # 尝试把当前线程切到锁屏输入桌面，发送 回车 -> 密码 -> 回车
    k32.GetCurrentThreadId.restype = wintypes.DWORD
    user32.GetThreadDesktop.argtypes = [wintypes.DWORD]
    user32.GetThreadDesktop.restype = wintypes.HANDLE
    user32.SetThreadDesktop.argtypes = [wintypes.HANDLE]
    user32.SetThreadDesktop.restype = wintypes.BOOL
    user32.OpenInputDesktop.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    user32.OpenInputDesktop.restype = wintypes.HANDLE
    user32.CloseDesktop.argtypes = [wintypes.HANDLE]
    old_h = user32.GetThreadDesktop(k32.GetCurrentThreadId())
    h = user32.OpenInputDesktop(0, False, 0x0001 | 0x0002 | 0x0080 | 0x0100)
    if not h:
        return False, 'Windows 拒绝普通程序访问锁屏安全桌面'
    ok = user32.SetThreadDesktop(h)
    if not ok:
        try:
            user32.CloseDesktop(h)
        except Exception:
            pass
        return False, '切换锁屏安全桌面失败'
    try:
        _press_key('Enter', [])
        time.sleep(0.45)
        _type_text(password)
        time.sleep(0.15)
        _press_key('Enter', [])
        time.sleep(1.1)
    finally:
        try:
            if old_h:
                user32.SetThreadDesktop(old_h)
        except Exception:
            pass
        try:
            user32.CloseDesktop(h)
        except Exception:
            pass
    return True, ''


def _type_password_here(password):
    _type_text(password)
    time.sleep(0.16)
    _press_key('Enter', [])


def cmd_unlock(req):
    password = str(req.get('password') or '')
    if not password or len(password) > 128:
        raise ValueError('密码无效')
    try:
        k32.SetThreadExecutionState(ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED)
    except Exception:
        pass
    _wake_display()
    state = _lock_state()
    if state == 'unlocked' and not _session_locked():
        return {'ok': True, 'locked': False, 'unlocked': True, 'desktop': 'unlocked', 'was_locked': False, 'message': '电脑已解锁'}
    # 处在锁屏图片或屏保：先用空格/回车呼出登录界面
    if _is_lock_screen_window() or _quns_state() == 1:
        _dismiss_lock_overlay()
        time.sleep(0.9)
        state = _lock_state()
        if state == 'unlocked' and not _session_locked():
            return {'ok': True, 'locked': False, 'unlocked': True, 'desktop': 'unlocked', 'was_locked': True, 'message': '电脑已解锁'}
    desk = (_input_desktop_name() or '').lower()
    if desk == 'default':
        # 登录界面如果还在默认桌面，普通进程可以直接输入密码
        _type_password_here(password)
        time.sleep(1.1)
        state = _lock_state()
        if state == 'unlocked' and not _session_locked():
            return {'ok': True, 'locked': False, 'unlocked': True, 'desktop': 'unlocked', 'was_locked': True, 'message': '电脑已解锁'}
        # 可能只是密码错误，或登录界面其实是 PIN；交给系统助手再试一次也无意义，直接返回失败
        if _quns_state() != 1 and not _session_locked():
            return {'ok': True, 'locked': False, 'unlocked': True, 'desktop': 'unlocked', 'was_locked': True, 'message': '电脑已解锁'}
        return {'ok': False, 'locked': True, 'unlocked': False, 'desktop': 'locked',
                'error': '密码未能解锁电脑：密码不正确，或电脑使用 PIN/Windows Hello 登录', 'need_system_helper': False}
    # 安全桌面（Winlogon）：普通进程不能输入，转交 SYSTEM 解锁助手
    return {'ok': True, 'locked': True, 'unlocked': False, 'desktop': 'secure',
            'error': 'Windows 登录安全桌面已启动', 'need_system_helper': True}


def cmd_input(req):
    act = str(req.get('action') or '').lower()
    if act == 'move':
        x, y = _move_to(req.get('nx'), req.get('ny'))
        return {'ok': True, 'action': 'move', 'x': x, 'y': y}
    if act in ('click', 'down', 'up', 'wheel'):
        if act != 'wheel' or (req.get('nx') is not None and req.get('ny') is not None):
            if req.get('nx') is not None or req.get('ny') is not None:
                _move_to(req.get('nx'), req.get('ny'))
        if act == 'wheel':
            try:
                delta = int(req.get('delta') or 0)
            except Exception:
                raise ValueError('滚轮参数无效')
            delta = max(-2400, min(2400, delta))
            if delta:
                _mouse_event(MOUSEEVENTF_WHEEL, delta)
            return {'ok': True, 'action': 'wheel', 'delta': delta}
        button = str(req.get('button') or 'left').lower()
        if button not in MOUSE_FLAGS:
            raise ValueError('鼠标按键无效')
        down, up = MOUSE_FLAGS[button]
        if act == 'down':
            _mouse_event(down)
        elif act == 'up':
            _mouse_event(up)
        else:
            try:
                count = max(1, min(3, int(req.get('count') or 1)))
            except Exception:
                count = 1
            for _ in range(count):
                _mouse_event(down)
                time.sleep(0.012)
                _mouse_event(up)
                if count > 1:
                    time.sleep(0.045)
        return {'ok': True, 'action': act, 'button': button}
    if act == 'key':
        mods = req.get('mods') or []
        if isinstance(mods, str):
            mods = [mods]
        if not isinstance(mods, list):
            raise ValueError('组合键参数无效')
        _press_key(req.get('key'), mods)
        return {'ok': True, 'action': 'key', 'key': str(req.get('key') or '')[:24]}
    if act == 'text':
        _type_text(req.get('text'))
        return {'ok': True, 'action': 'text', 'len': len(str(req.get('text') or ''))}
    raise ValueError('不支持的操作：' + act[:24])


def cmd_verifypass(req):
    # 电脑本来就没锁屏时，用 Windows 登录校验确认手机输入的密码确实正确，再授予远程控制权限
    password = str(req.get('password') or '')
    if not password or len(password) > 128:
        return {'ok': True, 'valid': False, 'error': '密码为空或过长'}
    try:
        adv = ctypes.windll.advapi32
        adv.LogonUserW.argtypes = [wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.LPCWSTR,
                                   wintypes.DWORD, wintypes.DWORD, ctypes.POINTER(wintypes.HANDLE)]
        adv.LogonUserW.restype = wintypes.BOOL
        user = os.environ.get('USERNAME', '')
        domain = os.environ.get('USERDOMAIN', '')
        h = wintypes.HANDLE()
        ok = adv.LogonUserW(user, domain, password, 2, 0, ctypes.byref(h))
        if ok:
            try:
                k32.CloseHandle(h)
            except Exception:
                pass
            return {'ok': True, 'valid': True}
        err = ctypes.get_last_error()
        return {'ok': True, 'valid': False, 'error': '密码不正确（系统错误 %s）' % err}
    except Exception as exc:
        return {'ok': True, 'valid': False, 'error': '无法校验密码：' + str(exc)}


def _monitor_set_power(on):
    """通过 DDC/CI（VCP 0xD6）直接关闭/打开显示器电源；不改变 Windows 桌面会话，GDI 抓屏仍然可用。"""
    handles = []
    dxva2 = None
    try:
        dxva2 = ctypes.windll.dxva2
        class _PM(ctypes.Structure):
            _fields_ = [('hPhysicalMonitor', wintypes.HANDLE),
                        ('szPhysicalMonitorDescription', wintypes.WCHAR * 128)]
        user32.MonitorFromPoint.argtypes = [wintypes.POINT, wintypes.DWORD]
        user32.MonitorFromPoint.restype = wintypes.HMONITOR
        dxva2.GetNumberOfPhysicalMonitorsFromHMONITOR.argtypes = [wintypes.HMONITOR, ctypes.POINTER(wintypes.DWORD)]
        dxva2.GetPhysicalMonitorsFromHMONITOR.argtypes = [wintypes.HMONITOR, wintypes.DWORD, ctypes.POINTER(_PM)]
        dxva2.SetVCPFeature.argtypes = [wintypes.HANDLE, wintypes.DWORD, wintypes.DWORD]
        dxva2.DestroyPhysicalMonitor.argtypes = [wintypes.HANDLE]
        hmon = user32.MonitorFromPoint(wintypes.POINT(0, 0), 1)
        n = wintypes.DWORD()
        if not hmon or not dxva2.GetNumberOfPhysicalMonitorsFromHMONITOR(hmon, ctypes.byref(n)) or n.value <= 0:
            return {'ok': False, 'monitors': 0, 'power': 'on' if on else 'off', 'error': '未找到物理显示器'}
        arr = (_PM * n.value)()
        if not dxva2.GetPhysicalMonitorsFromHMONITOR(hmon, n, arr):
            return {'ok': False, 'monitors': 0, 'power': 'on' if on else 'off', 'error': '无法获取显示器句柄'}
        handles = [arr[i].hPhysicalMonitor for i in range(n.value)]
        ok = 0
        for h in handles:
            try:
                if dxva2.SetVCPFeature(h, 0xD6, 1 if on else 4):
                    ok += 1
            except Exception:
                pass
        return {'ok': ok > 0, 'monitors': ok, 'power': 'on' if on else 'off'}
    except Exception as exc:
        return {'ok': False, 'monitors': 0, 'power': 'on' if on else 'off', 'error': str(exc)[:160]}
    finally:
        if dxva2 is not None:
            for h in handles:
                try:
                    dxva2.DestroyPhysicalMonitor(h)
                except Exception:
                    pass


def cmd_screenoff(req):
    # 远程控制期间：系统保持唤醒，但显示器走 DDC/CI 断电（GDI 抓屏仍可用，锁屏状态不变）
    on = bool(req.get('on'))
    try:
        k32.SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED | (ES_DISPLAY_REQUIRED if on else 0))
    except Exception:
        pass
    res = _monitor_set_power(on)
    res['ddc'] = bool(res.get('ok'))
    res['ts'] = int(time.time() * 1000)
    return res


def cmd_lockstate(req):
    st = _lock_state()
    cls, title = _foreground_info()
    return {'ok': True, 'locked': st == 'locked', 'desktop': st,
            'sessionLocked': _session_locked(), 'quns': _quns_state(),
            'foreground': cls + '|' + title[:80], 'ts': int(time.time() * 1000)}


HANDLERS = {
    'ping': cmd_ping,
    'frame': cmd_frame,
    'input': cmd_input,
    'wake': cmd_wake,
    'screenoff': cmd_screenoff,
    'unlock': cmd_unlock,
    'verifypass': cmd_verifypass,
    'lockstate': cmd_lockstate,
}


def main():
    global OUT_DIR
    args = sys.argv[1:]
    if '--monitor' in args:
        idx = args.index('--monitor')
        want = (args[idx + 1] if idx + 1 < len(args) else 'off').lower()
        res = cmd_screenoff({'on': want == 'on'})
        if '--lock' in args:
            try:
                k32.SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED)
            except Exception:
                pass
            try:
                time.sleep(0.18)
                res['locked'] = bool(user32.LockWorkStation())
            except Exception as exc:
                res['locked'] = False
                res['lock_error'] = str(exc)[:160]
        print(json.dumps(res, ensure_ascii=False), flush=True)
        return
    for i, a in enumerate(args):
        if a == '--out' and i + 1 < len(args):
            OUT_DIR = os.path.abspath(args[i + 1])
    os.makedirs(OUT_DIR, exist_ok=True)
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req = {}
        try:
            req = json.loads(line)
            rid = req.get('id')
            cmd = str(req.get('cmd') or '').lower()
            fn = HANDLERS.get(cmd)
            if fn is None:
                raise ValueError('未知命令：' + cmd[:20])
            out = fn(req)
            out['id'] = rid
            print(json.dumps(out, ensure_ascii=False), flush=True)
        except Exception as exc:
            print(json.dumps({'id': req.get('id') if isinstance(req, dict) else None, 'ok': False, 'error': str(exc)[:300]}, ensure_ascii=False), flush=True)


if __name__ == '__main__':
    main()
