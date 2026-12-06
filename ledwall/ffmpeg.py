"""本机 ffmpeg / ffprobe 封装：探测固定帧率视频并按 rgb24 原始帧解码。"""

import json
import subprocess


class FFmpegError(RuntimeError):
    pass


def _require_binary(name):
    from shutil import which

    if which(name) is None:
        raise FFmpegError(f"找不到 {name} 可执行文件，请确认它在 PATH 中")


def probe(path):
    """返回视频流信息：宽、高、帧率（分数 -> float）、帧数估计、像素格式。"""
    _require_binary("ffprobe")
    cmd = [
        "ffprobe", "-v", "error",
        "-select_streams", "v:0",
        "-show_entries",
        "stream=width,height,avg_frame_rate,r_frame_rate,nb_frames,pix_fmt,codec_name",
        "-of", "json", path,
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        raise FFmpegError(f"ffprobe 失败：{proc.stderr.strip()}")
    try:
        streams = json.loads(proc.stdout)["streams"]
        if not streams:
            raise FFmpegError("文件中没有视频流")
        st = streams[0]
    except (KeyError, json.JSONDecodeError) as exc:
        raise FFmpegError(f"ffprobe 输出无法解析：{exc}") from exc

    rate = st.get("avg_frame_rate", "0/0")
    num, _, den = rate.partition("/")
    num, den = int(num), int(den or "1")
    if num <= 0 or den <= 0:
        rate = st.get("r_frame_rate", "0/0")
        num, _, den = rate.partition("/")
        num, den = int(num), int(den or "1")
    if num <= 0 or den <= 0:
        raise FFmpegError("无法确定固定帧率（avg_frame_rate / r_frame_rate 均无效）")

    nb_frames = st.get("nb_frames")
    return {
        "width": int(st["width"]),
        "height": int(st["height"]),
        "fps_num": num,
        "fps_den": den,
        "fps": num / den,
        "nb_frames": int(nb_frames) if nb_frames not in (None, "N/A") else None,
        "pix_fmt": st.get("pix_fmt"),
        "codec": st.get("codec_name"),
    }


class RawFrameDecoder:
    """逐帧产出 rgb24 字节块。

    任何异常都带 frame_index（从 0 起，即未能成功取得的那一帧序号），
    调用方据此报告失败位置。
    """

    def __init__(self, path):
        _require_binary("ffmpeg")
        self.info = probe(path)
        self.width = self.info["width"]
        self.height = self.info["height"]
        self.frame_size = self.width * self.height * 3
        self.frame_index = 0
        cmd = [
            "ffmpeg", "-hide_banner", "-nostdin",
            "-v", "error",
            "-i", path,
            "-f", "rawvideo", "-pix_fmt", "rgb24", "-fps_mode", "passthrough",
            "pipe:1",
        ]
        self.proc = subprocess.Popen(
            cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE
        )

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()
        return False

    def read_frame(self):
        """读取一整帧；正常结束返回 None，读断/尺寸变化抛出 FFmpegError。"""
        chunks = []
        remaining = self.frame_size
        while remaining > 0:
            chunk = self.proc.stdout.read(remaining)
            if not chunk:
                break
            chunks.append(chunk)
            remaining -= len(chunk)
        got = self.frame_size - remaining

        if got == 0:
            # 管道正常耗尽，检查 ffmpeg 退出状态与 stderr
            err = self.proc.stderr.read().decode("utf-8", "replace").strip()
            code = self.proc.wait()
            if code != 0:
                raise FFmpegError(
                    f"素材在第 {self.frame_index} 帧处读断，ffmpeg 退出码 {code}：{err}"
                )
            # ffmpeg 对截断的 AVI 可能按正常 EOF 结束（退出码 0）；
            # 对照 ffprobe 声明的帧数判断素材是否在中途读断
            expected = self.info.get("nb_frames")
            if expected is not None and self.frame_index < expected:
                raise FFmpegError(
                    f"素材在第 {self.frame_index} 帧处读断：容器声明 {expected} 帧，"
                    f"实际仅解码出 {self.frame_index} 帧。{err}"
                )
            return None

        if got != self.frame_size:
            err = self.proc.stderr.read().decode("utf-8", "replace").strip()
            raise FFmpegError(
                f"素材在第 {self.frame_index} 帧处读断：期望 {self.frame_size} 字节，"
                f"实得 {got} 字节。{err}"
            )

        frame = b"".join(chunks)
        idx = self.frame_index
        self.frame_index += 1
        return idx, frame

    def close(self):
        if self.proc.poll() is None:
            self.proc.kill()
            try:
                self.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                pass
        # 排空管道，避免子进程僵死
        try:
            self.proc.stdout.close()
            self.proc.stderr.close()
        except Exception:
            pass


def write_rgb24_avi(path, frames, width, height, fps):
    """把内存中的 rgb24 帧通过 ffmpeg 写成无损 rawvideo AVI。

    选用 rawvideo 保证像素逐字节保真，彩条/四角标记不会被压缩篡改。
    """
    _require_binary("ffmpeg")
    cmd = [
        "ffmpeg", "-hide_banner", "-nostdin", "-y",
        "-f", "rawvideo", "-pix_fmt", "rgb24",
        "-s", f"{width}x{height}", "-r", str(fps),
        "-i", "pipe:0",
        "-c:v", "rawvideo", "-pix_fmt", "rgb24",
        path,
    ]
    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stderr=subprocess.PIPE)
    try:
        for frame in frames:
            if len(frame) != width * height * 3:
                raise FFmpegError("写出帧尺寸与声明不符")
            proc.stdin.write(frame)
        proc.stdin.close()
    except BrokenPipeError as exc:
        err = proc.stderr.read().decode("utf-8", "replace")
        raise FFmpegError(f"ffmpeg 写入失败：{err}") from exc
    err = proc.stderr.read().decode("utf-8", "replace")
    code = proc.wait()
    proc.stderr.close()
    if code != 0:
        raise FFmpegError(f"ffmpeg 编码失败（退出码 {code}）：{err}")
