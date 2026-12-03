// Finding Picaphone phones on the network and talking to them.
// Phones in network camera mode answer ONVIF WS-Discovery probes and serve their control API on port 8000,
// behind HTTP Digest sign-in (user "phonecam", the password shown on the phone).
const dgram = require('dgram');
const http = require('http');
const crypto = require('crypto');

const USER = 'phonecam';
const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');

/** Probe the network for ONVIF cameras for [ms] and return the Picaphone ones: [{ id, host, port, model }]. */
function discover(ms = 2000) {
  return new Promise((resolve) => {
    const found = new Map();
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const probe = `<?xml version="1.0" encoding="UTF-8"?>
<e:Envelope xmlns:e="http://www.w3.org/2003/05/soap-envelope" xmlns:w="http://schemas.xmlsoap.org/ws/2004/08/addressing" xmlns:d="http://schemas.xmlsoap.org/ws/2005/04/discovery" xmlns:dn="http://www.onvif.org/ver10/network/wsdl">
<e:Header><w:MessageID>uuid:${crypto.randomUUID()}</w:MessageID><w:To e:mustUnderstand="true">urn:schemas-xmlsoap-org:ws:2005:04:discovery</w:To><w:Action e:mustUnderstand="true">http://schemas.xmlsoap.org/ws/2005/04/discovery/Probe</w:Action></e:Header>
<e:Body><d:Probe><d:Types>dn:NetworkVideoTransmitter</d:Types></d:Probe></e:Body></e:Envelope>`;
    sock.on('message', (msg) => {
      const xml = msg.toString();
      const tag = (name) => (xml.match(new RegExp(`<(?:\\w+:)?${name}[^>]*>([^<]*)<`)) || [])[1] || '';
      const scopes = tag('Scopes');
      if (!/\/name\/(Picaphone|PhoneCam)\b/.test(scopes)) return; // some other camera (PhoneCam is the old name)
      try {
        const url = new URL(tag('XAddrs').trim().split(/\s+/)[0]);
        const id = tag('Address').replace(/^urn:uuid:/, '') || url.hostname;
        const model = ((scopes.match(/\/hardware\/(\S+)/) || [])[1] || '').replace(/_/g, ' ');
        found.set(id, { id, host: url.hostname, port: +url.port || 80, model });
      } catch { /* a reply without a usable address */ }
    });
    sock.on('error', () => { try { sock.close(); } catch {} resolve([...found.values()]); });
    sock.bind(0, () => {
      const buf = Buffer.from(probe);
      // Sent twice: multicast over Wi-Fi drops packets now and then.
      sock.send(buf, 3702, '239.255.255.250');
      setTimeout(() => sock.send(buf, 3702, '239.255.255.250'), 300);
    });
    setTimeout(() => { try { sock.close(); } catch {} resolve([...found.values()]); }, ms);
  });
}

// The last Digest challenge from each host, so later requests sign in on the first try.
const challenges = new Map();
let nc = 0;

function authHeader(host, method, path, password) {
  const ch = challenges.get(host);
  if (!ch) return undefined;
  const cnonce = crypto.randomBytes(8).toString('hex');
  const count = (++nc).toString(16).padStart(8, '0');
  const ha1 = md5(`${USER}:${ch.realm}:${password}`);
  const ha2 = md5(`${method}:${path}`);
  const response = ch.qop
    ? md5(`${ha1}:${ch.nonce}:${count}:${cnonce}:auth:${ha2}`)
    : md5(`${ha1}:${ch.nonce}:${ha2}`);
  return `Digest username="${USER}", realm="${ch.realm}", nonce="${ch.nonce}", uri="${path}", response="${response}"` +
    (ch.qop ? `, qop=auth, nc=${count}, cnonce="${cnonce}"` : '');
}

function once(phone, method, path, body) {
  return new Promise((resolve, reject) => {
    const headers = {};
    const auth = authHeader(phone.host, method, path, phone.password || '');
    if (auth) headers.Authorization = auth;
    // With a length the body goes in one piece: the phone's small server doesn't read chunked bodies.
    if (body !== undefined) Object.assign(headers, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
    const req = http.request({ host: phone.host, port: phone.port || 8000, method, path, headers, timeout: 5000 }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'] || '', data: Buffer.concat(chunks), challenge: res.headers['www-authenticate'] }));
    });
    req.on('timeout', () => req.destroy(new Error('The phone did not answer')));
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

/** One API call to a phone, signing in with Digest. Resolves to { status, type, data }. */
async function request(phone, method, path, body) {
  const r = await once(phone, method, path, body);
  if (r.status !== 401 || !/^Digest/i.test(r.challenge || '')) return r;
  // Sign in with the challenge and retry once; a second 401 means a wrong password.
  const p = (k) => (r.challenge.match(new RegExp(`${k}="([^"]*)"`)) || [])[1];
  challenges.set(phone.host, { realm: p('realm'), nonce: p('nonce'), qop: /qop=/.test(r.challenge) });
  return once(phone, method, path, body);
}

const rtspUrl = (phone) => `rtsp://${USER}:${encodeURIComponent(phone.password || '')}@${phone.host}:8554/live`;

module.exports = { discover, request, rtspUrl, USER };
