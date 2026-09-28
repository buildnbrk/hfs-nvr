#!/usr/bin/env python3
"""
ONVIF probe for HFS-NVR.

Answers, from a machine that can actually reach the camera, the questions the
dashboard cannot answer on its own:

  * does this camera speak ONVIF at all, and on which port?
  * does its ONVIF expose a Media service? a PTZ service?
  * what stream URLs does the camera itself report (GetStreamUri)?
  * optionally: can ffmpeg decode one of them?

Run it on the HFS host, next to the camera. Python 3 standard library only --
no pip install, nothing to build:

    python3 onvif-probe.py 192.168.1.142 --user rsmc --pass au47ak
    python3 onvif-probe.py 192.168.1.142 --user rsmc --pass au47ak --ffprobe

The password is never printed, and the stream URLs are printed with any login
stripped out, so the output is safe to paste into a bug report.

Reading the result:

    PTZ service: YES   -> the HFS-NVR PTZ page can drive this camera. Tick PTZ
                          on the camera row and paste a stream URL below.
    PTZ service: no    -> this camera's ONVIF is streaming-only (common on
                          Xiongmai / iCSee firmware). The arrow pad cannot work;
                          use the maker's app to pan it.
    no ONVIF answer    -> the stream URL has to be entered by hand. The RTSP
                          paths most cameras use are tried last (--ffprobe).
"""

import argparse
import base64
import hashlib
import os
import subprocess
import sys
import urllib.error
import urllib.request

WSSE_NS = ("http://docs.oasis-open.org/wss/2004/01/"
           "oasis-200401-wss-wssecurity-secext-1.0.xsd")
WSU_NS = ("http://docs.oasis-open.org/wss/2004/01/"
          "oasis-200401-wss-wssecurity-utility-1.0.xsd")
PASSWORD_TYPE = ("http://docs.oasis-open.org/wss/2004/01/"
                 "oasis-200401-wss-username-token-profile-1.0#PasswordDigest")
NONCE_TYPE = ("http://docs.oasis-open.org/wss/2004/01/"
              "oasis-200401-wss-soap-message-security-1.0#Base64Binary")

DEVICE_NS = "http://www.onvif.org/ver10/device/wsdl"
MEDIA_NS = "http://www.onvif.org/ver10/media/wsdl"
PTZ_NS = "http://www.onvif.org/ver20/ptz/wsdl"
SCHEMA_NS = "http://www.onvif.org/ver10/schema"

DEFAULT_PORTS = [80, 8899, 8000, 8080, 2020]


# --------------------------------------------------------------------------
# tiny XML helpers -- the replies are small and fixed-shape, and this keeps the
# whole tool dependency-free (the same reasoning as the plugin itself)
# --------------------------------------------------------------------------
def tag(xml, name):
    """First <name>...</name>, with or without a namespace prefix."""
    import re
    m = re.search(r"<(?:[\w.-]+:)?" + name + r"\b[^>]*>(.*?)</(?:[\w.-]+:)?" + name + r">",
                  xml or "", re.S | re.I)
    return m.group(1).strip() if m else ""


def attr(xml, name, attribute):
    import re
    m = re.search(r"<(?:[\w.-]+:)?" + name + r"\b[^>]*\b" + attribute + r"=\"([^\"]*)\"",
                  xml or "", re.I)
    return m.group(1) if m else ""


def fault_text(xml):
    if not xml or "Fault" not in xml:
        return ""
    import re
    body = xml
    reason = tag(tag(body, "Reason"), "Text") or tag(body, "faultstring") or tag(body, "Fault")
    return re.sub(r"\s+", " ", re.sub(r"<[^>]*>", " ", reason)).strip()[:200]


def strip_creds(url):
    """Mask the login in a stream URL.

    Cameras hand their stream URL back with the credentials included, in one of
    two places: as user:pass@ before the host, or -- on Xiongmai/iCSee-style
    firmware -- inside the path as user=NAME_password=PASS_... The second form is
    why this masks a password= field as well: only stripping the userinfo would
    print the camera's password into what is supposed to be pasteable output.
    """
    import re
    out = re.sub(r"^([a-z][a-z0-9+.-]*://)[^/@\s]*@", r"\1", url or "", flags=re.I)
    return re.sub(r"([?&_]password=)[^&_\s]*", r"\1***", out, flags=re.I)


# --------------------------------------------------------------------------
# SOAP
# --------------------------------------------------------------------------
def envelope(body, user, password):
    header = ""
    if user:
        nonce = os.urandom(16)
        created = datetime_utc()
        digest = base64.b64encode(
            hashlib.sha1(nonce + created.encode() + password.encode()).digest()
        ).decode()
        header = (
            "<s:Header>"
            f'<wsse:Security s:mustUnderstand="1" xmlns:wsse="{WSSE_NS}" xmlns:wsu="{WSU_NS}">'
            "<wsse:UsernameToken>"
            f"<wsse:Username>{xml_escape(user)}</wsse:Username>"
            f'<wsse:Password Type="{PASSWORD_TYPE}">{digest}</wsse:Password>'
            f'<wsse:Nonce EncodingType="{NONCE_TYPE}">{base64.b64encode(nonce).decode()}</wsse:Nonce>'
            f"<wsu:Created>{created}</wsu:Created>"
            "</wsse:UsernameToken></wsse:Security></s:Header>"
        )
    return (
        '<?xml version="1.0" encoding="utf-8"?>'
        '<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope"'
        f' xmlns:tds="{DEVICE_NS}" xmlns:trt="{MEDIA_NS}"'
        f' xmlns:tptz="{PTZ_NS}" xmlns:tt="{SCHEMA_NS}">'
        f"{header}<s:Body>{body}</s:Body></s:Envelope>"
    )


# Entities are assembled from parts so this file never has to contain a literal
# entity sequence: an editor that decodes them silently corrupts the source, and
# """ collapsing to "" is enough to break the whole file.
ENT = {
    "&": "&" + "amp;",
    "<": "&" + "lt;",
    ">": "&" + "gt;",
    '"': "&" + "quot;",
    "'": "&" + "apos;",
}


def xml_escape(s):
    return "".join(ENT.get(ch, ch) for ch in str(s))


def sibling_service(device_url, name):
    """.../device_service -> .../<name>, the layout ONVIF firmware usually uses."""
    import re
    return re.sub(r"/[^/]*$", "/" + name, device_url or "")


def is_capabilities(xml):
    """HTTP 200 is not proof of ONVIF: a camera web UI also answers 200, but with
    HTML. This is the check that stops the port sweep from stopping on the web
    port and reporting that the camera has no ONVIF media service."""
    return "GetCapabilitiesResponse" in (xml or "")


def datetime_utc():
    import datetime
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")


def soap(url, body, user, password, timeout):
    """One ONVIF call. Returns (status, text); status 0 means it never answered."""
    data = envelope(body, user, password).encode("utf-8")
    req = urllib.request.Request(url, data=data, method="POST")
    req.add_header("Content-Type", "application/soap+xml; charset=utf-8")
    req.add_header("User-Agent", "hfs-nvr-probe")
    if user:
        req.add_header("Authorization",
                       "Basic " + base64.b64encode(f"{user}:{password}".encode()).decode())
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", "replace")
    except Exception as e:                      # noqa: BLE001 - report, never crash
        return 0, f"{type(e).__name__}: {e}"


def get_capabilities(url, user, password, timeout):
    return soap(url, "<tds:GetCapabilities><tds:Category>All</tds:Category>"
                     "</tds:GetCapabilities>", user, password, timeout)


def get_profiles(media_url, user, password, timeout):
    return soap(media_url, "<trt:GetProfiles/>", user, password, timeout)


def get_stream_uri(media_url, token, user, password, timeout):
    body = ("<trt:GetStreamUri><trt:StreamSetup>"
            "<tt:Stream>RTP-Unicast</tt:Stream>"
            "<tt:Transport><tt:Protocol>RTSP</tt:Protocol></tt:Transport>"
            "</trt:StreamSetup>"
            f"<trt:ProfileToken>{xml_escape(token)}</trt:ProfileToken>"
            "</trt:GetStreamUri>")
    return soap(media_url, body, user, password, timeout)


def parse_profiles(xml):
    import re
    out = []
    for m in re.finditer(r"<(?:[\w.-]+:)?Profiles\b([^>]*)>(.*?)</(?:[\w.-]+:)?Profiles>",
                         xml or "", re.S | re.I):
        head, body = m.group(1), m.group(2)
        token = re.search(r'\btoken="([^"]+)"', head, re.I)
        resolution = tag(body, "Resolution")
        out.append({
            "token": token.group(1) if token else "",
            "name": tag(body, "Name") or (token.group(1) if token else ""),
            "width": tag(resolution, "Width"),
            "height": tag(resolution, "Height"),
            "ptz": bool(re.search(r"<(?:[\w.-]+:)?PTZConfiguration\b", body, re.I)),
        })
    return out


# --------------------------------------------------------------------------
def ffprobe_test(url, transport, seconds=8):
    """Optional: can ffmpeg decode this URL? Talks to the camera, not the plugin."""
    if not url:
        return None
    args = ["ffprobe", "-v", "error", "-rtsp_transport", transport,
            "-i", url, "-show_entries",
            "stream=codec_type,codec_name,width,height", "-of", "default=noprint_wrappers=1"]
    try:
        r = subprocess.run(args, capture_output=True, text=True, timeout=seconds + 6)
    except FileNotFoundError:
        return "ffprobe is not installed here"
    except subprocess.TimeoutExpired:
        return "no answer within %ds" % (seconds + 6)
    if r.returncode == 0:
        return "OK\n" + r.stdout.strip()
    return "FAILED\n" + (r.stderr.strip() or "no output")[-600:]


def main():
    ap = argparse.ArgumentParser(description="ONVIF probe for HFS-NVR cameras")
    ap.add_argument("host", help="camera address, e.g. 192.168.1.142")
    ap.add_argument("--user", default="", help="ONVIF username")
    ap.add_argument("--pass", dest="password", default="", help="ONVIF password")
    ap.add_argument("--port", type=int, action="append", default=None,
                    help="ONVIF port to try (repeatable; default 80 8899 8000 8080 2020)")
    ap.add_argument("--timeout", type=float, default=5.0, help="seconds per request")
    ap.add_argument("--rtsp-transport", default="tcp", choices=["tcp", "udp"])
    ap.add_argument("--ffprobe", action="store_true",
                    help="also try to decode each stream URL with ffprobe")
    ap.add_argument("--paths", action="store_true",
                    help="also try the usual RTSP paths with ffprobe when ONVIF is absent")
    args = ap.parse_args()

    ports = args.port or DEFAULT_PORTS
    print(f"camera {args.host}   user {args.user or '(none)'}   "
          f"ports {' '.join(str(p) for p in ports)}")

    found = None
    for port in ports:
        url = f"http://{args.host}:{port}/onvif/device_service"
        status, text = get_capabilities(url, args.user, args.password, args.timeout)
        if status == 0:
            print(f"  [{port}] no answer      ({text})")
            continue
        fault = fault_text(text)
        if not is_capabilities(text) and not fault:
            body = tag(text, "Body") if "<" in text else text
            print(f"  [{port}] answered HTTP {status}, but that is not an ONVIF reply "
                  f"({body.strip()[:80]!r})")
            continue
        if fault:
            print(f"  [{port}] answered HTTP {status}: {fault}")
            continue
        print(f"  [{port}] ONVIF OK        {url}")
        found = (port, url, text)
        break

    if not found:
        print("\nRESULT: no ONVIF answer on any of those ports.")
        print("  The camera either has ONVIF switched off, or serves it on a port not "
              "tried (add --port N). The stream URL has to be entered by hand.")
        if args.ffprobe or args.paths:
            print("\n  Usual RTSP paths for this class of camera "
                  "(main then sub stream):")
            for path in ("/onvif1", "/onvif2", "/stream1", "/stream2",
                         "/live/ch00_0", "/cam/realmonitor?channel=1&subtype=0",
                         "/Streaming/Channels/101", "/h264Preview_01_main"):
                url = f"rtsp://{args.user}:{args.password}@{args.host}:554{path}"
                verdict = ffprobe_test(url, args.rtsp_transport)
                first = (verdict or "").splitlines()[0]
                print(f"    {'PASS' if first == 'OK' else 'fail'}  {path}"
                      f"{'   ' + first if first != 'OK' else ''}")
        return 1

    port, url, text = found
    body = tag(text, "Body") or text
    # Some firmware omits the Media XAddr even though the service sits right next
    # to the device one, so fall back to the sibling path. PTZ is never invented:
    # that block is the authoritative "this camera can be moved" signal.
    media = tag(tag(body, "Media"), "XAddr") or sibling_service(url, "media_service")
    ptz = tag(tag(body, "PTZ"), "XAddr")
    print(f"\n  Media service : {strip_creds(media) or '(not advertised)'}")
    print(f"  PTZ service   : {strip_creds(ptz) or '(not advertised)'}")

    if media:
        status, profiles_xml = get_profiles(media, args.user, args.password, args.timeout)
        profiles = parse_profiles(profiles_xml) if status else []
        if not profiles:
            print(f"  profiles      : could not read them "
                  f"({fault_text(profiles_xml) or 'HTTP %s' % status})")
        for p in profiles:
            size = f" {p['width']}x{p['height']}" if p["width"] else ""
            print(f"\n  profile {p['name']!r}{size}"
                  f"{'  (carries a PTZ configuration)' if p['ptz'] else ''}")
            status, uri_xml = get_stream_uri(media, p["token"], args.user,
                                             args.password, args.timeout)
            if status and tag(uri_xml, "Uri"):
                uri = tag(uri_xml, "Uri")
                print(f"    stream URL : {strip_creds(uri)}")
                if args.ffprobe:
                    verdict = ffprobe_test(uri, args.rtsp_transport)
                    for line in (verdict or "").splitlines():
                        print(f"    {line}")
            else:
                print(f"    stream URL : FAILED "
                      f"({fault_text(uri_xml) or 'HTTP %s' % status})")

    print("\nRESULT:")
    if ptz:
        print("  PTZ service: YES -- the HFS-NVR PTZ page can drive this camera.")
        print("  Tick PTZ on the camera row, leave ONVIF URL blank if the port above is 80,")
        print(f"  otherwise set it to http://{args.host}:{port}/onvif/device_service")
    else:
        print("  PTZ service: no -- this camera's ONVIF is streaming-only, so the arrow")
        print("  pad cannot work. Pan it with the maker's app; the PTZ page will still")
        print("  show its live picture.")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(130)
