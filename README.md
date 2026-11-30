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

## Use it as a webcam on your PC (Zoom, Meet, Teams, Discord…)

A web app can't register a system camera, so use OBS Studio's built-in virtual camera as the bridge:

1. Open the viewer once, click **Copy OBS link**, then close that browser tab. Only one viewer can hold a code at a time.
   The link looks like `…/viewer/?clean=1&code=ABC123&q=1080`.
2. In OBS, add a **Browser** source with that URL. Set width/height to 1920×1080 (or 1280×720 with `q=720`).
   Tick "Control audio via OBS" if you send the phone's mic.
3. Start the phone camera. Before it connects, the source shows the QR code, so you can scan it straight from the OBS preview.
4. Click **Start Virtual Camera** in OBS, then pick **OBS Virtual Camera** as the webcam in your meeting app.

`?clean=1` hides all UI and fills the frame. `?code=` pins the pairing code so it survives restarts. `?q=480|720|1080|4k` sets the resolution requested from the phone.

## Self-hosted signaling (optional)

Run a [PeerJS server](https://github.com/peers/peerjs-server):

```
npx peerjs --port 9000
```

Then open the viewer with `?host=your.host&port=443&path=/&secure=1`. The setting is remembered and passed to the phone through the QR link. Reset it with `?signal=default`.

## Limits

- Only STUN is configured, with no TURN relay. Most home/office networks connect fine. Strict NATs or some mobile carriers may not. Add a TURN server to `iceServers` in `public/shared.js` if needed.
- iOS stops the camera when the screen locks or the app is backgrounded. Keep it in the foreground; **Dim screen** helps.
- This is not a webcam driver itself. See the OBS section above.

## Dev

`npm install` pulls PeerJS and qrcode-generator. Their browser builds are vendored in `public/vendor/`, so the site has no runtime CDN dependencies.
