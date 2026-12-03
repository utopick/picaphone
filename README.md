# Picaphone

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

## Use it as a real webcam: Picaphone Bridge (recommended)

`bridge/picaphone_bridge.py` is a small desktop app. It receives the phone's stream directly over WebRTC, with no browser and no OBS window, and outputs it as a system webcam. Every app (Zoom, Meet, Teams, Discord, OBS, the Camera app…) can then pick it.

### 1. Install a virtual-camera driver (once)

| OS | Driver | Setup |
|---|---|---|
| **Windows** | OBS's virtual camera driver **or** [Unity Capture](https://github.com/schellingb/UnityCapture) | Install OBS Studio (OBS doesn't need to run afterwards), or run Unity Capture's `Install.bat` and use `--backend unitycapture`. |
| **macOS** | OBS's camera extension (OBS 30+) | Install OBS, open it, click **Start Virtual Camera** once and approve the system extension, then quit OBS. |
| **Linux** | v4l2loopback | `sudo apt install v4l2loopback-dkms` then `sudo modprobe v4l2loopback devices=1 exclusive_caps=1 card_label=Picaphone` |

### 2. Run the bridge

Either download the executable for your OS from the GitHub Releases/Actions build, or run it with Python 3.10+:

```
pip install -r bridge/requirements.txt
python bridge/picaphone_bridge.py --app-url https://YOUR-HOST/camera/
```

It prints a pairing code and a QR code. Scan the QR code with the phone and tap **Start camera**. Then pick **OBS Virtual Camera**, **Unity Video Capture** or **Picaphone** (Linux) in your meeting app.

The code is remembered in `~/.phonecam/code`, so the installed phone app reconnects by itself next time. Type `f` + Enter to flip cameras, `t` + Enter for the torch, `q` + Enter to quit.

Options: `--resolution 720|1080|1440|2160`, `--fps 30|60`, `--bitrate 20` (Mbps cap), `--new-code`, `--backend`, `--device`. See `--help`.

### Quality notes

- The phone encoder is allowed up to ~14 Mbps at 1080p (35 Mbps at 4K), and the bridge lets it actually use it.
  WebRTC's defaults would hold it around 2–3 Mbps, throwing away most of what the S21's sensor captures.
- Chrome on Android usually gives web pages 1080p30. Some phones allow 4K or 60 fps; ask with `--resolution 2160` / `--fps 60` and check what the bridge logs as "Phone camera: …".
- 5 GHz Wi-Fi with the PC on Ethernet gives the cleanest result.
- Audio isn't bridged yet. A virtual *microphone* needs a separate driver; use the PC's mic for now.

## Windows 11 without installing anything: network camera mode (Android app)

The Android app in `android/` has a second mode, **Network camera (Windows)**. In this mode the phone presents itself on your Wi-Fi as an ONVIF IP camera with an H.264 RTSP stream. Windows 11 can add it as a regular camera, so it shows up in Teams, Zoom and the Camera app without any driver, OBS or admin rights.

1. Open Picaphone on the phone and tap **Network camera (Windows)**. The screen shows the phone's address, the user `phonecam` and a password that stays the same between runs.
2. On the laptop, which must be on the same Wi-Fi, go to Settings → Bluetooth & devices → Cameras → Search for cameras, pick **Picaphone** and enter that user and password.
3. Choose the Picaphone camera in your meeting app.

The stream is 1920×1080. On the phone, volume + turns the picture in 90° steps and volume − mirrors it. For everything else, open `http://<phone address>:8000/` in a browser and log in with the same user and password. That page controls the lens, zoom, focus, exposure, white balance, torch, stabilization and picture adjustments, and the phone remembers the settings.

Windows sends the video over TCP. The phone turns down UDP on purpose, because Windows' firewall usually drops it. To see what a client asks for, run `adb logcat -s PicaphoneNet`.

## Alternative: OBS Browser Source (Zoom, Meet, Teams, Discord…)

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

## Studio: control and record from the PC

Click **Studio** in the viewer. The phone only captures and sends; everything is set from the PC.

- **Camera:** lens picker, plus whatever manual controls the phone's browser exposes for that lens (exposure mode, shutter, ISO, exposure compensation, white balance / color temperature, focus mode / distance, zoom, torch…). Click the video to focus there. Settings are remembered and re-applied when the phone reconnects. **Reset to auto** returns to automatic.
- **Record → Phone – full quality:** the phone records its own camera at 20–100 Mbps (independent of the live stream's compression) and streams the file to the PC *while recording*. In Chrome/Edge you choose where it's saved and it's written straight to disk; other browsers download it at the end.
  Use **WebM · H.264** for live transfer. Chrome's MP4 recorder only hands over the file when you stop, so the phone has to hold it in memory.
- **Record → Stream as received:** records exactly what the viewer shows. Smaller files at lower quality.

## Control protocol (for alternative senders, e.g. a native Android app)

The sender places a PeerJS media call to `phonecam-v1-<CODE>` and opens a data connection with `serialization: 'json'`, `label: 'control'`.

Host → phone:
- `{type:'quality', width, height, fps, bitrate?}`
- `{type:'flip'}`
- `{type:'device', deviceId}`
- `{type:'torch', on}`
- `{type:'set', constraints:{exposureMode, exposureTime, iso, …, pointsOfInterest:[{x,y}]}}`
- `{type:'rec-start', mime, bitrate}`
- `{type:'rec-stop'}`

Phone → host:
- `{type:'info', width, height, fps, facing, deviceId, devices:[{deviceId,label}], caps:{…}, settings:{…}, recMimes:[…], recording, torch, torchOn, bitrate}`
- `{type:'error', message}`

Capability and setting names and units follow the W3C Media Capture spec (`exposureTime` is in 100 µs units).

Recordings use a separate data connection with `serialization: 'raw'`. It carries a `{"type":"begin","mime":…}` string, then binary chunks, then `{"type":"end"}`.

## The desktop app (Windows, macOS and Linux)

The desktop app in `desktop/` finds phones that are in network camera mode on the same Wi-Fi, so you don't have to type addresses. For each phone it shows the battery, temperature, Wi-Fi signal and stream rate, and all of the camera controls, with a live preview you can click to choose where the camera focuses. It also records a phone to an MP4 file and keeps a library of the recordings, where you can play, rename, delete or find them. Everything it needs, ffmpeg included, comes inside the app, so there is nothing else to install.

The first time you open a phone, the app asks for the password shown on the phone's screen and then remembers it, encrypted by the system's keychain. Recordings go to a Picaphone folder in your Videos (Movies on a Mac), and you can choose another folder. While a recording runs, the file is written in a form that survives a crash, and it is turned into a normal MP4 when you stop it.

To run it from the source:

1. Install Node.js 22 or newer.
2. In `desktop/`, run `npm install` and then `npm start`.

To build the installers, run `npm run dist` in `desktop/` on each system, or let the "Desktop app" GitHub workflow build all three. On Windows that gives an installer that needs no administrator rights, plus a portable .exe. On a Mac it gives a .dmg, and on Linux an AppImage. The builds aren't code-signed yet, so Windows SmartScreen and macOS Gatekeeper warn the first time you open them. On a Mac, right-click the app and choose Open.

The camera control panel is one file, `shared/controls-ui.js`, used both by the desktop app and by the page the phone serves at `http://<phone address>:8000/`.
