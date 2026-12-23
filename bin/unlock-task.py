#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Hermes助手 · 锁屏解锁系统助手（以 SYSTEM 权限运行，监听同目录 req.json 并在当前登录会话的锁屏桌面输入密码）"""
import os, sys, json, time, ctypes, subprocess
from ctypes import wintypes

BASE = os.path.dirname(os.path.abspath(__file__))
REQ = os.path.join(BASE, 'req.json')
RES = os.path.join(BASE, 'res.json')
CHILD_REQ = os.path.join(BASE, 'child-req.json')
CHILD_RES = os.path.join(BASE, 'child-res.json')
LOG = os.path.join(BASE, 'helper.log')
PYTHONW = r'C:\Python314\pythonw.exe'
CHILD = os.path.join(BASE, 'unlock-child.py')

k32 = ctypes.windll.kernel32
adv = ctypes.windll.advapi32

k32.WTSGetActiveConsoleSessionId.restype = wintypes.DWORD
k32.GetCurrentProcess.restype = wintypes.HANDLE
adv.OpenProcessToken.argtypes = [wintypes.HANDLE, wintypes.DWORD, ctypes.POINTER(wintypes.HANDLE)]
adv.OpenProcessToken.restype = wintypes.BOOL
adv.DuplicateTokenEx.argtypes = [wintypes.HANDLE, wintypes.DWORD, ctypes.c_void_p, ctypes.c_int,
                                 ctypes.c_int, ctypes.POINTER(wintypes.HANDLE)]
adv.DuplicateTokenEx.restype = wintypes.BOOL
adv.SetTokenInformation.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
adv.SetTokenInformation.restype = wintypes.BOOL


class STARTUPINFOW(ctypes.Structure):
    _fields_ = [('cb', wintypes.DWORD), ('lpReserved', wintypes.LPWSTR), ('lpDesktop', wintypes.LPWSTR),
                ('lpTitle', wintypes.LPWSTR), ('dwX', wintypes.DWORD), ('dwY', wintypes.DWORD),
                ('dwXSize', wintypes.DWORD), ('dwYSize', wintypes.DWORD), ('dwXCountChars', wintypes.DWORD),
                ('dwYCountChars', wintypes.DWORD), ('dwFillAttribute', wintypes.DWORD), ('dwFlags', wintypes.DWORD),
                ('wShowWindow', wintypes.WORD), ('cbReserved2', wintypes.WORD), ('lpReserved2', ctypes.c_void_p),
                ('hStdInput', wintypes.HANDLE), ('hStdOutput', wintypes.HANDLE), ('hStdError', wintypes.HANDLE)]


class PROCESS_INFORMATION(ctypes.Structure):
    _fields_ = [('hProcess', wintypes.HANDLE), ('hThread', wintypes.HANDLE),
                ('dwProcessId', wintypes.DWORD), ('dwThreadId', wintypes.DWORD)]


adv.CreateProcessAsUserW.argtypes = [wintypes.HANDLE, wintypes.LPCWSTR, wintypes.LPWSTR, ctypes.c_void_p,
                                     ctypes.c_void_p, wintypes.BOOL, wintypes.DWORD, ctypes.c_void_p,
                                     wintypes.LPCWSTR, ctypes.POINTER(STARTUPINFOW), ctypes.POINTER(PROCESS_INFORMATION)]
adv.CreateProcessAsUserW.restype = wintypes.BOOL
k32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
k32.WaitForSingleObject.restype = wintypes.DWORD
k32.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
k32.CloseHandle.argtypes = [wintypes.HANDLE]


def log(msg):
    try:
        if os.path.exists(LOG) and os.path.getsize(LOG) > 200000:
            os.remove(LOG)
        with open(LOG, 'a', encoding='utf-8') as f:
            f.write(time.strftime('%Y-%m-%d %H:%M:%S ') + str(msg) + '\n')
    except Exception:
        pass


def write_atomic(path, obj):
    tmp = path + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(obj, f, ensure_ascii=False)
    os.replace(tmp, path)


def launch_child(desktop_name, out):
    sid = int(k32.WTSGetActiveConsoleSessionId())
    if sid == 0xFFFFFFFF:
        out['error'] = '没有活动的控制台会话'
        return False
    # 用 SYSTEM 自身令牌并切换到控制台会话，才能访问该会话的 WinSta0\Winlogon 桌面
    htok = wintypes.HANDLE()
    TOKEN_ACCESS = 0x0001 | 0x0002 | 0x0008 | 0x0080 | 0x0100
    if not adv.OpenProcessToken(k32.GetCurrentProcess(), TOKEN_ACCESS, ctypes.byref(htok)):
        out['error'] = '无法打开系统令牌（错误 %d）' % ctypes.get_last_error()
        return False
    hdup = wintypes.HANDLE()
    if not adv.DuplicateTokenEx(htok, 0x02000000, None, 2, 1, ctypes.byref(hdup)):
        k32.CloseHandle(htok)
        out['error'] = '复制系统令牌失败（错误 %d）' % ctypes.get_last_error()
        return False
    k32.CloseHandle(htok)
    sess = wintypes.DWORD(sid)
    if not adv.SetTokenInformation(hdup, 12, ctypes.byref(sess), ctypes.sizeof(sess)):
        out['error'] = '设置令牌会话失败（错误 %d）' % ctypes.get_last_error()
        k32.CloseHandle(hdup)
        return False
    cmd = '"%s" -u "%s" "%s" "%s"' % (PYTHONW, CHILD, CHILD_REQ, CHILD_RES)
    cmdbuf = ctypes.create_unicode_buffer(cmd)
    si = STARTUPINFOW()
    si.cb = ctypes.sizeof(STARTUPINFOW)
    si.lpDesktop = desktop_name
    pi = PROCESS_INFORMATION()
    CREATE_NO_WINDOW = 0x08000000
    ok = adv.CreateProcessAsUserW(hdup, None, cmdbuf, None, None, False, CREATE_NO_WINDOW, None,
                                  BASE, ctypes.byref(si), ctypes.byref(pi))
    if not ok:
        out['error'] = '创建会话子进程失败（桌面 %s，错误 %d）' % (desktop_name, ctypes.get_last_error())
        k32.CloseHandle(hdup)
        return False
    wait = k32.WaitForSingleObject(pi.hProcess, 7000)
    code = wintypes.DWORD()
    try:
        k32.GetExitCodeProcess(pi.hProcess, ctypes.byref(code))
    except Exception:
        pass
    try:
        k32.CloseHandle(pi.hThread)
        k32.CloseHandle(pi.hProcess)
    except Exception:
        pass
    k32.CloseHandle(hdup)
    if wait != 0:
        out['error'] = '锁屏输入子进程超时'
        return False
    out['child_exit'] = int(code.value)
    return True


def handle_request(req):
    req_id = str(req.get('id') or '')
    pwd = str(req.get('password') or '')
    if not pwd or len(pwd) > 128:
        return {'id': req_id, 'ok': False, 'unlocked': False, 'locked': True, 'error': '密码无效'}
    log('request id=' + req_id + ' pwdlen=' + str(len(pwd)))
    try:
        os.remove(CHILD_RES)
    except Exception:
        pass
    write_atomic(CHILD_REQ, {'id': req_id, 'password': pwd})
    last = {}
    ok = False
    for desk in ('WinSta0\\Winlogon', 'WinSta0\\Default'):
        last = {}
        if launch_child(desk, last):
            ok = True
            log('child launched on ' + desk + ' exit=' + str(last.get('child_exit')))
            break
        log('launch failed: ' + str(last.get('error')))
    result = {}
    try:
        for _ in range(30):
            if os.path.exists(CHILD_RES):
                with open(CHILD_RES, 'r', encoding='utf-8') as f:
                    result = json.load(f)
                break
            time.sleep(0.1)
    except Exception as exc:
        result = {'ok': False, 'error': '读取子进程结果失败：' + str(exc)}
    if not result:
        result = {'ok': False, 'unlocked': False, 'locked': True,
                  'error': last.get('error') or ('子进程未返回结果' if ok else '无法启动解锁子进程')}
    for p in (CHILD_REQ, CHILD_RES):
        try:
            os.remove(p)
        except Exception:
            pass
    result['id'] = req_id
    log('result ok=%s unlocked=%s error=%s' % (result.get('ok'), result.get('unlocked'), result.get('error')))
    return result


def main():
    log('helper started')
    while True:
        try:
            if os.path.exists(REQ):
                req = None
                try:
                    with open(REQ, 'r', encoding='utf-8') as f:
                        req = json.load(f)
                except Exception:
                    req = None
                try:
                    os.remove(REQ)
                except Exception:
                    pass
                if isinstance(req, dict):
                    try:
                        result = handle_request(req)
                    except Exception as exc:
                        result = {'id': str(req.get('id') or ''), 'ok': False, 'unlocked': False,
                                  'locked': True, 'error': str(exc)[:300]}
                        log('handle error: ' + result['error'])
                    write_atomic(RES, result)
        except Exception as exc:
            log('loop error: ' + str(exc))
        time.sleep(0.25)


if __name__ == '__main__':
    main()
