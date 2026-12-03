# Picaphone – handoff notes

## State
Everything is committed (see `git log`). Nothing is deployed yet.
- `public/` – the two PWAs:
  - Camera (phone)
  - Viewer (PC), with the Studio panel (remote camera controls and recording) and `?clean=1` OBS mode.
- `bridge/` – Python desktop bridge. It answers the phone's WebRTC call and outputs a system webcam through pyvirtualcam. It turns off aiortc's bandwidth estimate (REMB) so the phone reaches full bitrate.
- `.github/workflows/bridge.yml` – builds bridge executables for Windows, macOS and Linux. Written but never run.
- `README.md` – usage, OBS setup, and the control protocol a native sender must speak.

## Setup
```
npm install                                   # peerjs, qrcode-generator, peer (local signaling for tests)
python -m venv .venv && .venv/bin/pip install -r bridge/requirements.txt
```
Serve `public/` over HTTPS (or on localhost) to test.
For local signaling: `npx peerjs --port 9000`, then open the pages with `?host=127.0.0.1&port=9000&path=/&secure=0`.

## Tested in the cloud session (fake camera, headless Chromium, local signaling)
- Pairing, live view, quality/flip controls, reconnects.
- Bridge receiving 1080p.
- Encoder ramps to the 14 Mbps cap.
- Studio controls round-trip to the phone.
- Phone and stream recordings decode as 1080p H.264.

## Never tested
- A real phone.
- The public PeerJS server.
- The virtual camera drivers.
- The CI workflow.

## Next: native Android sender (APK) for the S21
Goal: a drop-in replacement for `public/camera/` that speaks the protocol in README.md. The viewer, studio and bridge then work unchanged.
- **Signaling:** PeerJS server protocol over a WebSocket.
  - Connect to `wss://0.peerjs.com/peerjs?key=peerjs&id=<random>&token=<random>&version=1.5.5`.
  - Send HEARTBEAT every 5 s.
  - Send an OFFER (`payload.type` = `media`/`data`) to `phonecam-v1-<CODE>`. Trickle CANDIDATEs.
  - `bridge/picaphone_bridge.py` is a working reference for the message shapes (it's the answering side).
- **WebRTC:** `io.getstream:stream-webrtc-android` (or libwebrtc), with a Camera2 capturer.
  - Control data channel: label `control`, JSON text.
  - Recording channel: serialization `raw`.
- **Camera2:**
  - Manual ISO, exposure time, focus distance, white balance; expose them in the `info.caps` / `info.settings` format (W3C names; `exposureTime` in 100 µs units).
  - Physical lens IDs go in `devices`.
- **Recording:** MediaRecorder or MediaCodec, HEVC/H.264 at 50+ Mbps. Stream chunks over the raw channel, following the begin/chunks/end format in README.
- **Foreground service** so streaming survives the screen turning off.
- **Optional:** USB through `adb reverse` plus a local signaling server, for a Wi-Fi-free connection.

Deploy to the S21: enable USB debugging, then `./gradlew installDebug`. You can also run it from Android Studio.
