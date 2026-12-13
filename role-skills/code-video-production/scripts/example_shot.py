#!/usr/bin/env python3
"""Deterministic example shot: a red square eases from x=20 to x=140 over 24 frames at 30000/1001 fps.

  example_shot.py OUT_DIR     OUT_DIR must not exist; it receives frames/frame_000000.png ... and shot.mp4

Frames are drawn in pure Python from the frame number alone, encoded with ffmpeg (libx264), then decoded
again to check the frame count and the square's position in the first, middle and last frame.
Exits 1 if a check fails. Standard library only.
"""
import os, subprocess, struct, sys, zlib

W, H, SIZE, FRAMES, FPS = 320, 180, 24, 24, '30000/1001'
X0, X1 = 20, 140


def square_x(n):
    """Left edge of the square in frame n: ease-out cubic from X0 to X1."""
    u = n / (FRAMES - 1)
    return X0 + round((X1 - X0) * (1 - (1 - u) ** 3))


def render(n):
    """RGB rows for frame n: dark vertical gradient with the red square."""
    x, y = square_x(n), (H - SIZE) // 2
    rows = []
    for j in range(H):
        row = bytearray()
        for i in range(W):
            row += bytes((255, 0, 0)) if x <= i < x + SIZE and y <= j < y + SIZE else bytes((20, 20, 40 + j // 3))
        rows.append(bytes(row))
    return rows


def png(rows):
    def chunk(kind, data):
        body = kind + data
        return struct.pack('>I', len(data)) + body + struct.pack('>I', zlib.crc32(body))
    raw = b''.join(b'\x00' + row for row in rows)
    return b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', W, H, 8, 2, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(raw)) + chunk(b'IEND', b'')


def decoded_square_center(video, n):
    """Mean column of strongly red pixels in decoded frame n."""
    raw = subprocess.run(['ffmpeg', '-v', 'error', '-nostdin', '-i', video, '-vf', f'select=eq(n\\,{n})', '-frames:v', '1',
                          '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], capture_output=True, check=True).stdout
    columns = [i % W for i in range(W * H) if raw[3 * i] > 200 and raw[3 * i + 1] < 90 and raw[3 * i + 2] < 90]
    return sum(columns) / len(columns) if columns else None


def main(out):
    os.mkdir(out)  # refuses an existing folder, so earlier frames are never mixed in
    os.mkdir(os.path.join(out, 'frames'))
    for n in range(FRAMES):
        with open(os.path.join(out, 'frames', f'frame_{n:06d}.png'), 'xb') as fh:
            fh.write(png(render(n)))
    subprocess.run(['ffmpeg', '-v', 'error', '-nostdin', '-n', '-framerate', FPS, '-i', 'frames/frame_%06d.png', '-c:v', 'libx264',
                    '-pix_fmt', 'yuv420p', 'shot.mp4'], cwd=out, check=True)
    video = os.path.join(out, 'shot.mp4')
    counted = subprocess.run(['ffprobe', '-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_frames',
                              '-of', 'csv=p=0', video], capture_output=True, text=True, check=True).stdout.strip()
    ok = counted == str(FRAMES)
    print(f'frames: {counted} (expected {FRAMES}) {"ok" if ok else "FAIL"}')
    for n in (0, FRAMES // 2, FRAMES - 1):
        center, expected = decoded_square_center(video, n), square_x(n) + (SIZE - 1) / 2
        good = center is not None and abs(center - expected) <= 2
        ok = ok and good
        print(f'frame {n}: square centre {center} (expected {expected}) {"ok" if good else "FAIL"}')
    return 0 if ok else 1


if __name__ == '__main__':
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    sys.exit(main(sys.argv[1]))
