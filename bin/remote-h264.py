#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""低延迟 H.264 视频流：复用 remote-worker 的 GDI 条带抓屏，把原始画面通过管道喂给 ffmpeg 硬件编码，
分段 MP4 直接写到标准输出，供手机端 MediaSource 播放。"""
import sys, os, time, argparse, subprocess, importlib.util

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

def load_worker():
    path = os.path.join(ROOT, 'bin', 'remote-worker.py')
    spec = importlib.util.spec_from_file_location('hermes_remote_worker', path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--w', type=int, default=1280)
    ap.add_argument('--kbps', type=int, default=500)
    ap.add_argument('--fps', type=int, default=18)
    ap.add_argument('--ffmpeg', default='ffmpeg')
    ap.add_argument('--enc', default='nvenc')
    ap.add_argument('--raw', action='store_true')
    args = ap.parse_args()
    width = max(480, min(1920, args.w))
    kbps = max(80, min(3000, args.kbps))
    fps = max(5, min(20, args.fps))
    worker = load_worker()
    vx, vy, vw, vh = worker._screen_rect()
    w, h = int(vw), int(vh)
    enc = ['-c:v', 'h264_nvenc', '-preset', 'p1', '-tune', 'll', '-zerolatency', '1',
           '-rc', 'cbr', '-profile:v', 'baseline', '-pix_fmt', 'yuv420p',
           '-b:v', str(kbps) + 'k', '-maxrate', str(kbps) + 'k', '-bufsize', str(kbps) + 'k',
           '-g', str(fps), '-bf', '0']
    if args.enc != 'nvenc':
        enc = ['-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency',
               '-profile:v', 'baseline', '-level', '3.1', '-pix_fmt', 'yuv420p',
               '-b:v', str(kbps) + 'k', '-maxrate', str(kbps) + 'k', '-bufsize', str(kbps) + 'k',
               '-g', str(fps), '-keyint_min', str(fps), '-sc_threshold', '0', '-bf', '0']
    cmd = [args.ffmpeg, '-hide_banner', '-loglevel', 'error', '-nostdin',
           '-f', 'rawvideo', '-pix_fmt', 'bgr0', '-s', '%dx%d' % (w, h), '-r', str(fps), '-i', 'pipe:0',
           '-vf', 'scale=%d:-2:flags=fast_bilinear' % width] + enc + [
           '-frag_duration', '120000',
           '-movflags', '+frag_keyframe+empty_moov+default_base_moof+omit_tfhd_offset',
           '-f', 'mp4', 'pipe:1']
    if args.raw:
        cmd = [args.ffmpeg, '-hide_banner', '-loglevel', 'error', '-nostdin',
               '-f', 'rawvideo', '-pix_fmt', 'bgr0', '-s', '%dx%d' % (w, h), '-r', str(fps), '-i', 'pipe:0',
               '-vf', 'scale=%d:-2:flags=fast_bilinear' % width] + enc + ['-f', 'null', '-']
    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=(subprocess.DEVNULL if args.raw else sys.stdout.buffer), stderr=subprocess.DEVNULL)
    grabber = worker._GdiGrabber()
    interval = 1.0 / fps
    next_t = time.perf_counter()
    frames = 0
    try:
        while proc.poll() is None:
            grabber.grab()
            mv = grabber.mv
            try:
                proc.stdin.write(mv)
                proc.stdin.flush()
            except (BrokenPipeError, OSError):
                break
            frames += 1
            next_t += interval
            delay = next_t - time.perf_counter()
            if delay > 0:
                time.sleep(delay)
            elif -delay > interval * 2:
                next_t = time.perf_counter()
    except KeyboardInterrupt:
        pass
    finally:
        try: proc.stdin.close()
        except Exception: pass
        try:
            proc.terminate()
            proc.wait(timeout=1.5)
        except Exception:
            try: proc.kill()
            except Exception: pass

if __name__ == '__main__':
    main()
