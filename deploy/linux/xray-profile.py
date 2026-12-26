"""Generate a private, deny-by-default Xray profile from an existing transport."""
import json
import os
import pathlib
import sys

if len(sys.argv) != 3:
    sys.exit("usage: xray-profile.py SOURCE NEW_PRIVATE_FILE")
os.umask(0o077)
source = json.loads(pathlib.Path(sys.argv[1]).read_bytes())
routes = [o for o in source["outbounds"] if o.get("tag") == "xhttp-tls"]
if len(routes) != 1 or routes[0].get("protocol") != "vless" or routes[0].get(
    "streamSettings", {}
).get("security") != "tls":
    sys.exit("expected one xhttp-tls VLESS outbound with TLS")
domains = [
    "integrate.api.nvidia.com", "api.hub.sybil.com", "search.brave.com",
    "html.duckduckgo.com", "duckduckgo.com", "en.wikipedia.org",
]
profile = {
    "log": {"loglevel": "warning", "access": "none"},
    "inbounds": [
        {"listen": "0.0.0.0", "port": 1080, "protocol": "socks",
         "settings": {"auth": "noauth", "udp": False}},
        {"listen": "0.0.0.0", "port": 8118, "protocol": "http", "settings": {}},
    ],
    "outbounds": [{"tag": "deny", "protocol": "blackhole"}, *routes],
    "routing": {"domainStrategy": "AsIs", "rules": [
        {"type": "field", "domain": ["full:" + d for d in domains],
         "port": "443", "outboundTag": "xhttp-tls"},
    ]},
}
with open(sys.argv[2], "x", encoding="utf-8") as output:
    json.dump(profile, output)
