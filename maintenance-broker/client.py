#!/usr/bin/env python3
import argparse
import json
import socket
import sys

p = argparse.ArgumentParser(description='Request an exact maintenance operation; no sudo grant is issued')
p.add_argument('action', choices=('catalog', 'list', 'request', 'status', 'approve', 'revoke', 'resolve'))
p.add_argument('--operation')
p.add_argument('--id')
p.add_argument('--uid', type=int)
p.add_argument('--request-id', help='caller-generated canonical UUID; reuse on lost response')
p.add_argument('--disposition', choices=('effect-confirmed', 'no-effect-confirmed', 'rollback-confirmed'))
a = p.parse_args()
req = {'action': a.action}
for arg, key in [('operation', 'operation'), ('id', 'id'), ('uid', 'uid'), ('request_id', 'requestId'), ('disposition', 'disposition')]:
    value = getattr(a, arg)
    if value is not None:
        req[key] = value
if a.action == 'request' and not a.request_id:
    p.error('--request-id required; save it before sending')
try:
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
        s.settimeout(8)
        s.connect('/run/ocw-maintenance/control.sock')
        s.sendall(json.dumps(req).encode() + b'\n')
        with s.makefile('rb') as f:
            raw = f.readline(131073)
        if len(raw) > 131072 or not raw.endswith(b'\n'):
            raise ValueError('incomplete receipt')
        response = json.loads(raw)
except (OSError, ValueError) as e:
    print('No confirmed receipt; reuse the same request ID, do not invent a new one.', file=sys.stderr)
    sys.exit(2)
print(json.dumps(response, ensure_ascii=False, indent=2))
sys.exit(0 if response.get('ok') else 1)
