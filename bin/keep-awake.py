#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
保持系统不进入睡眠（只阻止系统休眠，不阻止显示器熄屏），让熄屏时手机仍能连上电脑并唤醒屏幕。
通过标准输入与 Node 服务相连：父进程退出后管道关闭，本进程随之退出并恢复默认电源状态。
"""
import sys
import ctypes

k32 = ctypes.windll.kernel32
ES_CONTINUOUS = 0x80000000
ES_SYSTEM_REQUIRED = 0x00000001


def set_awake(on):
    try:
        k32.SetThreadExecutionState(ES_CONTINUOUS | (ES_SYSTEM_REQUIRED if on else 0))
    except Exception:
        pass


def main():
    set_awake(True)
    try:
        print('keep-awake on', flush=True)
    except Exception:
        pass
    try:
        for line in sys.stdin:
            if line.strip().lower() == 'quit':
                break
    except Exception:
        pass
    finally:
        set_awake(False)


if __name__ == '__main__':
    main()
