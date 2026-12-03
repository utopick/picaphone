#!/usr/bin/env python3
"""Picaphone Bridge – turn the Picaphone phone stream into a system webcam.

Runs on the PC (Windows / macOS / Linux). It registers with the PeerJS
signaling server under the pairing code, answers the phone's WebRTC call
directly (no browser), and pushes every decoded frame into a virtual camera
via pyvirtualcam:

  * Linux   – v4l2loopback
  * Windows – OBS Virtual Camera driver or Unity Capture
  * macOS   – OBS Virtual Camera (OBS 30+ installed; OBS does not need to run)

Usage:  python picaphone_bridge.py [--code ABC123] [--app-url https://utopick.github.io/picaphone/camera/]
"""

from __future__ import annotations

import argparse
import asyncio
import json
import logging
import os
import random
import secrets
import string
import sys
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
import websockets
from aiortc import RTCConfiguration, RTCIceServer, RTCPeerConnection, RTCSessionDescription
from aiortc.sdp import candidate_from_sdp

log = logging.getLogger("phonecam")

ID_PREFIX = "phonecam-v1-"
CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"
PEERJS_VERSION = "1.5.5"
CONFIG_DIR = Path(os.environ.get("PHONECAM_HOME", Path.home() / ".phonecam"))
ICE = RTCConfiguration([
    RTCIceServer(urls="stun:stun.l.google.com:19302"),
    RTCIceServer(urls="stun:stun.cloudflare.com:3478"),
])


def tune_answer_sdp(sdp: str, start_kbps: int, min_kbps: int) -> str:
    """Make the phone's encoder use the bandwidth a local network actually has.

    aiortc's REMB estimator only grows with measured throughput and stalls around
    2-3 Mbps, which starves a 1080p stream. We stop sending REMB (see
    _disable_remb), drop it from the answer, and give Chrome a high starting and
    floor bitrate. Chrome then uses its loss-based controller, which ramps up on
    a clean link and still backs off when packets are lost.
    """
    out, video, pts = [], False, set()
    for line in sdp.splitlines():
        if line.startswith("m="):
            video = line.startswith("m=video")
        if video and line.startswith("a=rtpmap:"):
            pt, codec = line[9:].split(" ", 1)
            if codec.split("/")[0].upper() in ("VP8", "VP9", "H264", "AV1"):
                pts.add(pt)
        if video and "goog-remb" in line:
            continue
        out.append(line)
    params = f"x-google-start-bitrate={start_kbps};x-google-min-bitrate={min_kbps}"
    final = []
    for line in out:
        final.append(line)
        if line.startswith("a=rtpmap:") and line[9:].split(" ", 1)[0] in pts:
            pt = line[9:].split(" ", 1)[0]
            if not any(l.startswith(f"a=fmtp:{pt} ") for l in out):
                final.append(f"a=fmtp:{pt} {params}")
    final = [l + ";" + params if l.startswith("a=fmtp:") and l[7:].split(" ", 1)[0] in pts and "x-google" not in l else l
             for l in final]
    return "\r\n".join(final) + "\r\n"


def _disable_remb(pc: RTCPeerConnection):
    for r in pc.getReceivers():
        if hasattr(r, "_RTCRtpReceiver__remote_bitrate_estimator"):
            r._RTCRtpReceiver__remote_bitrate_estimator = None


def make_code(n: int = 6) -> str:
    return "".join(secrets.choice(CODE_ALPHABET) for _ in range(n))


def load_or_create_code() -> str:
    CONFIG_DIR.mkdir(parents=True, exist_ok=True)
    f = CONFIG_DIR / "code"
    if f.exists() and f.read_text().strip():
        return f.read_text().strip()
    code = make_code()
    f.write_text(code)
    return code


# --------------------------------------------------------------------------- frames


class FrameHub:
    """Latest decoded frame, already letterboxed to the output size."""

    def __init__(self, width: int, height: int):
        self.width, self.height = width, height
        self.lock = threading.Lock()
        self.frame = self._idle_frame()
        self.updated = 0.0
        self.received = 0
        self.src_size = (0, 0)

    def _idle_frame(self) -> np.ndarray:
        # Dark grey "no signal" frame so meeting apps show something sensible.
        return np.full((self.height, self.width, 3), 24, np.uint8)

    def idle(self):
        with self.lock:
            self.frame = self._idle_frame()

    def push(self, av_frame):
        sw, sh = av_frame.width, av_frame.height
        scale = min(self.width / sw, self.height / sh)
        w = max(2, int(sw * scale) // 2 * 2)
        h = max(2, int(sh * scale) // 2 * 2)
        img = av_frame.reformat(width=w, height=h, format="rgb24").to_ndarray()
        if (w, h) == (self.width, self.height):
            out = img
        else:  # letterbox / pillarbox (e.g. phone held in portrait)
            out = np.zeros((self.height, self.width, 3), np.uint8)
            y, x = (self.height - h) // 2, (self.width - w) // 2
            out[y:y + h, x:x + w] = img
        with self.lock:
            self.frame = out
            self.updated = time.monotonic()
            self.received += 1
            self.src_size = (sw, sh)

    def get(self) -> np.ndarray:
        with self.lock:
            return self.frame


def output_loop(hub: FrameHub, args, stop: threading.Event):
    """Feed the virtual camera at a steady rate from its own thread."""
    if args.no_vcam:  # test mode: optionally dump the current output frame as a PPM image
        while not stop.is_set():
            if args.snapshot:
                f = hub.get()
                with open(args.snapshot, "wb") as fh:
                    fh.write(b"P6 %d %d 255\n" % (f.shape[1], f.shape[0]) + f.tobytes())
            time.sleep(1)
        return
    import pyvirtualcam

    kw = {"backend": args.backend} if args.backend else {}
    if args.device:
        kw["device"] = args.device
    try:
        cam = pyvirtualcam.Camera(hub.width, hub.height, args.fps, fmt=pyvirtualcam.PixelFormat.RGB, **kw)
    except Exception as e:  # noqa: BLE001
        log.error("Could not open a virtual camera: %s", e)
        log.error(VCAM_HELP.get(sys.platform[:5], VCAM_HELP["linux"]))
        os._exit(2)
    log.info("Virtual camera ready: %s (%dx%d @ %d fps)", cam.device, hub.width, hub.height, args.fps)
    with cam:
        while not stop.is_set():
            cam.send(hub.get())
            cam.sleep_until_next_frame()


VCAM_HELP = {
    "linux": "Linux: install v4l2loopback and load it, e.g.\n"
             "  sudo modprobe v4l2loopback devices=1 exclusive_caps=1 card_label=Picaphone",
    "win32": "Windows: install OBS Studio (provides the 'OBS Virtual Camera' driver) or Unity Capture\n"
             "  (https://github.com/schellingb/UnityCapture), then rerun (optionally --backend unitycapture).",
    "darwi": "macOS: install OBS Studio 30+, open it once and click 'Start Virtual Camera' to approve\n"
             "  the camera extension, quit OBS, then rerun this bridge.",
}


# --------------------------------------------------------------------------- signaling + WebRTC


@dataclass
class Conn:
    pc: RTCPeerConnection
    kind: str  # "media" | "data"
    peer: str
    pending: list = field(default_factory=list)  # ICE candidates that arrived early
    ready: bool = False
    channel: object = None


class Bridge:
    def __init__(self, args, hub: FrameHub):
        self.args, self.hub = args, hub
        self.code = args.code
        self.ws = None
        self.conns: dict[str, Conn] = {}
        self.media_id: str | None = None
        self.data_id: str | None = None
        self.camera_info: dict = {}

    # ---- websocket ----
    def url(self) -> str:
        a = self.args
        scheme = "wss" if a.secure else "ws"
        path = a.path if a.path.endswith("/") else a.path + "/"
        token = "".join(random.choices(string.ascii_lowercase + string.digits, k=11))
        return f"{scheme}://{a.host}:{a.port}{path}peerjs?key=peerjs&id={ID_PREFIX}{self.code}&token={token}&version={PEERJS_VERSION}"

    async def send(self, msg: dict):
        if self.ws:
            await self.ws.send(json.dumps(msg))

    async def run(self):
        backoff = 1
        while True:
            try:
                async with websockets.connect(self.url(), ping_interval=None, max_size=None) as ws:
                    self.ws = ws
                    hb = asyncio.create_task(self._heartbeat())
                    try:
                        async for raw in ws:
                            backoff = 1
                            await self._on_server(json.loads(raw))
                    finally:
                        hb.cancel()
                        self.ws = None
            except (OSError, websockets.WebSocketException) as e:
                log.warning("Signaling connection problem: %s", e)
            log.info("Reconnecting to signaling in %ds…", backoff)
            await asyncio.sleep(backoff)
            backoff = min(backoff * 2, 30)

    async def _heartbeat(self):
        while True:
            await asyncio.sleep(5)
            await self.send({"type": "HEARTBEAT"})

    async def _on_server(self, msg: dict):
        t, p, src = msg.get("type"), msg.get("payload") or {}, msg.get("src")
        if t == "OPEN":
            log.info("Registered. Pairing code: %s – waiting for the phone…", self.code)
        elif t == "ID-TAKEN":
            log.error("Code %s is in use by another viewer/bridge. Close it, or use --new-code.", self.code)
            await asyncio.sleep(5)
            await self.ws.close()
        elif t == "ERROR":
            log.error("Signaling error: %s", p.get("msg"))
        elif t == "OFFER":
            await self._on_offer(src, p)
        elif t == "CANDIDATE":
            await self._on_candidate(p)
        elif t in ("LEAVE", "EXPIRE"):
            for cid, c in list(self.conns.items()):
                if c.peer == src:
                    await self._close(cid)

    async def _on_offer(self, src: str, p: dict):
        cid, kind = p["connectionId"], p["type"]
        if kind == "data" and p.get("serialization", "json") != "json":
            return  # file-transfer channel (recording) – only the browser host uses it
        # One camera at a time: a new call replaces the old one.
        old = self.media_id if kind == "media" else self.data_id
        if old:
            await self._close(old)
        pc = RTCPeerConnection(ICE)
        conn = Conn(pc, kind, src)
        self.conns[cid] = conn
        if kind == "media":
            self.media_id = cid
        else:
            self.data_id = cid

        @pc.on("connectionstatechange")
        async def _state():
            log.info("[%s] connection %s", kind, pc.connectionState)
            if pc.connectionState in ("failed", "closed"):
                await self._close(cid)

        @pc.on("track")
        def _track(track):
            if track.kind == "video":
                asyncio.ensure_future(self._consume(cid, track))
            # Audio is ignored for now (a virtual *microphone* is a separate driver).

        @pc.on("datachannel")
        def _dc(ch):
            conn.channel = ch

            @ch.on("open")
            def _open():
                self._request_quality()

            @ch.on("message")
            def _msg(data):
                try:
                    m = json.loads(data.decode() if isinstance(data, bytes) else data)
                except ValueError:
                    return
                if isinstance(m, dict) and m.get("type") == "info":
                    self.camera_info = m
                    log.info("Phone camera: %sx%s @ %s fps, facing %s, encoder cap %.0f Mbps",
                             m.get("width"), m.get("height"), m.get("fps"), m.get("facing"),
                             (m.get("bitrate") or 0) / 1e6)

            if ch.readyState == "open":
                self._request_quality()

        await pc.setRemoteDescription(RTCSessionDescription(**p["sdp"]))
        _disable_remb(pc)
        conn.ready = True
        for cand in conn.pending:
            await pc.addIceCandidate(cand)
        conn.pending.clear()
        answer = await pc.createAnswer()
        await pc.setLocalDescription(answer)  # aiortc gathers all candidates here (no trickle)
        await self.send({
            "type": "ANSWER",
            "dst": src,
            "payload": {
                "sdp": {"type": pc.localDescription.type,
                        "sdp": tune_answer_sdp(pc.localDescription.sdp, self.args.start_kbps, self.args.min_kbps)
                        if kind == "media" else pc.localDescription.sdp},
                "type": kind,
                "connectionId": cid,
            },
        })
        log.info("[%s] answered call from phone", kind)

    async def _on_candidate(self, p: dict):
        conn = self.conns.get(p.get("connectionId"))
        c = p.get("candidate") or {}
        if not conn or not c.get("candidate"):
            return
        line = c["candidate"]
        cand = candidate_from_sdp(line.split(":", 1)[1] if line.startswith("candidate:") else line)
        cand.sdpMid = c.get("sdpMid")
        cand.sdpMLineIndex = c.get("sdpMLineIndex")
        if conn.ready:
            await conn.pc.addIceCandidate(cand)
        else:
            conn.pending.append(cand)

    async def _consume(self, cid: str, track):
        log.info("Receiving video – virtual camera is live")
        last_log = time.monotonic()
        n = 0
        try:
            while True:
                frame = await track.recv()
                # Conversion/scaling is CPU work; keep it off the event loop.
                await asyncio.get_running_loop().run_in_executor(None, self.hub.push, frame)
                n += 1
                now = time.monotonic()
                if now - last_log >= 10:
                    sw, sh = self.hub.src_size
                    log.info("Stream: %dx%d at %.1f fps", sw, sh, n / (now - last_log))
                    last_log, n = now, 0
        except Exception:  # MediaStreamError when the track ends
            pass
        if self.media_id == cid:
            log.info("Phone stream ended – waiting for it to reconnect")
            self.hub.idle()

    async def _close(self, cid: str):
        conn = self.conns.pop(cid, None)
        if not conn:
            return
        if self.media_id == cid:
            self.media_id = None
            self.hub.idle()
        if self.data_id == cid:
            self.data_id = None
        await conn.pc.close()

    # ---- control ----
    def control(self, msg: dict):
        conn = self.conns.get(self.data_id) if self.data_id else None
        ch = conn and conn.channel
        if ch and ch.readyState == "open":
            ch.send(json.dumps(msg).encode())  # PeerJS JSON serialization = UTF-8 bytes
            return True
        return False

    def _request_quality(self):
        a = self.args
        msg = {"type": "quality", "width": a.req_width, "height": a.req_height, "fps": a.fps}
        if a.bitrate:
            msg["bitrate"] = int(a.bitrate * 1e6)
        self.control(msg)


# --------------------------------------------------------------------------- CLI


def keyboard(loop: asyncio.AbstractEventLoop, bridge: Bridge, stop: threading.Event):
    help_ = "Keys: f+Enter flip camera · t+Enter torch · q+Enter quit"
    print(help_)
    for line in sys.stdin:
        k = line.strip().lower()
        if k == "q":
            stop.set()
            loop.call_soon_threadsafe(loop.stop)
            return
        if k == "f":
            loop.call_soon_threadsafe(bridge.control, {"type": "flip"})
        elif k == "t":
            on = not bridge.camera_info.get("torchOn")
            loop.call_soon_threadsafe(bridge.control, {"type": "torch", "on": on})
        else:
            print(help_)


def print_pairing(args):
    print("\n" + "=" * 60)
    print(f"  Picaphone pairing code:  {args.code}")
    if args.app_url:
        link = f"{args.app_url.rstrip('/')}/?code={args.code}"
        if (args.host, args.port) != ("0.peerjs.com", 443):
            link += f"&host={args.host}&port={args.port}&path={args.path}&secure={1 if args.secure else 0}"
        print(f"  Open on your phone:     {link}\n")
        try:
            import qrcode

            q = qrcode.QRCode(border=1)
            q.add_data(link)
            q.print_ascii(invert=True)
        except ImportError:
            pass
    else:
        print("  Open the Picaphone camera app on your phone and enter the code.")
    print("=" * 60 + "\n")


def parse_args(argv=None):
    ap = argparse.ArgumentParser(description="Use the Picaphone phone stream as a system webcam.")
    ap.add_argument("--code", help="pairing code (default: remembered in ~/.phonecam/code)")
    ap.add_argument("--new-code", action="store_true", help="generate and remember a new pairing code")
    ap.add_argument("--app-url", default=os.environ.get("PHONECAM_APP_URL", "https://utopick.github.io/picaphone/camera/"),
                    help="URL of the camera PWA (e.g. https://you.github.io/picaphone/camera/) – prints a QR code")
    ap.add_argument("--resolution", default="1080", choices=["720", "1080", "1440", "2160"],
                    help="virtual camera size and the size requested from the phone (default 1080)")
    ap.add_argument("--fps", type=int, default=30, choices=[15, 24, 30, 60])
    ap.add_argument("--bitrate", type=float, help="max video bitrate in Mbps (default: phone picks ~14 for 1080p)")
    ap.add_argument("--start-bitrate", dest="start_kbps", type=int, default=6000, help="kbps the phone starts at (default 6000)")
    ap.add_argument("--min-bitrate", dest="min_kbps", type=int, default=1500, help="kbps floor (default 1500)")
    ap.add_argument("--backend", help="pyvirtualcam backend: v4l2loopback | obs | unitycapture")
    ap.add_argument("--device", help="virtual camera device (e.g. /dev/video10, or Unity Capture name)")
    ap.add_argument("--host", default="0.peerjs.com", help="PeerJS signaling host")
    ap.add_argument("--port", type=int, default=443)
    ap.add_argument("--path", default="/")
    ap.add_argument("--insecure", dest="secure", action="store_false", help="use ws:// instead of wss://")
    ap.add_argument("--no-vcam", action="store_true", help=argparse.SUPPRESS)  # testing without a driver
    ap.add_argument("--snapshot", help=argparse.SUPPRESS)
    ap.add_argument("-v", "--verbose", action="store_true")
    a = ap.parse_args(argv)
    if a.new_code:
        CONFIG_DIR.mkdir(parents=True, exist_ok=True)
        a.code = make_code()
        (CONFIG_DIR / "code").write_text(a.code)
    a.code = (a.code or load_or_create_code()).upper()
    a.req_height = int(a.resolution)
    a.req_width = a.req_height * 16 // 9
    return a


def main(argv=None):
    args = parse_args(argv)
    logging.basicConfig(level=logging.DEBUG if args.verbose else logging.INFO,
                        format="%(asctime)s %(message)s", datefmt="%H:%M:%S")
    for noisy in ("aioice", "aiortc", "websockets"):
        logging.getLogger(noisy).setLevel(logging.WARNING)

    hub = FrameHub(args.req_width, args.req_height)
    stop = threading.Event()
    threading.Thread(target=output_loop, args=(hub, args, stop), daemon=True).start()
    print_pairing(args)

    loop = asyncio.new_event_loop()
    asyncio.set_event_loop(loop)
    bridge = Bridge(args, hub)
    if sys.stdin and sys.stdin.isatty():
        threading.Thread(target=keyboard, args=(loop, bridge, stop), daemon=True).start()
    loop.create_task(bridge.run())
    try:
        loop.run_forever()
    except KeyboardInterrupt:
        pass
    finally:
        stop.set()
    return bridge, hub


if __name__ == "__main__":
    main()
