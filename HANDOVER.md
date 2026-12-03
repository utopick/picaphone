# Picaphone – handover notes

These notes say where the project stands, so whoever picks it up next (a person or an agent) can carry on without reading the whole history. How to use it is in [docs/GUIDE.md](docs/GUIDE.md), how it works and where to fix things is in [docs/MANUAL.md](docs/MANUAL.md), and what comes next is in [todo.md](todo.md).

## Where things stand

Everything is committed and pushed to `utopick/picaphone`, and the web apps are live at https://utopick.github.io/picaphone. There are three parts.

The Android app (`android/`) is a camera in two modes. In network camera mode it is an ONVIF and RTSP camera on the Wi-Fi, sending H.264 at 1920×1080 and, since the last round, the microphone as AAC on a second RTSP track. Windows 11 adds it as a webcam with nothing installed. In "Stream to a viewer" mode it calls a viewer over WebRTC through the public PeerJS server, and it now retries a call nobody answers after 15 seconds.

The desktop app (`desktop/`, Electron, ffmpeg inside) finds phones by itself and keeps their passwords in the system keychain. Its home page is the studio:

- Every source is a live tile in a grid that grows square as sources join. The sources are phones in network camera mode, phones paired by QR code, webcams, stream links and playlists of videos.
- A click opens the source big with a row of buttons for its camera, and a double-click puts it on air.
- The program is mixed on a canvas with cut, crossfade, dip, zoom and slide transitions, fade to black and a punch-in zoom. It goes to OBS as MJPEG on `127.0.0.1:47554`, and can be recorded with the sound mixer's mix.
- The sound mixer has a channel for every source with sound, the computer's inputs, a music playlist and sound pads, and a monitor that plays to any output device.
- Each camera has Capture, which saves to the Pictures gallery, and the Stop motion page shoots frames with an onion skin and exports an MP4.

The web apps (`public/`) are the camera page for any phone's browser and the single-phone viewer.

## Running it

```
cd desktop && npm install && npm start     # the desktop app, after copying shared/ and public/ in
cd desktop && npm run dist                 # the installers, in desktop/dist
cd android && JAVA_HOME=<a JDK 17> ./gradlew installDebug
```

On this Mac the JDK is in `~/Documents/ANDROID/tools`, and the phones are an S21 FE and an S23 reached over wireless adb. When wireless debugging is switched off and on, the phone advertises a new port, and `adb kill-server && adb start-server` finds it again. Running `npm start` while the installed Picaphone is open makes them share a data folder, so the development window can't keep its localStorage (the pairing code and the mixer's settings). Quit the installed app first.

## Not yet done or not yet checked

- The S21 still runs the phone app from before microphone sound, because it wasn't reachable over wireless debugging when the S23 was updated. Install the current build on it and allow the microphone when it asks.
- Windows 11 hasn't been tried since the RTSP stream gained an audio track. Windows sets up only the video track, which still works with ffmpeg, but it needs a check on a real Windows machine. If it breaks, the fallback is to leave the audio section out of the SDP for Windows clients.
- Sound from a phone paired by QR code is built but has never carried a real call.
- The Windows and Linux desktop builds come from CI and haven't been run on real machines. None of the builds are signed.
- The OBS link carries the picture only. The sound reaches OBS through the mixer's monitor (a virtual audio device such as BlackHole) or an Application Audio Capture.
- The interface grew feature by feature, and the user wants a pass over it now that the features are in. The mixer, for one, is wider than the window.

## Things learned the hard way

- The phone's HTTP server doesn't read chunked request bodies, so every request with a body needs a `Content-Length` (`desktop/phones.js`). Without it settings were answered 200 and silently dropped.
- After a lens change the phone answers before the new camera is open, so its reply describes the old lens. The panels ask again a moment later.
- A MediaSource player breaks if any byte arrives before the stream's init segment. Every ffmpeg stream carries a number (`gen`), and the window drops bytes from any other stream. The codec string is read from the `avcC` box, and the player waits for `mvex` to know whether there is sound.
- Encoding a JPEG from a canvas can take a second while several videos play, so captures grab the frame at once and save in a queue.
- A media element can be wired into Web Audio only once, and its own sound stops when it is, so all sound goes through the mixer.
- Electron's file:// pages can't load ES modules, which is why the studio's scripts are plain scripts sharing app.js's helpers. They must not touch app.js's globals while loading, only later.
- Samsung shows other apps four cameras. The torch belongs to the main back lens, so the front and wide lenses don't offer it.

## The WebRTC protocol, for a new sender

A phone joins a viewer through the PeerJS server protocol over a WebSocket: connect to `wss://0.peerjs.com/peerjs?key=peerjs&id=<random>&token=<random>&version=1.5.5`, send HEARTBEAT every 5 seconds, and send an OFFER to `phonecam-v1-<CODE>` for each connection, with `payload.type` `media` for the picture and `data` for control, then trickle the CANDIDATEs. The control channel is labelled `control` and carries JSON (`quality`, `flip`, `torch` from the viewer, `info` and `error` from the phone), and recordings uploaded by the web camera use a channel with `raw` serialization. `android/.../Engine.kt` is the reference for the sending side and `bridge/picaphone_bridge.py` for the answering side.
