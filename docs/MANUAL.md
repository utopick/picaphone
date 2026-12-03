# The Picaphone manual

This manual is for whoever builds, changes or fixes Picaphone. It says what each file does, how the parts talk to each other, how to run everything on your own computer and where to look when something breaks. How to use Picaphone is in the [guide](GUIDE.md).

1. [What you have](#1-what-you-have)
2. [How the parts fit](#2-how-the-parts-fit)
3. [Tutorial: run it and change it](#3-tutorial-run-it-and-change-it)
4. [Everyday commands](#4-everyday-commands)
5. [Where to fix things](#5-where-to-fix-things)
6. [FAQ and troubleshooting](#6-faq-and-troubleshooting)
7. [Words used in this project](#7-words-used-in-this-project)

## 1. What you have

| Path | What it is |
|---|---|
| `android/` | The phone app, in Kotlin, with no layout files: every screen is built in code |
| `android/app/src/main/java/io/github/utopick/phonecam/MainActivity.kt` | The screens: home, loading, live view, settings and the dim screen |
| `…/NetCam.kt` | Network camera mode: Camera2 into the GPU, then the H.264 encoder, the RTSP server and the snapshot |
| `…/Onvif.kt` | WS-Discovery and the few ONVIF calls Windows makes, on port 8000 |
| `…/Controls.kt` | Every camera and picture setting, what the camera can do (`caps`), and the HTTP API on port 8000 |
| `…/Health.kt` | Battery, temperature, Wi-Fi and stream numbers for `/api/status` |
| `…/Engine.kt` | Stream to a viewer: PeerJS signaling and WebRTC, speaking the same protocol as the web camera page |
| `…/StreamService.kt` | The foreground service that keeps the camera running with the screen off |
| `android/app/src/main/java/org/webrtc/PicaphoneDrawer.kt` | The GPU shader for the picture settings (sharpen, contrast, hue, vignette and the rest) and the framing |
| `android/app/src/main/assets/control.html` | The control page the phone serves at `http://<phone>:8000/` |
| `shared/controls-ui.js` | The control panel itself, used by both the control page and the desktop app |
| `desktop/` | The desktop app (Electron). `main.js` holds the phone list, passwords and recordings, `phones.js` finds phones and signs in, `recorder.js` runs ffmpeg, and `renderer/` is the window. `npm run sync` copies `shared/` and `public/` (as `web/`) in, since the app bundles the web viewer for QR pairing |
| `public/` | The web apps published on GitHub Pages: `camera/` (phone), `viewer/` (computer, with the Studio panel in `studio.js`), and `shared.js`, `sw.js` and `vendor/` |
| `bridge/picaphone_bridge.py` | The webcam bridge in Python: answers the phone's WebRTC call and feeds a virtual camera |
| `branding/icon.py` | Draws the icon as 32×32 pixel art and writes the SVG and PNGs. `--viewer` draws the mint variant |
| `docs/` | This manual, the guide, and the diagrams in `docs/diagrams/` |
| `img/` | The pictures in the README and the guide |
| `.github/workflows/` | `pages.yml` publishes `public/`, `desktop.yml` builds the desktop app on three systems, `bridge.yml` builds the bridge for a `v*` tag |
| `HANDOVER.md` | Where the project stands, what is untested, lessons learned, and the WebRTC protocol for a new sender |
| `todo.md` | What comes next, and a wish list for amateur podcasters and streamers |

## 2. How the parts fit

<img src="diagrams/picaphone-parts.svg" alt="The phone app works either as a network camera, reached by Windows, the desktop app and the control page, or streams over WebRTC to the web viewer and the bridge, as the web camera page also does" width="100%">

The phone does all the filming, in one of two modes.

In **network camera** mode (`NetCam.kt`), Camera2 draws into an OpenGL texture. `PicaphoneDrawer` applies the rotation, mirror, framing and picture settings on the GPU and draws into the input surface of the phone's H.264 encoder. The encoded video goes out over RTSP on port 8554, interleaved in the TCP connection, because Windows' firewall usually drops RTP over UDP. `Onvif.kt` answers WS-Discovery on UDP 3702 and the ONVIF SOAP calls on HTTP 8000, which is all Windows 11 needs to list the phone as a camera. The same port serves the control page and the API (`Controls.kt`), all behind HTTP Digest with the user `phonecam`.

In **stream to a viewer** mode (`Engine.kt`), the phone calls the viewer through PeerJS. The public PeerJS server only passes the first messages between the two, and the video then goes straight from one to the other over WebRTC. The web camera page (`public/camera/`) speaks the same protocol, so the viewer and the bridge don't care which one is calling.

The desktop app is a client of network camera mode. It finds phones with the same WS-Discovery probe Windows uses, keeps only those whose ONVIF name scope is Picaphone, and talks to the API with Digest. It records by asking ffmpeg to copy the RTSP stream into a file, as the next diagram shows.

<img src="diagrams/picaphone-recording.svg" alt="The desktop app finds the phone by WS-Discovery, signs in to its API with HTTP Digest, then has ffmpeg pull the RTSP stream into a part file that is remuxed into a normal MP4 on stop" width="100%">

The phone's HTTP API is small:

| Call | What it does |
|---|---|
| `GET /api/state` | The saved settings (`cfg`), what the camera can do (`caps`) and the latest readings |
| `POST /api/set` | Changes settings, given as JSON such as `{"iso": 400}`. `focusNow` starts a focus scan without being saved |
| `GET /api/status` | `health` (battery, thermal, wifi, stream) and `reading` (ISO, shutter, focus and the rest, from the last frame) |
| `GET /api/snapshot.jpg?w=960` | A JPEG of the current picture, read from the GPU, at that width |
| `GET /` and `/controls-ui.js` | The control page and the shared panel |

The WebRTC protocol between a sender and the viewer or bridge is this. The sender calls `phonecam-v1-<CODE>` with a PeerJS media call and opens a data connection labelled `control` with JSON serialization. The viewer sends `quality`, `flip`, `device`, `torch`, `set`, `rec-start` and `rec-stop` messages, and the sender answers with `info` (its size, cameras, capabilities and settings, with W3C Media Capture names, so `exposureTime` is in 100 µs units) and `error`. Phone recordings travel on a second data connection with raw serialization, as a `begin` message, binary chunks and an `end` message. The `phonecam-v1-` prefix, the `phonecam` user and the Android application id `io.github.utopick.phonecam` keep the project's old name on purpose, because changing them would break phones and viewers that are already paired.

## 3. Tutorial: run it and change it

You need a Mac, Windows or Linux computer, an Android phone with USB debugging on, the Android build tools (a JDK 17 and the Android SDK, or Android Studio), and Node.js 22 for the desktop app.

1. Get the code:
   ```sh
   git clone https://github.com/utopick/picaphone.git
   cd picaphone
   ```
2. Connect the phone with a cable (or over wireless debugging) and check that `adb devices` lists it.
3. Build the phone app and install it:
   ```sh
   cd android
   ./gradlew installDebug        # builds and installs the debug app on every connected phone
   ```
   If Gradle can't find Java, point `JAVA_HOME` at a JDK 17 first.
4. Open Picaphone on the phone and tap **Start network camera**.
5. Start the desktop app in another terminal:
   ```sh
   cd desktop
   npm install                   # once
   npm start                     # copies shared/ into desktop/ and opens the app
   ```
   The phone appears on the left. Click it and type the password from the phone's screen.
6. Make a change. Open `shared/controls-ui.js`, search for `'Exposure'` and change the section's title to `'Light'`. Close the desktop app and run `npm start` again, and the section is now called Light. The phone's own control page gets the change at the next `./gradlew installDebug`, since the Android build packs `shared/` into the app.
7. Undo the change with `git checkout shared/controls-ui.js`.

To try the web apps, serve `public/` with `python3 -m http.server 8000 -d public` and open http://localhost:8000. The camera page needs HTTPS on any address other than localhost, so to test it on a phone, push to GitHub and use the published site.

## 4. Everyday commands

```sh
cd android && ./gradlew installDebug             # build and install the phone app
adb logcat -s PhoneCamNet                        # what Windows and other clients ask the phone (network camera mode)
adb logcat -s PhoneCam                           # the stream-to-viewer engine
cd desktop && npm start                          # run the desktop app from the source
cd desktop && npm run dist                       # build the installers for this computer into desktop/dist/
cd desktop && npx electron . --remote-debugging-port=9333   # run it with Chrome DevTools on port 9333
python3 -m http.server 8000 -d public            # the web apps at http://localhost:8000
python bridge/picaphone_bridge.py --help         # the bridge's options
python3 branding/icon.py && python3 branding/icon.py --viewer   # redraw the icons
git push origin master                           # publish: Pages updates in a minute, the desktop builds take about 12
```

To talk to a phone's API from a terminal, use curl with Digest:

```sh
curl --digest -u phonecam:PASSWORD http://PHONE:8000/api/status
curl --digest -u phonecam:PASSWORD -H 'Content-Type: application/json' -d '{"torch":true}' http://PHONE:8000/api/set
curl --digest -u phonecam:PASSWORD -o shot.jpg 'http://PHONE:8000/api/snapshot.jpg?w=1920'
```

The desktop installers for all three systems come from the "Desktop app" workflow, which runs on every push that touches `desktop/` or `shared/`, and they are kept as the run's artifacts. The bridge's executables are built when you push a tag such as `v0.2.0`.

## 5. Where to fix things

| If you want to change… | Look in… | Watch out for… |
|---|---|---|
| A screen of the phone app | `MainActivity.kt`: `buildHome`, `buildLive`, `buildLoading`, `buildSettings` | Everything is built in code with plain Android views, and the colours are the constants at the top (`BG`, `CARD`, `ACCENT`). Check both portrait and landscape |
| The icons on the phone's buttons | `android/app/src/main/res/drawable/ic_*.xml` | They are 24×24 stroke icons, so keep new ones in the same style |
| The app icon | `branding/icon.py`, then copy the outputs as listed in its first lines | The PNGs are scaled by whole pixels, so keep the 32×32 grid |
| A camera setting | `Controls.kt`: add it to `caps` (what the phone can do) and `apply` (how it goes into the Camera2 request), then a row in `shared/controls-ui.js` | Only show a row when `caps` says the camera has it, or the panel breaks on phones without it. That is how `manualExp` and `manualFocus` work |
| A picture setting done on the GPU | `PicaphoneDrawer.kt` (a uniform and its GLSL) and `PICTURE` in `Controls.kt` | The shader runs on every frame, so keep it cheap. Picture settings work on every phone, since they don't depend on the camera |
| Numbers sent to the API | `Controls.kt`, `Health.kt` | Never use `"%.2f".format()`, because on a phone set to Spanish it writes a comma and the JSON breaks. Use `Math.round(x * 100) / 100.0` |
| Battery current | `Health.kt` | Android says microamps, but Samsung phones report milliamps, so the code guesses from the size of the number |
| What Windows sees | `Onvif.kt` and the RTSP part of `NetCam.kt` | Windows asks for RTSP over TCP and gives up quietly on anything it doesn't like. Watch `adb logcat -s PhoneCamNet` while adding the camera |
| The name in Windows' camera list | The `Name` scope and the manufacturer in `Onvif.kt` | The desktop app finds phones by the name scope, so change the filter in `desktop/phones.js` too |
| The password and sign-in | `NetCam.password` and the Digest check in `Controls.kt`, `phones.js` on the desktop | The user `phonecam` and the realm must stay the same, or phones already added in Windows stop working |
| The control panel | `shared/controls-ui.js` | It is one classic script with no build step, used by the phone's page and the desktop app. Run `npm start` (or `npm run sync`) to copy it into `desktop/` |
| The desktop window | `desktop/renderer/index.html`, `app.js`, `style.css` | The window has no Node access. Everything goes through `window.pc`, defined in `preload.js` and answered in `main.js` |
| Finding phones | `discover` in `desktop/phones.js` and `scan` in `main.js` | The probe is sent twice, because multicast over Wi-Fi loses packets. Phones are keyed by their ONVIF uuid, not their address, which can change |
| Saved phones and passwords | `main.js`, in `picaphone.json` in Electron's user data folder | Passwords are sealed with `safeStorage`, so the file is useless on another computer |
| Recording | `desktop/recorder.js` | ffmpeg copies the stream into a fragmented `.part.mp4`, which survives a crash, and remuxes it with `+faststart` on stop. Quitting the app waits for that to finish |
| The recordings library | `library:*` handlers in `main.js`, `showLibrary` in `app.js` | Every file action checks that the path is inside the recordings folder |
| The web viewer and camera page | `public/viewer/viewer.js`, `studio.js`, `public/camera/camera.js`, `public/shared.js` | Raise `VERSION` in `public/sw.js` after a change, or installed web apps keep the old files |
| The studio | `desktop/renderer/studio.js`, and the `live:*`, `program:*` and `take:*` handlers in `main.js` | Each network phone's RTSP is rewrapped by ffmpeg (no re-encoding) as fragmented MP4 and played through MediaSource. Every stream carries a number (`gen`), and the window drops bytes from any stream but the one it asked for, because a stray chunk before the init segment breaks the player. Phones paired by QR code use the PeerJS id of the studio's code and the same protocol as the web viewer |
| The program output | `drawProgram` in `studio.js`, the MJPEG server on `127.0.0.1:47554` in `main.js` | The program is a 1920×1080 canvas drawn 30 times a second by a timer, not `requestAnimationFrame`, and the window has `backgroundThrottling: false`, so it keeps going behind OBS. JPEGs are only made while something watches the stream |
| Other sources | `openExtra`, `addSource` and `startStream` in `studio.js`, `sources:*` and `live:start` in `main.js` | Stream links are re-encoded to H.264 and AAC, since they could be in any format, while phones are only rewrapped. Saved sources live in `picaphone.json` |
| The sound mixer | `desktop/renderer/audio.js` | A media element can be wired into Web Audio only once, and its own output stops when it is, so every source's sound goes through the mixer. Its settings, inputs, music and pads are kept in the window's localStorage |
| Phone microphone | `NetCam.kt` (AAC over RTP, RFC 3640, the `track2` control) and `Engine.kt` (a WebRTC audio track) | The audio section is only in the SDP while the microphone runs. A client that sets up only `track1`, as Windows does, gets video alone |
| Pictures and stop motion | `pictures:*` and `stop:*` in `main.js`, `showPictures` in `app.js`, `desktop/renderer/stopmotion.js` | A frame is grabbed when the button is pressed and saved in a queue, because encoding a JPEG can take a second while several videos play |
| Recordings made in the window | `recordStream` in `studio.js`, `take:*` in `main.js` | MediaRecorder chunks go to a `.rec` file, which the library ignores, and are remuxed when the recording stops |
| The desktop builds | `build` in `desktop/package.json`, `.github/workflows/desktop.yml` | ffmpeg must stay in `asarUnpack`, because a program can't run from inside the app's archive |

## 6. FAQ and troubleshooting

**The desktop app doesn't find the phone.** Check that the phone shows "Ready" and that both are on the same Wi-Fi, not a guest network. Some routers and most office networks block multicast, and then you can add the phone with **Add a phone by address**. On Windows, allow the app through the firewall when it asks, because discovery answers come in over UDP.

**Windows doesn't find the camera.** Windows only searches on networks set to Private. Run `adb logcat -s PhoneCamNet` while it searches. If no Probe shows up, the network is blocking multicast.

**Windows found the camera, but it stays black.** Look at the log for a `PLAY`. Without one, Windows gave up on the stream description, so check what changed in the SDP in `NetCam.kt`. If you pressed **New** for the password, remove the camera in Windows and add it again.

**The password is refused.** The password changes only when you press **New** on the phone. In the desktop app, use **Forget** and open the phone again to type the new one.

**The panel says "Could not load the camera settings".** It usually means the panel met a setting the camera doesn't have, for example manual exposure on a lens without manual sensor control. Every row must check `caps` first, as in section 5.

**The phone app crashed when the phone was set to another language.** Look for a `format(` on numbers that go into JSON, as in section 5.

**The picture is upside down or mirrored.** Volume up turns it and volume down mirrors it, and the desktop app has the same controls. The phone remembers both.

**The recording has no sound.** Network camera mode sends video only. Record the sound on the computer, or use the viewer, which can carry the phone's microphone.

**Installed web apps still show the old version.** Raise `VERSION` in `public/sw.js` and push, then close and open the web app again.

**The phone gets hot.** Encoding 1080p for hours is hard work. Use the dim button, take the case off and lower the bitrate in the Stream section. The desktop app marks the phone when Android reports it as hot.

## 7. Words used in this project

| Word | Meaning |
|---|---|
| Network camera mode | The phone as an IP camera on the Wi-Fi, with ONVIF and RTSP (`NetCam.kt`) |
| Stream to a viewer | The phone sending over WebRTC to the viewer or the bridge (`Engine.kt`) |
| ONVIF | The standard IP cameras use to be found and described. Picaphone implements the small part Windows needs |
| WS-Discovery | How ONVIF cameras are found: a question sent to everyone on the network (multicast, UDP 3702) that cameras answer |
| RTSP | The protocol that carries the video stream, on port 8554 |
| Digest | The HTTP sign-in the phone uses, which never sends the password itself |
| Caps | What a phone's camera can do, sent in `/api/state` so the panel shows only what works |
| Reading | What the camera did on the last frame: ISO, shutter, focus distance and the rest |
| Health | The phone's battery, temperature, Wi-Fi and stream numbers |
| Pairing code | The code that links the phone to a viewer, shown as a QR code |
| Signaling | The first messages that introduce two WebRTC peers. Picaphone uses the public PeerJS server for them |
| Part file | A recording still being written, `.part.mp4`, playable even if the app crashes |
| Studio | The desktop app's home page, where every phone is a live picture |
| Program | What is on air in the studio: what goes to OBS and to the program recording |
| Take | Putting the selected camera on air with the chosen transition |
| Onion skin | The last stop-motion frame shown faintly over the live picture |
| Mixer channel | One source of sound in the mixer, with its own fader, meter and mute |
