"""Hermes 钩子：网关启动时保证看板服务在跑；每次任务开始时确保窗口已经打开。

装到 ~/.hermes/hooks/hermes-taskops/ 后由网关加载（不需要改 config.yaml）。
钩子里的异常一律吞掉，绝不影响 Hermes 主流程；出错写 hook.log。
"""

import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(r"__TASK_OPS_ROOT__")
ENSURE = ROOT / "bin" / "ensure-server.js"
LOG = ROOT / "hook.log"

_last_spawn = 0.0
_SPAWN_GAP = 3.0          # 同一波任务只拉起一次，避免连发多条消息时重复起进程


def _log(msg: str) -> None:
    try:
        with open(LOG, "a", encoding="utf-8") as f:
            f.write(time.strftime("%Y-%m-%d %H:%M:%S ") + msg + "\n")
    except Exception:
        pass


def _node_exe() -> str:
    """网关的 PATH 里通常有 node；没有就找 Hermes 自带的或系统安装的。"""
    found = shutil.which("node")
    if found:
        return found
    candidates = [
        Path(os.environ.get("ProgramFiles", r"C:\Program Files")) / "nodejs" / "node.exe",
        Path.home() / "AppData" / "Local" / "hermes" / "tools",
    ]
    for c in candidates:
        if c.is_file():
            return str(c)
        if c.is_dir():
            for p in sorted(c.glob("node-*/node.exe"), reverse=True):
                return str(p)
    return ""


def handle(event_type, context):
    global _last_spawn
    try:
        if not ENSURE.exists():
            _log(f"{event_type}: 找不到 {ENSURE}，跳过")
            return
        now = time.time()
        if event_type == "agent:start":
            if now - _last_spawn < _SPAWN_GAP:
                return
            _last_spawn = now
            args = ["--open", "--no-focus"]
        else:                      # gateway:startup：只把服务拉起来，等有任务再开窗
            args = []
        node = _node_exe()
        if not node:
            _log(f"{event_type}: 找不到 node.exe，跳过")
            return
        flags = 0
        if os.name == "nt":
            flags = 0x00000008 | 0x00000200        # DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP
        subprocess.Popen(
            [node, str(ENSURE)] + args,
            cwd=str(ROOT),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=flags,
            close_fds=True,
        )
        _log(f"{event_type}: 已拉起 ensure-server {' '.join(args)}".rstrip())
    except Exception as e:         # 钩子永远不能影响 Hermes
        _log(f"{event_type}: 异常 {e!r}")


if __name__ == "__main__":
    handle(sys.argv[1] if len(sys.argv) > 1 else "gateway:startup", {})
