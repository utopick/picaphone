package io.github.utopick.phonecam

import android.content.Context
import android.os.Build
import android.util.Base64
import android.util.Log
import java.io.BufferedInputStream
import java.net.DatagramPacket
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.MulticastSocket
import java.net.NetworkInterface
import java.net.ServerSocket
import java.net.Socket
import java.security.MessageDigest
import java.util.Calendar
import java.util.TimeZone
import java.util.UUID

private const val TAG = "PhoneCamNet"

/**
 * The small part of ONVIF Profile S that a viewer needs to find the camera and its RTSP stream: WS-Discovery on the
 * Wi-Fi, and the device and media SOAP calls over HTTP. Every request is logged, so `adb logcat -s PhoneCamNet`
 * shows what a client asked for that isn't answered yet.
 */
object Onvif {
    const val HTTP_PORT = 8000
    private val group = InetAddress.getByName("239.255.255.250")
    private var http: ServerSocket? = null
    private var discovery: MulticastSocket? = null
    private lateinit var appVersion: String

    // Calls ONVIF lets anyone make before logging in.
    private val open = setOf(
        "GetSystemDateAndTime", "GetCapabilities", "GetServices", "GetServiceCapabilities", "GetWsdlUrl",
        "GetHostname", "GetEndpointReference",
    )

    fun start(ctx: Context) {
        appVersion = ctx.packageManager.getPackageInfo(ctx.packageName, 0).versionName ?: "0"
        val ss = ServerSocket(HTTP_PORT)
        http = ss
        Thread({
            while (!ss.isClosed) {
                val s = runCatching { ss.accept() }.getOrNull() ?: break
                Thread({ runCatching { serve(s) }.onFailure { Log.w(TAG, "onvif", it) }; runCatching { s.close() } }, "onvif-client").start()
            }
        }, "onvif").start()

        val ms = MulticastSocket(3702)
        discovery = ms
        val wifi = NetworkInterface.getNetworkInterfaces().toList().firstOrNull { it.name.startsWith("wlan") && it.isUp }
        ms.joinGroup(InetSocketAddress(group, 3702), wifi)
        Thread({ discoveryLoop(ms) }, "ws-discovery").start()
        Thread({ runCatching { sendUdp(ms, hello(), group, 3702) } }, "ws-hello").start()
    }

    fun stop() {
        runCatching { http?.close() }; http = null
        runCatching { discovery?.close() }; discovery = null
    }

    // ---------- WS-Discovery ----------

    private const val DISCOVERY_NS = "xmlns:s=\"http://www.w3.org/2003/05/soap-envelope\" " +
        "xmlns:a=\"http://schemas.xmlsoap.org/ws/2004/08/addressing\" " +
        "xmlns:d=\"http://schemas.xmlsoap.org/ws/2005/04/discovery\" " +
        "xmlns:dn=\"http://www.onvif.org/ver10/network/wsdl\" xmlns:tds=\"http://www.onvif.org/ver10/device/wsdl\""

    private fun scopes() = "onvif://www.onvif.org/type/video_encoder onvif://www.onvif.org/Profile/Streaming " +
        "onvif://www.onvif.org/name/Picaphone onvif://www.onvif.org/hardware/${Build.MODEL.replace(' ', '_')}"

    private fun xaddr(ip: String?) = "http://${ip ?: NetCam.localIp()?.hostAddress}:$HTTP_PORT/onvif/device_service"

    private fun endpoint() = "<a:EndpointReference><a:Address>urn:uuid:${NetCam.uuid}</a:Address></a:EndpointReference>" +
        "<d:Types>dn:NetworkVideoTransmitter tds:Device</d:Types><d:Scopes>${scopes()}</d:Scopes>" +
        "<d:XAddrs>${xaddr(null)}</d:XAddrs><d:MetadataVersion>1</d:MetadataVersion>"

    private fun hello() = "<?xml version=\"1.0\" encoding=\"UTF-8\"?><s:Envelope $DISCOVERY_NS><s:Header>" +
        "<a:MessageID>urn:uuid:${UUID.randomUUID()}</a:MessageID><a:To>urn:schemas-xmlsoap-org:ws:2005:04:discovery</a:To>" +
        "<a:Action>http://schemas.xmlsoap.org/ws/2005/04/discovery/Hello</a:Action></s:Header>" +
        "<s:Body><d:Hello>${endpoint()}</d:Hello></s:Body></s:Envelope>"

    private fun probeMatches(relatesTo: String) = "<?xml version=\"1.0\" encoding=\"UTF-8\"?><s:Envelope $DISCOVERY_NS><s:Header>" +
        "<a:MessageID>urn:uuid:${UUID.randomUUID()}</a:MessageID><a:RelatesTo>$relatesTo</a:RelatesTo>" +
        "<a:To>http://schemas.xmlsoap.org/ws/2004/08/addressing/role/anonymous</a:To>" +
        "<a:Action>http://schemas.xmlsoap.org/ws/2005/04/discovery/ProbeMatches</a:Action></s:Header>" +
        "<s:Body><d:ProbeMatches><d:ProbeMatch>${endpoint()}</d:ProbeMatch></d:ProbeMatches></s:Body></s:Envelope>"

    private fun sendUdp(ms: MulticastSocket, text: String, to: InetAddress, port: Int) {
        val b = text.toByteArray()
        ms.send(DatagramPacket(b, b.size, to, port))
    }

    private fun discoveryLoop(ms: MulticastSocket) {
        val buf = ByteArray(65536)
        while (!ms.isClosed) {
            val p = DatagramPacket(buf, buf.size)
            runCatching { ms.receive(p) }.getOrNull() ?: break
            val text = String(p.data, 0, p.length)
            if (!Regex("<(\\w+:)?Probe[\\s>]").containsMatchIn(text)) continue
            val id = tag(text, "MessageID") ?: continue
            Log.i(TAG, "WS-Discovery probe from ${p.address.hostAddress}")
            runCatching { sendUdp(ms, probeMatches(id), p.address, p.port) }.onFailure { Log.w(TAG, "probe reply", it) }
        }
    }

    // ---------- SOAP over HTTP ----------

    private fun serve(sock: Socket) {
        val inp = BufferedInputStream(sock.getInputStream())
        val head = StringBuilder()
        while (!head.endsWith("\r\n\r\n")) {
            val c = inp.read(); if (c < 0) return
            head.append(c.toChar())
        }
        val lines = head.lines()
        val method = lines[0].substringBefore(' ')
        val uri = lines[0].split(' ').getOrElse(1) { "/" }
        val headers = lines.drop(1).filter { ':' in it }
            .associate { it.substringBefore(':').trim().lowercase() to it.substringAfter(':').trim() }
        val len = headers["content-length"]?.toIntOrNull() ?: 0
        val body = ByteArray(len)
        var got = 0
        while (got < len) { val n = inp.read(body, got, len - got); if (n < 0) break; got += n }
        val xml = String(body, 0, got)

        // The camera control page and its API (Controls.kt), behind the same login.
        if (method == "GET" || uri.startsWith("/api/")) {
            val out = sock.getOutputStream()
            if (!NetCam.authorized(method, headers["authorization"])) {
                out.write(("HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: ${NetCam.digestChallenge()}\r\n" +
                    "Content-Length: 0\r\nConnection: close\r\n\r\n").toByteArray())
                out.flush()
                return
            }
            val (type, data) = runCatching { Controls.http(method, uri, xml) }
                .getOrElse { Log.w(TAG, "control", it); "text/plain" to "Error: ${it.message}".toByteArray() }
            out.write(("HTTP/1.1 200 OK\r\nContent-Type: $type\r\nContent-Length: ${data.size}\r\n" +
                "Cache-Control: no-store\r\nConnection: close\r\n\r\n").toByteArray())
            out.write(data); out.flush()
            return
        }

        val action = Regex("<(?:\\w+:)?Body[^>]*>\\s*<(?:\\w+:)?(\\w+)").find(xml)?.groupValues?.get(1) ?: ""
        val ok = action in open || wsseOk(xml) || NetCam.authorized(method, headers["authorization"])
        Log.i(TAG, "ONVIF $action from ${sock.inetAddress.hostAddress}${if (ok) "" else " (not signed in)"}")
        if (!ok) { // what the client sent to sign in, for debugging new clients
            Log.i(TAG, "  auth header: ${headers["authorization"]}")
            Regex("<(?:\\w+:)?Security[\\s>].*?</(?:\\w+:)?Security>", RegexOption.DOT_MATCHES_ALL).find(xml)
                ?.let { Log.i(TAG, "  ws-security: ${it.value.replace(Regex(">${NetCam.password}<"), ">(password in clear)<")}") }
        }
        val out = sock.getOutputStream()
        fun send(code: String, soap: String, extra: String = "") {
            val b = soap.toByteArray()
            out.write(("HTTP/1.1 $code\r\nContent-Type: application/soap+xml; charset=utf-8\r\nContent-Length: ${b.size}\r\n" +
                "Connection: close\r\n$extra\r\n").toByteArray())
            out.write(b); out.flush()
        }
        if (!ok) {
            send("401 Unauthorized", fault("s:Sender", "ter:NotAuthorized", "Sign in as ${NetCam.USER}"),
                "WWW-Authenticate: ${NetCam.digestChallenge()}\r\n")
            return
        }
        val reply = answer(action, xml, sock.localAddress.hostAddress)
        if (reply == null) {
            Log.w(TAG, "ONVIF $action is not supported")
            send("400 Bad Request", fault("s:Receiver", "ter:ActionNotSupported", "$action is not supported"))
        } else send("200 OK", envelope(reply))
    }

    /** WS-Security UsernameToken, as ONVIF clients send it (PasswordDigest = Base64(SHA-1(nonce + created + password))). */
    private fun wsseOk(xml: String): Boolean {
        if (tag(xml, "Username") != NetCam.USER) return false
        val pw = tag(xml, "Password") ?: return false
        if (!xml.contains("PasswordDigest")) return pw == NetCam.password
        val nonce = Base64.decode(tag(xml, "Nonce") ?: return false, Base64.DEFAULT)
        val created = tag(xml, "Created") ?: return false
        // shortcut: no check that "created" is recent (replay protection), fine on a home Wi-Fi.
        val d = MessageDigest.getInstance("SHA-1").digest(nonce + created.toByteArray() + NetCam.password.toByteArray())
        return Base64.encodeToString(d, Base64.NO_WRAP) == pw
    }

    private fun tag(xml: String, name: String) =
        Regex("<(?:\\w+:)?$name(?:\\s[^>]*)?>([^<]*)</").find(xml)?.groupValues?.get(1)?.trim()

    private fun envelope(body: String) = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>" +
        "<s:Envelope xmlns:s=\"http://www.w3.org/2003/05/soap-envelope\" xmlns:tds=\"http://www.onvif.org/ver10/device/wsdl\" " +
        "xmlns:trt=\"http://www.onvif.org/ver10/media/wsdl\" xmlns:tt=\"http://www.onvif.org/ver10/schema\" " +
        "xmlns:ter=\"http://www.onvif.org/ver10/error\"><s:Body>$body</s:Body></s:Envelope>"

    private fun fault(code: String, sub: String, text: String) = envelope(
        "<s:Fault><s:Code><s:Value>$code</s:Value><s:Subcode><s:Value>$sub</s:Value></s:Subcode></s:Code>" +
            "<s:Reason><s:Text xml:lang=\"en\">$text</s:Text></s:Reason></s:Fault>"
    )

    private const val W = NetCam.WIDTH
    private const val H = NetCam.HEIGHT
    private fun version() = "<tt:Major>2</tt:Major><tt:Minor>5</tt:Minor>"
    private fun resolution() = "<tt:Resolution><tt:Width>$W</tt:Width><tt:Height>$H</tt:Height></tt:Resolution>"

    private fun sourceConfig(el: String) = "<$el token=\"vsc\"><tt:Name>Camera</tt:Name><tt:UseCount>1</tt:UseCount>" +
        "<tt:SourceToken>vs</tt:SourceToken><tt:Bounds x=\"0\" y=\"0\" width=\"$W\" height=\"$H\"/></$el>"

    private fun encoderConfig(el: String) = "<$el token=\"vec\"><tt:Name>H.264</tt:Name><tt:UseCount>1</tt:UseCount>" +
        "<tt:Encoding>H264</tt:Encoding>${resolution()}<tt:Quality>5</tt:Quality>" +
        "<tt:RateControl><tt:FrameRateLimit>${NetCam.FPS}</tt:FrameRateLimit><tt:EncodingInterval>1</tt:EncodingInterval>" +
        "<tt:BitrateLimit>${NetCam.BITRATE / 1000}</tt:BitrateLimit></tt:RateControl>" +
        "<tt:H264><tt:GovLength>${NetCam.FPS}</tt:GovLength><tt:H264Profile>${NetCam.h264Profile()}</tt:H264Profile></tt:H264>" +
        "<tt:Multicast><tt:Address><tt:Type>IPv4</tt:Type><tt:IPv4Address>0.0.0.0</tt:IPv4Address></tt:Address>" +
        "<tt:Port>0</tt:Port><tt:TTL>0</tt:TTL><tt:AutoStart>false</tt:AutoStart></tt:Multicast>" +
        "<tt:SessionTimeout>PT60S</tt:SessionTimeout></$el>"

    private fun profile(el: String) = "<$el token=\"main\" fixed=\"true\"><tt:Name>Picaphone</tt:Name>" +
        sourceConfig("tt:VideoSourceConfiguration") + encoderConfig("tt:VideoEncoderConfiguration") + "</$el>"

    private fun answer(action: String, xml: String, ip: String?): String? {
        val url = xaddr(ip)
        return when (action) {
            "GetSystemDateAndTime" -> {
                val c = Calendar.getInstance(TimeZone.getTimeZone("UTC"))
                "<tds:GetSystemDateAndTimeResponse><tds:SystemDateAndTime><tt:DateTimeType>NTP</tt:DateTimeType>" +
                    "<tt:DaylightSavings>false</tt:DaylightSavings><tt:TimeZone><tt:TZ>UTC0</tt:TZ></tt:TimeZone><tt:UTCDateTime>" +
                    "<tt:Time><tt:Hour>${c.get(Calendar.HOUR_OF_DAY)}</tt:Hour><tt:Minute>${c.get(Calendar.MINUTE)}</tt:Minute>" +
                    "<tt:Second>${c.get(Calendar.SECOND)}</tt:Second></tt:Time><tt:Date><tt:Year>${c.get(Calendar.YEAR)}</tt:Year>" +
                    "<tt:Month>${c.get(Calendar.MONTH) + 1}</tt:Month><tt:Day>${c.get(Calendar.DAY_OF_MONTH)}</tt:Day></tt:Date>" +
                    "</tt:UTCDateTime></tds:SystemDateAndTime></tds:GetSystemDateAndTimeResponse>"
            }
            "GetDeviceInformation" -> "<tds:GetDeviceInformationResponse><tds:Manufacturer>Picaphone</tds:Manufacturer>" +
                "<tds:Model>${Build.MODEL}</tds:Model><tds:FirmwareVersion>$appVersion</tds:FirmwareVersion>" +
                "<tds:SerialNumber>${NetCam.uuid.take(8)}</tds:SerialNumber><tds:HardwareId>Android</tds:HardwareId>" +
                "</tds:GetDeviceInformationResponse>"
            "GetCapabilities" -> "<tds:GetCapabilitiesResponse><tds:Capabilities>" +
                "<tt:Device><tt:XAddr>$url</tt:XAddr><tt:System><tt:DiscoveryResolve>false</tt:DiscoveryResolve>" +
                "<tt:DiscoveryBye>false</tt:DiscoveryBye><tt:RemoteDiscovery>false</tt:RemoteDiscovery><tt:SystemBackup>false</tt:SystemBackup>" +
                "<tt:SystemLogging>false</tt:SystemLogging><tt:FirmwareUpgrade>false</tt:FirmwareUpgrade>" +
                "<tt:SupportedVersions>${version()}</tt:SupportedVersions></tt:System></tt:Device>" +
                "<tt:Media><tt:XAddr>$url</tt:XAddr><tt:StreamingCapabilities><tt:RTPMulticast>false</tt:RTPMulticast>" +
                "<tt:RTP_TCP>true</tt:RTP_TCP><tt:RTP_RTSP_TCP>true</tt:RTP_RTSP_TCP></tt:StreamingCapabilities></tt:Media>" +
                "</tds:Capabilities></tds:GetCapabilitiesResponse>"
            "GetServices" -> "<tds:GetServicesResponse>" +
                listOf("http://www.onvif.org/ver10/device/wsdl", "http://www.onvif.org/ver10/media/wsdl").joinToString("") {
                    "<tds:Service><tds:Namespace>$it</tds:Namespace><tds:XAddr>$url</tds:XAddr><tds:Version>${version()}</tds:Version></tds:Service>"
                } + "</tds:GetServicesResponse>"
            "GetServiceCapabilities" -> if ("media/wsdl" in xml)
                "<trt:GetServiceCapabilitiesResponse><trt:Capabilities SnapshotUri=\"false\" Rotation=\"false\">" +
                    "<trt:ProfileCapabilities MaximumNumberOfProfiles=\"1\"/><trt:StreamingCapabilities RTPMulticast=\"false\" " +
                    "RTP_TCP=\"true\" RTP_RTSP_TCP=\"true\"/></trt:Capabilities></trt:GetServiceCapabilitiesResponse>"
            else "<tds:GetServiceCapabilitiesResponse><tds:Capabilities><tds:Network/>" +
                "<tds:Security UsernameToken=\"true\" HttpDigest=\"true\"/><tds:System/>" +
                "</tds:Capabilities></tds:GetServiceCapabilitiesResponse>"
            "GetScopes" -> "<tds:GetScopesResponse>" + scopes().split(' ').joinToString("") {
                "<tds:Scopes><tt:ScopeDef>Fixed</tt:ScopeDef><tt:ScopeItem>$it</tt:ScopeItem></tds:Scopes>"
            } + "</tds:GetScopesResponse>"
            "GetHostname" -> "<tds:GetHostnameResponse><tds:HostnameInformation><tt:FromDHCP>true</tt:FromDHCP>" +
                "<tt:Name>Picaphone</tt:Name></tds:HostnameInformation></tds:GetHostnameResponse>"
            "GetNetworkProtocols" -> "<tds:GetNetworkProtocolsResponse>" +
                listOf("HTTP" to HTTP_PORT, "RTSP" to NetCam.RTSP_PORT).joinToString("") { (n, p) ->
                    "<tds:NetworkProtocols><tt:Name>$n</tt:Name><tt:Enabled>true</tt:Enabled><tt:Port>$p</tt:Port></tds:NetworkProtocols>"
                } + "</tds:GetNetworkProtocolsResponse>"
            "GetVideoEncoderConfigurationOptions" -> "<trt:GetVideoEncoderConfigurationOptionsResponse><trt:Options>" +
                "<tt:QualityRange><tt:Min>1</tt:Min><tt:Max>5</tt:Max></tt:QualityRange><tt:H264>" +
                "<tt:ResolutionsAvailable><tt:Width>$W</tt:Width><tt:Height>$H</tt:Height></tt:ResolutionsAvailable>" +
                "<tt:GovLengthRange><tt:Min>${NetCam.FPS}</tt:Min><tt:Max>${NetCam.FPS}</tt:Max></tt:GovLengthRange>" +
                "<tt:FrameRateRange><tt:Min>${NetCam.FPS}</tt:Min><tt:Max>${NetCam.FPS}</tt:Max></tt:FrameRateRange>" +
                "<tt:EncodingIntervalRange><tt:Min>1</tt:Min><tt:Max>1</tt:Max></tt:EncodingIntervalRange>" +
                "<tt:H264ProfilesSupported>${NetCam.h264Profile()}</tt:H264ProfilesSupported></tt:H264>" +
                "</trt:Options></trt:GetVideoEncoderConfigurationOptionsResponse>"
            // The stream is fixed (1080p30 H.264): accept a client's settings without changing anything.
            "SetVideoEncoderConfiguration" -> "<trt:SetVideoEncoderConfigurationResponse/>"
            "SetVideoSourceConfiguration" -> "<trt:SetVideoSourceConfigurationResponse/>"
            "GetGuaranteedNumberOfVideoEncoderInstances" -> "<trt:GetGuaranteedNumberOfVideoEncoderInstancesResponse>" +
                "<trt:TotalNumber>1</trt:TotalNumber><trt:H264>1</trt:H264></trt:GetGuaranteedNumberOfVideoEncoderInstancesResponse>"
            // No audio.
            "GetAudioSources" -> "<trt:GetAudioSourcesResponse/>"
            "GetAudioSourceConfigurations" -> "<trt:GetAudioSourceConfigurationsResponse/>"
            "GetAudioEncoderConfigurations" -> "<trt:GetAudioEncoderConfigurationsResponse/>"
            "GetProfiles" -> "<trt:GetProfilesResponse>${profile("trt:Profiles")}</trt:GetProfilesResponse>"
            "GetProfile" -> "<trt:GetProfileResponse>${profile("trt:Profile")}</trt:GetProfileResponse>"
            "GetVideoSources" -> "<trt:GetVideoSourcesResponse><trt:VideoSources token=\"vs\"><tt:Framerate>${NetCam.FPS}</tt:Framerate>" +
                "${resolution()}</trt:VideoSources></trt:GetVideoSourcesResponse>"
            "GetVideoSourceConfigurations" -> "<trt:GetVideoSourceConfigurationsResponse>${sourceConfig("trt:Configurations")}" +
                "</trt:GetVideoSourceConfigurationsResponse>"
            "GetVideoSourceConfiguration" -> "<trt:GetVideoSourceConfigurationResponse>${sourceConfig("trt:Configuration")}" +
                "</trt:GetVideoSourceConfigurationResponse>"
            "GetVideoEncoderConfigurations" -> "<trt:GetVideoEncoderConfigurationsResponse>${encoderConfig("trt:Configurations")}" +
                "</trt:GetVideoEncoderConfigurationsResponse>"
            "GetVideoEncoderConfiguration" -> "<trt:GetVideoEncoderConfigurationResponse>${encoderConfig("trt:Configuration")}" +
                "</trt:GetVideoEncoderConfigurationResponse>"
            "GetStreamUri" -> "<trt:GetStreamUriResponse><trt:MediaUri><tt:Uri>rtsp://$ip:${NetCam.RTSP_PORT}/live</tt:Uri>" +
                "<tt:InvalidAfterConnect>false</tt:InvalidAfterConnect><tt:InvalidAfterReboot>false</tt:InvalidAfterReboot>" +
                "<tt:Timeout>PT0S</tt:Timeout></trt:MediaUri></trt:GetStreamUriResponse>"
            else -> null
        }
    }
}
