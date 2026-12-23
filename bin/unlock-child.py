#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Hermes助手 · 锁屏解锁子进程（由 SYSTEM 服务在已登录用户会话中启动，负责在 Winlogon 锁屏桌面输入密码）"""
import sys, os, json, time, ctypes, threading
from ctypes import wintypes

user32 = ctypes.windll.user32
k32 = ctypes.windll.kernel32
ULONG_PTR = ctypes.c_size_t
DEBUG_LOG = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'child-debug.log')


def dbg(msg):
    try:
        with open(DEBUG_LOG, 'a', encoding='utf-8') as f:
            f.write(time.strftime('%H:%M:%S ') + str(msg) + '\n')
    except Exception:
        pass


dbg('child start argv=' + repr(sys.argv))


class KEYBDINPUT(ctypes.Structure):
    _fields_ = [('wVk', wintypes.WORD), ('wScan', wintypes.WORD), ('dwFlags', wintypes.DWORD),
                ('time', wintypes.DWORD), ('dwExtraInfo', ULONG_PTR)]


class MOUSEINPUT(ctypes.Structure):
    _fields_ = [('dx', wintypes.LONG), ('dy', wintypes.LONG), ('mouseData', wintypes.DWORD),
                ('dwFlags', wintypes.DWORD), ('time', wintypes.DWORD), ('dwExtraInfo', ULONG_PTR)]


class INPUTUNION(ctypes.Union):
    _fields_ = [('ki', KEYBDINPUT), ('mi', MOUSEINPUT)]


class INPUT(ctypes.Structure):
    _fields_ = [('type', wintypes.DWORD), ('union', INPUTUNION)]


user32.SendInput.argtypes = [wintypes.UINT, ctypes.POINTER(INPUT), ctypes.c_int]
user32.SendInput.restype = wintypes.UINT
user32.OpenInputDesktop.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
user32.OpenInputDesktop.restype = wintypes.HANDLE
user32.CloseDesktop.argtypes = [wintypes.HANDLE]
user32.GetThreadDesktop.argtypes = [wintypes.DWORD]
user32.GetThreadDesktop.restype = wintypes.HANDLE
user32.SetThreadDesktop.argtypes = [wintypes.HANDLE]
user32.SetThreadDesktop.restype = wintypes.BOOL
user32.GetUserObjectInformationW.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD,
                                             ctypes.POINTER(wintypes.DWORD)]
user32.GetUserObjectInformationW.restype = wintypes.BOOL
k32.GetCurrentThreadId.restype = wintypes.DWORD


def _desk_name(h):
    if not h:
        return ''
    buf = ctypes.create_unicode_buffer(128)
    need = wintypes.DWORD()
    try:
        user32.GetUserObjectInformationW(h, 2, buf, 256, ctypes.byref(need))
    except Exception:
        return ''
    return buf.value


def _input_desk_name():
    h = user32.OpenInputDesktop(0, False, 0x0001)
    if not h:
        return ''
    name = _desk_name(h)
    user32.CloseDesktop(h)
    return name


def _thread_desk_name():
    return _desk_name(user32.GetThreadDesktop(k32.GetCurrentThreadId()))


def _send(inp):
    return user32.SendInput(1, ctypes.byref(inp), ctypes.sizeof(INPUT))


def _press_enter():
    for up in (False, True):
        inp = INPUT()
        inp.type = 1
        inp.union.ki = KEYBDINPUT(0x0D, user32.MapVirtualKeyW(0x0D, 0), 0x0002 if up else 0, 0, 0)
        _send(inp)


def _unicode_unit(unit):
    inp = INPUT()
    inp.type = 1
    inp.union.ki = KEYBDINPUT(0, unit & 0xFFFF, 0x0004, 0, 0)
    _send(inp)
    inp2 = INPUT()
    inp2.type = 1
    inp2.union.ki = KEYBDINPUT(0, unit & 0xFFFF, 0x0004 | 0x0002, 0, 0)
    _send(inp2)


def _type_text(text):
    for ch in str(text):
        data = ch.encode('utf-16-le')
        for i in range(0, len(data), 2):
            _unicode_unit(data[i] | (data[i + 1] << 8))
        time.sleep(0.004)


def _wake_display():
    try:
        user32.mouse_event(0x0001, 1, 0, 0, 0)
        time.sleep(0.03)
        user32.mouse_event(0x0001, -1, 0, 0, 0)
    except Exception:
        pass
    try:
        user32.SendMessageTimeoutW(0xFFFF, 0x0112, 0xF170, -1, 0x0002, 300, None)
    except Exception:
        pass


def _write_result(path, obj):
    tmp = path + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(obj, f, ensure_ascii=False)
    os.replace(tmp, path)


def _unlock_worker(password, box):
    h = None
    try:
        if _thread_desk_name().lower() != 'winlogon':
            h = user32.OpenInputDesktop(0, False, 0x0001 | 0x0002 | 0x0080 | 0x0100)
            if not h:
                box['error'] = '无法打开锁屏输入桌面'
                return
            if not user32.SetThreadDesktop(h):
                box['error'] = '无法切换到锁屏输入桌面'
                return
        # 先回车调出登录框，再输入密码并回车
        _press_enter()
        time.sleep(0.55)
        _type_text(password)
        time.sleep(0.18)
        _press_enter()
        time.sleep(1.15)
    finally:
        if h:
            try:
                user32.CloseDesktop(h)
            except Exception:
                pass


def main():
    dbg('main enter')
    if len(sys.argv) < 3:
        return 2
    req_path, res_path = sys.argv[1], sys.argv[2]
    password = ''
    req_id = ''
    try:
        with open(req_path, 'r', encoding='utf-8') as f:
            req = json.load(f)
        password = str(req.get('password') or '')
        req_id = str(req.get('id') or '')
    except Exception as exc:
        dbg('read req failed: ' + repr(exc))
        _write_result(res_path, {'ok': False, 'error': '读取请求失败：' + str(exc)})
        return 2
    try:
        os.remove(req_path)
    except Exception:
        pass
    _wake_display()
    before = _input_desk_name()
    dbg('before=' + repr(before) + ' thread=' + repr(_thread_desk_name()))
    if before and before.lower() == 'default':
        dbg('desktop default -> return unlocked')
        _write_result(res_path, {'id': req_id, 'ok': True, 'unlocked': True, 'locked': False,
                                 'desktop': before, 'message': '电脑未锁屏'})
        return 0
    if _thread_desk_name().lower() != 'winlogon' and before.lower() == 'winlogon':
        # 当前线程还在默认桌面，尝试切到锁屏桌面
        pass
    box = {}
    t = threading.Thread(target=_unlock_worker, args=(password, box))
    t.daemon = True
    t.start()
    t.join(timeout=5.0)
    after = _input_desk_name()
    dbg('after=' + repr(after) + ' box=' + repr(box))
    if after and after.lower() == 'default':
        _write_result(res_path, {'id': req_id, 'ok': True, 'unlocked': True, 'locked': False,
                                 'desktop': after, 'message': '电脑已解锁'})
        return 0
    err = box.get('error') or '密码不正确，或电脑使用 PIN / Windows Hello 登录'
    _write_result(res_path, {'id': req_id, 'ok': False, 'unlocked': False, 'locked': True,
                             'desktop': after or before, 'error': err})
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except Exception as exc:
        import traceback
        dbg('FATAL ' + traceback.format_exc())
        try:
            if len(sys.argv) >= 3:
                _write_result(sys.argv[2], {'ok': False, 'error': str(exc)[:300]})
        except Exception as exc2:
            dbg('write result failed ' + repr(exc2))
        sys.exit(1)
