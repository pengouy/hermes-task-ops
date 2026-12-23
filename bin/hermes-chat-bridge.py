#!/usr/bin/env python3
"""手机看板 ↔ Hermes 对话框桥接。

手机发来的消息由本脚本提交到 Hermes 网关（走本机控制通道签发的会话票据，
与会话窗口共用同一个对话框）。用法：

    python hermes-chat-bridge.py send        # 参数从 stdin 读 JSON：{session_id, text, new}
    python hermes-chat-bridge.py ping        # 探测网关是否可用
    python hermes-chat-bridge.py hide <id>   # 在看板/对话列表里隐藏某个会话

输出：stdout 一行 JSON。ok=false 时 exit 1。
"""
from __future__ import annotations

import asyncio
import json
import os
import sys
import uuid
from pathlib import Path


def _hermes_home() -> Path:
    env = os.environ.get("HERMES_HOME", "").strip()
    if env:
        return Path(env)
    local = os.environ.get("LOCALAPPDATA", "")
    if local:
        cand = Path(local) / "hermes"
        if cand.is_dir():
            return cand
    return Path.home() / ".hermes"


def _bootstrap() -> None:
    home = _hermes_home()
    os.environ["HERMES_HOME"] = str(home)
    root = Path(os.environ.get("HERMES_AGENT_ROOT", "") or (home / "hermes-agent"))
    if root.is_dir() and str(root) not in sys.path:
        sys.path.insert(0, str(root))


def _print(obj: dict, code: int = 0) -> None:
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()
    raise SystemExit(code)


async def _send(params: dict) -> dict:
    from hermes_cli.gateway_client import connect_gateway

    text = str(params.get("text") or "").strip()
    if not text:
        return {"ok": False, "error": "内容为空"}
    sid = str(params.get("session_id") or "").strip()
    want_new = bool(params.get("new")) or not sid
    async with connect_gateway() as client:
        if want_new:
            create = {"source": "gui"}
            cwd = str(params.get("cwd") or "").strip()
            if cwd:
                create["cwd"] = cwd
                create["cwd_explicit"] = True
            project_id = str(params.get("project_id") or "").strip()
            if project_id:
                create["project_id"] = project_id
            title = str(params.get("title") or "").strip()
            if title:
                create["title"] = title
            created = await client.rpc("session.create", **create)
            sid = str(created.get("session_id") or "")
            if not sid:
                return {"ok": False, "error": "新建对话失败"}
        else:
            await client.rpc("session.resume", session_id=sid)
        receipt = await client.rpc("prompt.submit", session_id=sid,
                                   input_id=uuid.uuid4().hex, text=text)
        return {
            "ok": True,
            "session_id": sid,
            "admission_id": (receipt or {}).get("admission_id"),
            "status": (receipt or {}).get("status") or "accepted",
            "queued": (receipt or {}).get("status") == "queued",
        }


async def _rename(params: dict) -> dict:
    from hermes_cli.gateway_client import connect_gateway

    sid = str(params.get("session_id") or "").strip()
    title = str(params.get("title") or "").strip()
    if not sid:
        return {"ok": False, "error": "缺少对话编号"}
    if not title:
        return {"ok": False, "error": "标题不能为空"}
    if len(title) > 80:
        return {"ok": False, "error": "标题太长（最多 80 字）"}
    async with connect_gateway() as client:
        snap = await client.rpc("session.resume", session_id=sid)
        receipt = await client.rpc(
            "session.mutate", session_id=sid, request_id=uuid.uuid4().hex,
            expected_revision=snap.get("revision"), operation="rename",
            payload={"title": title},
        )
        return {"ok": True, "session_id": sid, "title": title, "result": receipt or {}}


async def _branch(params: dict) -> dict:
    from hermes_cli.gateway_client import connect_gateway

    sid = str(params.get("session_id") or "").strip()
    title = str(params.get("title") or "").strip()
    if not sid:
        return {"ok": False, "error": "缺少对话编号"}
    if len(title) > 80:
        return {"ok": False, "error": "标题太长（最多 80 字）"}
    async with connect_gateway() as client:
        snap = await client.rpc("session.resume", session_id=sid)
        payload = {"title": title} if title else {}
        receipt = await client.rpc(
            "session.mutate", session_id=sid, request_id=uuid.uuid4().hex,
            expected_revision=snap.get("revision"),
            expected_generation=snap.get("execution_generation"),
            operation="branch", payload=payload,
        ) or {}
        child = str(receipt.get("branched_session_id") or "")
        if not child:
            return {"ok": False, "error": "分支创建失败：网关没有返回新对话编号"}
        return {"ok": True, "session_id": child, "parent_session_id": sid,
                "title": title, "result": receipt}


async def _ping() -> dict:
    from hermes_cli.gateway_client import connect_gateway

    async with connect_gateway() as client:
        r = await client.rpc("session.list", limit=1)
        n = len((r or {}).get("sessions") or [])
        return {"ok": True, "gateway": True, "sessions": n}


async def _hide(sid: str) -> dict:
    from hermes_cli.gateway_client import connect_gateway

    async with connect_gateway() as client:
        shown = await client.rpc("session.set_hidden", session_id=sid, hidden=True)
        return {"ok": True, "result": shown}


def main() -> None:
    _bootstrap()
    cmd = sys.argv[1] if len(sys.argv) > 1 else "ping"
    try:
        if cmd == "send":
            raw = sys.stdin.read()
            params = json.loads(raw) if raw.strip() else {}
            out = asyncio.run(asyncio.wait_for(_send(params), 45))
        elif cmd == "rename":
            raw = sys.stdin.read()
            params = json.loads(raw) if raw.strip() else {}
            out = asyncio.run(asyncio.wait_for(_rename(params), 30))
        elif cmd == "branch":
            raw = sys.stdin.read()
            params = json.loads(raw) if raw.strip() else {}
            out = asyncio.run(asyncio.wait_for(_branch(params), 30))
        elif cmd == "ping":
            out = asyncio.run(asyncio.wait_for(_ping(), 30))
        elif cmd == "hide" and len(sys.argv) > 2:
            out = asyncio.run(asyncio.wait_for(_hide(sys.argv[2]), 30))
        else:
            out = {"ok": False, "error": f"未知命令：{cmd}"}
    except SystemExit:
        raise
    except Exception as exc:  # noqa: BLE001 - 把异常原样交回 Node 端显示
        out = {"ok": False, "error": f"{type(exc).__name__}: {exc}"}
    _print(out, 0 if out.get("ok") else 1)


if __name__ == "__main__":
    main()
