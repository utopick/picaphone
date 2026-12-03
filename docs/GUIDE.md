# The Picaphone guide

Picaphone lets an Android phone work as a camera for your computer over Wi-Fi. A phone's camera is usually much better than a laptop's webcam, and most of us have an old phone in a drawer, so I wanted a way to use it without cables, accounts or a paid app. I'm not a programmer and I wrote Picaphone by asking an AI model to code it, testing every step on a Galaxy S21.

There are three pieces. The phone app does the filming. The desktop app runs on Windows, macOS or Linux and controls and records the phone. The web pages at https://utopick.github.io/picaphone show the phone in a browser or in OBS. You need the phone app, and the other two are up to you.

<img src="../img/desktop-phone.png" alt="The desktop app with a phone selected, showing its health, a live preview and the Record button" width="100%">

## Contents

- [Use it](#use-it)
- [The phone app](#the-phone-app)
- [Network camera mode](#network-camera-mode)
- [Adding the phone in Windows 11](#adding-the-phone-in-windows-11)
- [The desktop app](#the-desktop-app)
- [The studio](#the-studio)
- [Stop motion](#stop-motion)
- [Camera controls](#camera-controls)
- [Recording and the library](#recording-and-the-library)
- [The control page in a browser](#the-control-page-in-a-browser)
- [Streaming to a viewer](#streaming-to-a-viewer)
- [Using the viewer in OBS](#using-the-viewer-in-obs)
- [The webcam bridge](#the-webcam-bridge)
- [Running your own signaling server](#running-your-own-signaling-server)
- [Limits](#limits)
- [For developers](#for-developers)

## Use it

The quickest way, on any computer, goes like this:

1. Open the phone app and tap **Start network camera**.
2. Open the desktop app on the computer. After a few seconds the phone appears on the left.
3. Click it, type the password the phone shows, and you see the camera with all its settings. Press **Record** to film.

On Windows 11 the phone can also be a normal webcam for Teams, Zoom or any other app, as explained in [Adding the phone in Windows 11](#adding-the-phone-in-windows-11).

The phone and the computer must be on the same Wi-Fi. A 5 GHz network gives the steadiest picture, and the computer can be on a cable to the same router.

## The phone app

The app needs Android 8 or newer. It isn't in the Play Store yet, so you build it from `android/` and put it on the phone over USB, as the [manual](MANUAL.md#3-tutorial-run-it-and-change-it) explains. It is called Picaphone and has a pixel-art camera with a blue eye for an icon.

<table>
<tr>
<td width="33%"><img src="../img/phone-home.png" alt="The home screen with two cards: Stream to a viewer and Network camera" width="100%"></td>
<td width="33%"><img src="../img/phone-live.png" alt="The live view with the round buttons at the bottom" width="100%"></td>
<td width="33%"><img src="../img/phone-settings.png" alt="The settings screen with the pairing code, the network camera's address, user and password, the volume keys switch and the version" width="100%"></td>
</tr>
</table>

The home screen has two cards, one for each way of sending the picture. **Stream to a viewer** sends it to a web page over WebRTC, as described in [Streaming to a viewer](#streaming-to-a-viewer). **Network camera** makes the phone a camera on your Wi-Fi that Windows, the desktop app and other programs can open.

While the camera runs, the phone shows the picture full screen with a few things on top:

- The pill at the top left says whether the camera is ready, live (someone is watching), or has a problem. Its dot is green, red or amber to match.
- The card under it holds the user and password. Tap it to open the instructions for Windows, and tap again to fold it.
- The round buttons at the bottom switch to the next lens, turn the picture a quarter turn, stop the camera, mirror the picture and switch the torch on or off.
- The moon button at the top dims the screen to black to save battery and keep the phone cool. Touch the screen to wake it.
- The sliders button opens the settings.

When the camera starts, a loading screen with the icon shows until the first picture arrives. Pressing Back while the camera runs asks whether you want to stop it, so a stray tap doesn't cut a meeting.

In network camera mode the volume keys work as two more buttons. Volume up turns the picture a quarter turn and volume down mirrors it, which is handy when the phone sits on a stand out of reach. You can turn this off in the settings under **Buttons**.

The settings screen also shows the viewer's pairing code, the network camera's address, user and password, and the control page's link, with a button to copy it. **New** makes a new password, and after that you have to remove the camera from Windows and add it again.

The camera keeps running with the screen off or with another app in front, because the app holds a small notification while it works.

## Network camera mode

In this mode the phone behaves like the IP cameras sold for security and streaming. It announces itself on the Wi-Fi with ONVIF, the standard those cameras use, and sends H.264 video at 1920×1080 over RTSP. The stream is at `rtsp://<phone address>:8554/live`.

Everything that talks to the phone signs in with the user `phonecam` and the six-digit password on the phone's screen. The password stays the same between runs until you press **New** in the settings.

## Adding the phone in Windows 11

Windows 11 has support for network cameras built in, so nothing needs installing on the computer and you don't need administrator rights.

1. Start the network camera on the phone.
2. On the computer, go to Settings → Bluetooth & devices → Cameras and press **Search for cameras**.
3. Pick **Picaphone** in the list and type the user `phonecam` and the password.
4. In Teams, Zoom, Meet or the Camera app, choose the Picaphone camera.

Windows remembers the camera, so next time you only start the network camera on the phone. If Windows doesn't find it, check that both are on the same Wi-Fi and that the computer's network is set to Private, because Windows doesn't search for cameras on public networks.

## The desktop app

The desktop app runs on Windows, macOS and Linux and brings everything together in one window. Everything it needs, ffmpeg included, comes inside it, so there is nothing else to install.

You can download it from the latest run of the "Desktop app" workflow in the repository's Actions tab. On Windows there is an installer that needs no administrator rights and a portable .exe, on a Mac a .dmg, and on Linux an AppImage. The builds aren't signed yet, so Windows SmartScreen and macOS Gatekeeper warn you the first time. On a Mac, right-click the app and choose Open, and on Windows choose More info and then Run anyway.

Phones in network camera mode on the same Wi-Fi appear on the left by themselves within a few seconds, and the app keeps looking every few seconds. The ↻ button looks again right away. If your network blocks discovery, which some office and hotel networks do, use **Add a phone by address** with the address the phone shows.

**Pair a phone by QR code** shows a QR code and a pairing code in the app's window. Scan it with **Scan QR code** on the phone, under **Stream to a viewer**, and the phone joins the studio. Several phones can scan the same code, and the app keeps it, so paired phones come back by themselves the next time. Pairing works across networks, but a paired phone only offers a flip of the lens, so for the full controls use network camera mode.

The first time you open a phone, the app asks for its password and then remembers it, locked with your system's keychain. Each phone's card shows whether it is online, and once signed in its battery, temperature and warnings such as a hot phone or weak Wi-Fi. A phone's own page, which **All settings** opens, has every control, and at its top you can **Record**, **Copy stream link** (an RTSP link with the password inside, for VLC or OBS), **Rename** the phone and **Forget** it.

## The studio

The studio is the app's home page. Every phone that is online and signed in, or paired by QR code, shows there as a live picture, in a grid that grows from one picture to 2×2, 3×3 and so on as phones join.

Click a picture to see it big. Under it sits a row of buttons for that camera: putting it on air, the lens, zoom and exposure, rotating, mirroring, the torch, focusing, locking exposure or colour, recording that phone, and **All settings** for everything else. Clicking the big picture focuses and meters on that spot. The other cameras wait in a strip underneath, and **All cameras** brings the grid back.

Along the bottom is the program, which is what goes out. Pick a transition (a cut, a crossfade, a dip to black, a zoom through or a slide) and its length, then press **Take** to put the selected camera on air, or double-click any picture to put it on air at once. **Fade to black** fades the program out and **Fade up** brings it back, and the zoom slider punches in on whatever is on air, which a double-click puts back to 1×.

**Record program** records the program itself into the recordings folder, while each phone can record its own full-quality picture at the same time from its Record button. **Copy OBS link** copies a link to the program that only this computer can open. In OBS, add a Browser Source with that link at 1920×1080 and press **Start Virtual Camera**, and every video call app sees your studio as a webcam. The program has no sound yet.

### Other sources

**Add a source** on the left brings in cameras that aren't phones. A webcam can be the computer's own camera, a USB camera or a virtual camera such as OBS's. A stream link can be anything ffmpeg can open, such as an RTSP camera, an HLS `.m3u8` link or an SRT feed. **Choose videos** makes a playlist from video files, which plays them one after another and starts over at the end. Each one joins the studio like a phone, with its own buttons under the big picture, and **Remove** takes it away again.

### Capturing pictures

Every camera's row of buttons has **Capture**, which saves the frame you see at its full size. The pictures go to a Picaphone folder inside your Pictures folder, and **Pictures** on the left shows them, opens them big and moves them to the trash.

### The sound mixer

**Sound mixer** opens a strip of channels under the studio. Every source with sound has its own channel with a level meter, a fader and a mute button. That means phones that send their microphone, stream links with sound and video playlists. **Add an input** brings in the computer's own microphones and audio interfaces, without the call-style processing, so voices sound natural. The music player plays a playlist of songs in a loop, and the sound pads play a short sound from the start each time you click one. Right-click a pad to remove it.

The mix goes into **Record program**. To hear it, turn on **Monitor** and pick a speaker or headphones next to it, and use headphones when microphones are open, or the sound feeds back. Picking a virtual audio device there, such as BlackHole on a Mac, lets a call app use the mix as its microphone. OBS can also take the sound with an Application Audio Capture of Picaphone.

Phones send their microphone in network camera mode, which you can turn off with **Send microphone sound** in the phone's settings. The first time, the phone asks for permission to use the microphone.

## Stop motion

**Stop motion** on the left makes animations one frame at a time from any camera in the studio. Choose a project and a camera at the top, then press **Shoot frame** or the space bar for each frame. The last frame shows faintly over the live picture (the onion skin), so you can see how far to move things, and its slider sets how strongly it shows.

**Play** plays the frames at the speed you pick, and clicking a frame in the strip shows it, so **Delete frame** can remove it. Click it again to go back to the camera. **Export video** makes an MP4 in the recordings folder. The frames themselves are kept as numbered pictures in a folder for each project, inside Pictures/Picaphone/Stop motion, which **Open folder** shows.

## Camera controls

<img src="../img/desktop-controls.png" alt="The framing, exposure, colour and picture sections of the control panel" width="100%">

The same control panel appears in the desktop app and on the [control page](#the-control-page-in-a-browser). The phone remembers every setting, so the camera looks the same the next time you start it. The panel only shows what your phone's camera can do, so some rows are missing on some phones.

The line above the panel shows the phone's health, which is the battery level and current, temperature, heat warning, Wi-Fi signal and speed, the frame rate and bitrate, how many people are watching, and how long the camera has been on. Under the preview, a line shows what the camera is doing right now, such as the ISO, shutter speed and focus distance.

The sections are these:

| Section | What you can change |
|---|---|
| Preview | A live picture. Click it to focus and set the exposure on that point, and **Clear point** goes back to the whole picture |
| Camera | The lens, zoom, rotation, mirror, torch, scene mode and, on phones that have them, background blur, aperture and focal length |
| Framing | A crop zoom and pan done on the phone's graphics chip, so you can frame a shot without moving the phone |
| Focus | Automatic, once (where you click), macro or manual with a distance, and **Focus now** |
| Exposure | Automatic with a brightness (EV) setting and a lock, or manual ISO and shutter, plus anti-flicker for lights that flicker at 50 or 60 Hz |
| Colour | Automatic white balance, presets, or manual in Kelvin with a tint, a lock, and colour effects |
| Picture | Sharpen, contrast, brightness, saturation, warmth, gamma, tint, hue and vignette, done on the phone's graphics chip |
| Processing | Video and optical stabilization, noise reduction, edge sharpening and lens corrections |
| Tone curve | The camera's tone curve, such as a gamma or the Rec. 709 preset |
| Stream | Frame rate and bitrate |

**Reset everything except lens and rotation** at the bottom puts the rest back to automatic.

## Recording and the library

<img src="../img/desktop-library.png" alt="The recordings library with one recording, its thumbnail, length, date and size" width="100%">

Press **Record** on a phone's page to film it, and the button turns into **Stop** with a timer. The phone's card shows REC and the time too, so you can record several phones at once and see them all. Recording takes the phone's own H.264 stream without re-encoding it, so the files keep the full quality and the computer barely works.

While it records, the file is written in a form that survives a crash or a lost connection. When you stop, it becomes a normal MP4 that plays everywhere. Files are named after the phone and the time, such as `Picaphone (SM-G990B) 2026-12-03 20.40.56.mp4`.

Recordings go to a Picaphone folder in your Videos folder (Movies on a Mac), and **Change folder** picks another. The **Recordings** page lists them with a thumbnail and their length, and you can play, rename, show in the folder or delete each one. Deleting moves the file to the trash, so you can still get it back.

Simple conversion, editing and stop motion are planned for the library.

## The control page in a browser

The phone serves the same control panel itself at `http://<phone address>:8000/`, which is handy on a computer without the desktop app, or from a tablet. The browser asks for the user and password. The phone's settings screen has a button that copies this link.

## Streaming to a viewer

This is the other way to send the picture. It works with any computer that has a browser, but the phone app needs the viewer page open, and it isn't a webcam by itself.

1. On the computer, open https://utopick.github.io/picaphone and choose **Viewer**, or press **Pair a phone by QR code** in the desktop app. It shows a QR code and a pairing code. The web viewer takes one phone at a time, while the desktop app's studio takes as many as you pair.
2. In the phone app, tap **Scan QR code** under **Stream to a viewer** and point it at the QR code, or tap **Type code** and type the code.
3. The picture appears in the viewer.

The viewer keeps its code between visits and the phone remembers it, so next time **Reconnect to viewer** is enough. Either side reconnects by itself after a drop. The viewer can also take snapshots, go full screen, pop out into a small window, and change the phone's camera and quality from its **Studio** panel.

The video goes straight from the phone to the computer. A free public server only introduces the two to each other at the start.

The site also has a **Camera** page, which turns any phone with a browser into the camera, iPhones included, without installing anything. It does less than the app, since a browser only gets the controls the phone's browser allows.

## Using the viewer in OBS

1. Open the viewer once, click **Copy OBS link**, then close that browser tab, because only one viewer can hold a code at a time.
2. In OBS, add a **Browser** source with that link and set it to 1920×1080.
3. Start the camera on the phone. Until it connects, the source shows the QR code, so you can scan it from the OBS preview.
4. Click **Start Virtual Camera** in OBS to use the picture as a webcam in other apps.

The link ends in `?clean=1`, which hides the viewer's buttons, and `&code=`, which keeps the same pairing code. `q=480`, `720`, `1080` or `4k` sets the resolution asked of the phone.

On Windows 11, network camera mode is simpler for meetings. OBS is useful for scenes, titles and recording a mix.

## The webcam bridge

`bridge/picaphone_bridge.py` is a small program that receives the phone's WebRTC stream directly and passes it on as a system webcam on Windows, macOS or Linux. It needs a virtual camera driver, installed once:

| System | Driver |
|---|---|
| Windows | OBS's virtual camera (install OBS, which then doesn't need to run), or [Unity Capture](https://github.com/schellingb/UnityCapture) with `--backend unitycapture` |
| macOS | OBS's camera extension: open OBS 30 or newer, click **Start Virtual Camera** once, approve the extension, then quit OBS |
| Linux | v4l2loopback: `sudo apt install v4l2loopback-dkms`, then `sudo modprobe v4l2loopback devices=1 exclusive_caps=1 card_label=Picaphone` |

Then run it with Python 3.10 or newer:

```sh
pip install -r bridge/requirements.txt
python bridge/picaphone_bridge.py
```

It prints a QR code to scan with the phone app, and then the camera shows up in your meeting app as OBS Virtual Camera, Unity Video Capture or Picaphone. The code is remembered, so the phone reconnects by itself next time. Type `f` and Enter to flip cameras, `t` for the torch and `q` to quit. `--resolution 720`, `1080`, `1440` or `2160`, `--fps 60` and `--bitrate 20` (in Mbps) ask for more, and `--help` lists the rest. Sound isn't passed on yet, so use the computer's microphone.

## Running your own signaling server

The viewer and the bridge use the free public PeerJS server to introduce the phone. To use your own, run a [PeerJS server](https://github.com/peers/peerjs-server) with `npx peerjs --port 9000` and open the viewer with `?host=your.host&port=443&path=/&secure=1`. The viewer remembers it and passes it to the phone in the QR code, and `?signal=default` goes back to the public one. Network camera mode doesn't use this at all.

## Limits

- Network camera mode and the desktop app only work on the same network as the phone, which keeps the camera private.
- The viewer has no relay server for very strict networks, so some mobile carriers and company networks can't connect. A TURN server can be added in `public/shared.js`.
- Sound only travels with the viewer, not in network camera mode or the bridge.
- The phone app is Android only. On an iPhone, use the web Camera page and keep it in front, since iOS stops the camera when the screen locks.
- A phone filming for hours gets warm, so take its case off, keep it out of the sun and use the dim button. The desktop app warns you when the phone gets hot.

## For developers

How it works, how to build and change each part, and where to fix things is in the [manual](MANUAL.md).
