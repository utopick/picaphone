# PhoneCam

Two installable PWAs that turn a phone into a wireless camera over WebRTC.

- **`/camera/`** – runs on the phone. Streams the camera (optionally the mic), keeps the screen awake, and lets you flip between cameras and use the torch.
- **`/viewer/`** – runs on your computer. Shows a pairing QR code and code, then the live feed. It can also flip/torch/change resolution remotely, mirror, take PNG snapshots, go fullscreen and pop out (picture-in-picture).

Video goes peer-to-peer. The only server involved is a signaling server that introduces the two devices. By default that is the free public PeerJS server (`0.peerjs.com`).

## Use

1. Host `public/` on any static **HTTPS** host. Camera access needs HTTPS, except on `localhost`.
   GitHub Pages, Cloudflare Pages or Netlify all work. Paths are relative, so a subfolder is fine.
2. Open `/viewer/` on your computer and install it if you want (browser menu → Install).
3. Scan the QR code with your phone. This opens `/camera/` with the code filled in. Tap **Start camera**.
   Install it to your home screen for a full-screen app.

The viewer keeps the same code across reloads. The phone retries every 3 s, so it reconnects by itself after either side drops.

## Self-hosted signaling (optional)

Run a [PeerJS server](https://github.com/peers/peerjs-server):

```
npx peerjs --port 9000
```

Then open the viewer with `?host=your.host&port=443&path=/&secure=1`. The setting is remembered and passed to the phone through the QR link. Reset it with `?signal=default`.

## Limits

- Only STUN is configured, with no TURN relay. Most home/office networks connect fine. Strict NATs or some mobile carriers may not. Add a TURN server to `iceServers` in `public/shared.js` if needed.
- iOS stops the camera when the screen locks or the app is backgrounded. Keep it in the foreground; **Dim screen** helps.
- This is not a system webcam driver. To use it in Zoom/Meet, capture the viewer window with OBS → Virtual Camera.

## Dev

`npm install` pulls PeerJS and qrcode-generator. Their browser builds are vendored in `public/vendor/`, so the site has no runtime CDN dependencies.
