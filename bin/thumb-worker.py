#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""按行接收 JSON 请求，用 Pillow 生成缩略图并把结果写回 JSON 行。
请求：{"src": 原图绝对路径, "dst": 输出 jpg 绝对路径, "w": 目标宽度, "q": 质量}
响应：{"ok": true} 或 {"ok": false, "error": "..."}
"""
import sys
import os
import json

try:
    from PIL import Image, ImageOps
except Exception as e:  # 没有安装 Pillow 时直接报错退出，由 Node 端回退原图
    sys.stderr.write("PIL unavailable: %s\n" % e)
    sys.exit(2)

try:
    RESAMPLE = Image.Resampling.LANCZOS
except Exception:
    RESAMPLE = Image.LANCZOS


def make_thumb(req):
    src = req.get("src")
    dst = req.get("dst")
    w = int(req.get("w") or 360)
    q = int(req.get("q") or 78)
    if not src or not dst:
        return {"ok": False, "error": "missing src/dst"}
    w = max(64, min(1600, w))
    im = Image.open(src)
    try:
        im = ImageOps.exif_transpose(im)
    except Exception:
        pass
    if getattr(im, "is_animated", False):
        try:
            im.seek(0)
        except Exception:
            pass
    has_alpha = im.mode in ("RGBA", "LA") or (im.mode == "P" and "transparency" in im.info)
    if has_alpha:
        im = im.convert("RGBA")
        bg = Image.new("RGB", im.size, (255, 255, 255))
        bg.paste(im, mask=im.split()[-1])
        im = bg
    else:
        im = im.convert("RGB")
    im.thumbnail((w, w * 4), RESAMPLE)
    part = dst + ".part"
    im.save(part, "JPEG", quality=q, optimize=True)
    try:
        os.replace(part, dst)
    except Exception:
        try:
            os.remove(dst)
        except Exception:
            pass
        os.replace(part, dst)
    return {"ok": True}


def main():
    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            res = make_thumb(req)
        except Exception as e:
            res = {"ok": False, "error": str(e)}
        sys.stdout.write(json.dumps(res, ensure_ascii=False) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
