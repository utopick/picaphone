# Picaphone

<img src="img/icon.png" alt="The Picaphone icon, a pixel-art camera with a big blue eye for a lens" width="128">

Picaphone turns an Android phone into a camera for your computer over Wi-Fi. Windows 11 can add it as a webcam with nothing to install. The desktop app for Windows, macOS and Linux finds it by itself, so you can control and record it from there, and a web viewer shows it in any browser or in OBS.

<table>
<tr>
<td width="25%"><img src="img/phone-home.png" alt="The phone app's home screen, with the Stream to a viewer and Network camera cards" width="100%"></td>
<td width="75%"><img src="img/desktop-phone.png" alt="The desktop app showing the phone's battery, temperature and Wi-Fi, a live preview of a guitar on a desk and the Record button" width="100%"></td>
</tr>
</table>

## Use it

1. Install the phone app from `android/` (the [guide](docs/GUIDE.md#the-phone-app) says how) and open it.
2. Tap **Start network camera**. The phone shows its address, the user `phonecam` and a password.
3. On the computer, do one of these:
   - On Windows 11, go to Settings → Bluetooth & devices → Cameras → Search for cameras, pick **Picaphone** and type the password. Teams, Zoom and the Camera app can then use it.
   - On any system, open the Picaphone desktop app. It finds the phone by itself and asks for the password once.

You can also open https://utopick.github.io/picaphone on a computer, choose **Viewer** and scan its QR code with the phone app. The phone then streams over WebRTC, with no password at all.

## What it does

The phone app streams its camera as a standard network camera (ONVIF and RTSP, H.264 at 1920×1080), so any program that understands IP cameras can use it. The desktop app shows the phone's battery, temperature and Wi-Fi signal. It gives you every camera control the phone has, from the lens and zoom to manual ISO, shutter, focus and white balance, and it records the phone to MP4 files in a small library.

<table>
<tr>
<td width="25%"><img src="img/phone-live.png" alt="The phone's live view with the status pill, the sign-in details and the round buttons for lens, rotate, stop, mirror and torch" width="100%"></td>
<td width="37%"><img src="img/desktop-controls.png" alt="The desktop app's framing, exposure, colour and picture controls" width="100%"></td>
<td width="38%"><img src="img/desktop-library.png" alt="The desktop app's recordings library with one recording and its thumbnail" width="100%"></td>
</tr>
</table>

Everything about using it is in the [guide](docs/GUIDE.md). Everything about how it works, how to build it and where to fix things is in the [manual](docs/MANUAL.md).

## Credits

- The web apps use [PeerJS](https://peerjs.com/) (MIT), and its free public server to introduce the two devices. The QR codes come from [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) (MIT).
- The Android app uses [Stream's WebRTC build for Android](https://github.com/GetStream/webrtc-android) (Apache 2.0, with WebRTC's own BSD license), [OkHttp](https://square.github.io/okhttp/) (Apache 2.0) and Google Play services' code scanner for the QR codes.
- The desktop app is built with [Electron](https://www.electronjs.org/) (MIT). It records with [ffmpeg](https://ffmpeg.org/) (LGPL/GPL), which ships inside the app through [ffmpeg-static](https://github.com/eugeneware/ffmpeg-static).
- The webcam bridge uses [aiortc](https://github.com/aiortc/aiortc) (BSD) and [pyvirtualcam](https://github.com/letmaik/pyvirtualcam) (GPL-2.0).
