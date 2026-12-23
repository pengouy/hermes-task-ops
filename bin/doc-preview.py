#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Hermes助手 · 办公文档预览组件

命令：
  doc-preview.py info <pdf>
  doc-preview.py page <pdf> <page_index> <out_jpg> <width>
  doc-preview.py convert <ext> <src> <dst_pdf>

Office 文档通过本机 WPS COM 转成 PDF（无需人工操作），再交给 PyMuPDF 渲染页面图片。
"""
import sys, os, json, time


def cmd_info(pdf):
    import pymupdf as fitz
    doc = fitz.open(pdf)
    try:
        meta = doc.metadata or {}
        print(json.dumps({
            'ok': True, 'pages': int(doc.page_count),
            'title': meta.get('title') or '',
            'width': float(doc[0].rect.width) if doc.page_count else 0,
            'height': float(doc[0].rect.height) if doc.page_count else 0,
        }, ensure_ascii=False))
    finally:
        doc.close()


def cmd_page(pdf, page_no, out_path, width):
    import pymupdf as fitz
    page_no = int(page_no)
    width = max(480, min(1600, int(width)))
    doc = fitz.open(pdf)
    try:
        if page_no < 0 or page_no >= doc.page_count:
            raise ValueError('页码超出范围')
        page = doc.load_page(page_no)
        rect = page.rect
        zoom = float(width) / max(1.0, float(rect.width))
        pix = page.get_pixmap(matrix=fitz.Matrix(zoom, zoom), alpha=False)
        tmp = out_path + '.tmp'
        data = pix.tobytes('jpeg', jpg_quality=82)
        with open(tmp, 'wb') as f:
            f.write(data)
        os.replace(tmp, out_path)
        print(json.dumps({'ok': True, 'page': page_no, 'width': pix.width, 'height': pix.height, 'bytes': len(data)}))
    finally:
        doc.close()


def _wps_word(src, dst):
    import win32com.client as w
    app = w.DispatchEx('KWPS.Application')
    try:
        try: app.Visible = False
        except Exception: pass
        try: app.DisplayAlerts = 0
        except Exception: pass
        doc = app.Documents.Open(os.path.abspath(src), False, True)
        try:
            doc.ExportAsFixedFormat(os.path.abspath(dst), 17)
        except Exception:
            doc.SaveAs2(os.path.abspath(dst), 17)
        doc.Close(False)
    finally:
        try: app.Quit()
        except Exception: pass


def _wps_excel(src, dst):
    import win32com.client as w
    app = w.DispatchEx('KET.Application')
    try:
        try: app.Visible = False
        except Exception: pass
        try: app.DisplayAlerts = False
        except Exception: pass
        wb = app.Workbooks.Open(os.path.abspath(src), ReadOnly=True)
        try:
            wb.ExportAsFixedFormat(0, os.path.abspath(dst))
        except Exception:
            wb.SaveAs(os.path.abspath(dst), 57)
        wb.Close(False)
    finally:
        try: app.Quit()
        except Exception: pass


def _wps_ppt(src, dst):
    import win32com.client as w
    app = w.DispatchEx('KWPP.Application')
    try:
        try: app.Visible = False
        except Exception: pass
        prs = app.Presentations.Open(os.path.abspath(src), True, False, False)
        try:
            prs.SaveAs(os.path.abspath(dst), 32)
        except Exception:
            prs.ExportAsFixedFormat(os.path.abspath(dst), 2)
        prs.Close()
    finally:
        try: app.Quit()
        except Exception: pass


def cmd_convert(ext, src, dst):
    ext = str(ext or '').lower().lstrip('.')
    if not os.path.exists(src):
        raise FileNotFoundError('源文件不存在')
    t0 = time.time()
    if ext in ('doc', 'docx', 'rtf', 'wps'):
        _wps_word(src, dst)
    elif ext in ('xls', 'xlsx', 'et'):
        _wps_excel(src, dst)
    elif ext in ('ppt', 'pptx', 'dps'):
        _wps_ppt(src, dst)
    else:
        raise ValueError('不支持的文档格式：' + ext)
    if not os.path.exists(dst) or os.path.getsize(dst) < 64:
        raise RuntimeError('转换没有生成 PDF')
    print(json.dumps({'ok': True, 'bytes': os.path.getsize(dst), 'seconds': round(time.time() - t0, 2)}))


def main():
    try:
        if len(sys.argv) < 3:
            raise ValueError('参数不足')
        cmd = sys.argv[1]
        if cmd == 'info':
            cmd_info(sys.argv[2])
        elif cmd == 'page':
            cmd_page(sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5])
        elif cmd == 'convert':
            cmd_convert(sys.argv[2], sys.argv[3], sys.argv[4])
        else:
            raise ValueError('未知命令：' + cmd)
    except Exception as exc:
        print(json.dumps({'ok': False, 'error': str(exc)[:400]}, ensure_ascii=False))
        sys.exit(2)


if __name__ == '__main__':
    main()
