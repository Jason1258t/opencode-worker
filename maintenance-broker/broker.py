#!/usr/bin/env python3
"""Independent, local, exact-operation maintenance broker. No general sudo or shell API."""
import dataclasses
from contextlib import contextmanager
import fcntl
import hashlib
import json
import logging
import os
import pathlib
import signal
import socket
import socketserver
import sqlite3
import stat
import struct
import subprocess
import threading
import time
import uuid

LOG = logging.getLogger('ocw-maintenance')
POLICY = pathlib.Path('/etc/ocw-maintenance/policy.json')
STATE = pathlib.Path('/var/lib/ocw-maintenance')
MAX_REQUEST = 8192
READ_DEADLINE = 3
MAX_WAIT = 600
MAX_ACTIVE = 16
MAX_RECEIPTS = 10000
ENV = {'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'HOME': '/root', 'LANG': 'C', 'LC_ALL': 'C',
       'DEBIAN_FRONTEND': 'noninteractive', 'SYSTEMD_PAGER': 'cat', 'SYSTEMD_COLORS': '0'}

@dataclasses.dataclass(frozen=True)
class Operation:
    argv: tuple
    timeout: int
    read_only: bool = False

# The caller cannot supply arguments, units, paths, command strings, scripts or environment.
# Package names come from the existing setup-tools.sh baseline, not request payloads.
TOOLS = ('git', 'openssh-client', 'curl', 'wget', 'unzip', 'zip', 'tar', 'gzip', 'bzip2',
         'xz-utils', 'zstd', '7zip', 'ripgrep', 'jq', 'patch', 'diffutils', 'file', 'rsync',
         'coreutils', 'util-linux', 'build-essential', 'pkg-config', 'python3', 'python3-pip',
         'python3-venv', 'ca-certificates', 'shellcheck')
OPS = {
    'screenshot.socket.status': Operation(('/usr/bin/systemctl', 'show', '--no-pager',
        '--property=LoadState,ActiveState,SubState', 'ocw-screenshot.socket'), 15, True),
    'updater.status': Operation(('/usr/bin/systemctl', 'show', '--no-pager',
        '--property=LoadState,ActiveState,SubState', 'ocw-updater.service'), 15, True),
    'screenshot.socket.start': Operation(('/usr/bin/systemctl', 'start', 'ocw-screenshot.socket'), 30),
    'apt.refresh': Operation(('/usr/bin/apt-get', '-q', '-o', 'Acquire::Retries=0',
        '-o', 'APT::Update::Error-Mode=any', 'update'), 180),
}
for pkg in TOOLS:
    OPS['tools.install.' + pkg] = Operation(('/usr/bin/apt-get', '-q', '-y', '--no-remove',
        '--no-upgrade', '--no-install-recommends', '-o', 'Acquire::Retries=0', 'install', pkg), 300)

class Denied(Exception):
    pass

def secure_path(path, directory=False):
    """Reject non-root or writable ancestors, symlinks and unexpected object types."""
    path = pathlib.Path(path)
    if not path.is_absolute():
        raise ValueError('absolute path required')
    parents = list(reversed(path.parents))
    for item in parents + [path]:
        info = item.lstat()
        want_dir = item != path or directory
        if (info.st_uid != 0 or info.st_mode & 0o022 or
            not (stat.S_ISDIR(info.st_mode) if want_dir else stat.S_ISREG(info.st_mode))):
            raise ValueError('unsafe root-owned path')
    if not directory and path.stat().st_mode & 0o077:
        raise ValueError('policy must be private')


def parse_json(raw):
    def pairs(xs):
        result = {}
        for k, v in xs:
            if k in result:
                raise ValueError('duplicate key')
            result[k] = v
        return result
    return json.loads(raw, object_pairs_hook=pairs)


def load_policy(path=POLICY):
    secure_path(path)
    if path.stat().st_size > 65536:
        raise ValueError('policy too large')
    with path.open('rb') as f:
        return validate_policy(parse_json(f.read()))


def validate_policy(policy):
    if not isinstance(policy, dict) or set(policy) != {'requesters', 'enabled', 'auto'}:
        raise ValueError('invalid policy keys')
    requesters, enabled, auto = (policy[k] for k in ('requesters', 'enabled', 'auto'))
    if not isinstance(requesters, list) or any(type(uid) is not int or uid <= 0 for uid in requesters):
        raise ValueError('invalid requester UIDs')
    for seq in (enabled, auto):
        if not isinstance(seq, list) or any(type(x) is not str or x not in OPS for x in seq):
            raise ValueError('unknown operation')
    if not set(auto) <= set(enabled):
        raise ValueError('auto operation not enabled')
    return {'requesters': set(requesters), 'enabled': set(enabled), 'auto': set(auto)}


def clean_job(row):
    return {k: row[k] for k in ('id', 'uid', 'request_id', 'operation', 'state', 'created', 'expires',
                                'approval', 'started', 'finished', 'exit_code', 'detail', 'resolution', 'resolved', 'binding')}

class Broker:
    def __init__(self, path, policy, execute=None, now=time.time, *, boot_clock=None, boot_id=None, build_id=None):
        self.path, self.policy, self.now = str(path), policy, now
        self.boot_clock = boot_clock or (lambda: time.clock_gettime(time.CLOCK_BOOTTIME))
        self.boot_id = boot_id or str(uuid.UUID(pathlib.Path('/proc/sys/kernel/random/boot_id').read_text().strip()))
        self.build_id = build_id or hashlib.sha256(pathlib.Path(__file__).read_bytes()).hexdigest()
        self.execute = execute or execute_operation
        self.lock = threading.RLock()
        self.wake = threading.Event()
        self.stop = threading.Event()
        with self.db() as db:
            db.execute('''CREATE TABLE IF NOT EXISTS jobs (
              id TEXT PRIMARY KEY, uid INTEGER NOT NULL, request_id TEXT NOT NULL, operation TEXT NOT NULL, state TEXT NOT NULL,
              created REAL NOT NULL, expires REAL NOT NULL, boot_id TEXT NOT NULL, boot_expires REAL NOT NULL,
              binding TEXT NOT NULL, approval TEXT, started REAL, finished REAL,
              exit_code INTEGER, detail TEXT, resolution TEXT, resolved REAL, UNIQUE(uid,request_id))''')
            db.execute("UPDATE jobs SET state='unknown',finished=?,detail='interrupted; inspect before any new request' WHERE state='running'", (now(),))
            self._expire(db, now())

    def binding(self, operation):
        op = OPS[operation]
        content = json.dumps([self.build_id, operation, op.argv, op.timeout, op.read_only], separators=(',', ':'))
        return hashlib.sha256(content.encode()).hexdigest()

    @contextmanager
    def db(self):
        db = sqlite3.connect(self.path, timeout=5, isolation_level='IMMEDIATE')
        db.row_factory = sqlite3.Row
        db.execute('PRAGMA synchronous=FULL')
        try:
            with db:
                yield db
        finally:
            db.close()

    def active_policy(self, uid, op):
        p = self.policy()
        if uid not in p['requesters'] or op not in p['enabled']:
            raise Denied('not authorized by host policy')
        return p

    def _expire(self, db, now):
        db.execute("UPDATE jobs SET state='expired',finished=? WHERE state IN ('pending','approved') AND (expires<=? OR created>? OR boot_id<>? OR boot_expires<=?)",
                   (now, now, now, self.boot_id, self.boot_clock()))

    def handle(self, uid, req):
        if not isinstance(req, dict) or type(req.get('action')) is not str:
            raise Denied('invalid request')
        action = req['action']
        keys = {'catalog': {'action'}, 'request': {'action', 'operation', 'requestId'}, 'status': {'action', 'id'},
                'list': {'action'}, 'approve': {'action', 'id', 'operation', 'uid'},
                'revoke': {'action', 'id'}, 'resolve': {'action', 'id', 'operation', 'uid', 'disposition'}}
        if action not in keys or set(req) != keys[action]:
            raise Denied('invalid action or fields')
        p = self.policy()
        if uid != 0 and uid not in p['requesters']:
            raise Denied('requester not enrolled')
        if action == 'catalog':
            return {'operations': [{'id': op, 'auto': op in p['auto'], 'readOnly': OPS[op].read_only,
                                    'timeoutSec': OPS[op].timeout} for op in sorted(p['enabled'])]}
        if action == 'request':
            op = req['operation']
            if type(op) is not str or op not in OPS or uid == 0:
                raise Denied('invalid operation or requester')
            p = self.active_policy(uid, op)
            rid = req['requestId']
            try:
                if type(rid) is not str or str(uuid.UUID(rid)) != rid:
                    raise ValueError()
            except (ValueError, AttributeError):
                raise Denied('requestId must be a canonical UUID')
            with self.lock, self.db() as db:
                now = self.now()
                self._expire(db, now)
                prior = db.execute('SELECT * FROM jobs WHERE uid=? AND request_id=?', (uid, rid)).fetchone()
                if prior:
                    if prior['operation'] != op:
                        raise Denied('requestId already bound to another operation')
                    return clean_job(prior)
                if db.execute("SELECT COUNT(*) FROM jobs").fetchone()[0] >= MAX_RECEIPTS:
                    raise Denied('receipt storage limit; operator review required')
                n = db.execute("SELECT COUNT(*) FROM jobs WHERE state IN ('pending','approved','running')").fetchone()[0]
                if n >= MAX_ACTIVE:
                    raise Denied('maintenance backlog full')
                # Ambiguous effects require operator reconciliation before the SAME operation can recur.
                if db.execute("SELECT 1 FROM jobs WHERE operation=? AND state IN ('pending','approved','running','unknown')", (op,)).fetchone():
                    raise Denied('operation already pending, running, or unresolved')
                job = str(uuid.uuid4())
                approval = 'policy' if op in p['auto'] else None
                db.execute('INSERT INTO jobs(id,uid,request_id,operation,state,created,expires,boot_id,boot_expires,binding,approval) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
                           (job, uid, rid, op, 'approved' if approval else 'pending', now, now + MAX_WAIT, self.boot_id, self.boot_clock() + MAX_WAIT, self.binding(op), approval))
                row = db.execute('SELECT * FROM jobs WHERE id=?', (job,)).fetchone()
            LOG.info('requested receipt=%s uid=%s operation=%s approval=%s', job, uid, op, approval)
            self.wake.set()
            return clean_job(row)
        if action == 'list':
            with self.lock, self.db() as db:
                self._expire(db, self.now())
                rows = db.execute('SELECT * FROM jobs ORDER BY created DESC LIMIT 100' if uid == 0 else
                    'SELECT * FROM jobs WHERE uid=? ORDER BY created DESC LIMIT 100', () if uid == 0 else (uid,)).fetchall()
                return {'jobs': [clean_job(r) for r in rows]}
        job = req['id']
        if type(job) is not str or len(job) != 36:
            raise Denied('invalid receipt id')
        with self.lock, self.db() as db:
            now = self.now()
            self._expire(db, now)
            row = db.execute('SELECT * FROM jobs WHERE id=?', (job,)).fetchone()
            if row is None or uid not in (0, row['uid']):
                raise Denied('receipt not found')
            if action == 'approve':
                if uid != 0 or type(req['uid']) is not int or req['uid'] != row['uid'] or req['operation'] != row['operation']:
                    raise Denied('approval must match the exact request and root identity')
                self.active_policy(row['uid'], row['operation'])
                if row['state'] != 'pending':
                    raise Denied('not pending')
                if row['binding'] != self.binding(row['operation']):
                    raise Denied('operation changed; submit a new request after expiry/revocation')
                self._expire(db, self.now())
                if db.execute('SELECT state FROM jobs WHERE id=?', (job,)).fetchone()[0] != 'pending':
                    # No approval is written; transaction rolls back expiry, next dispatch/list expires it again.
                    raise Denied('request expired')
                db.execute("UPDATE jobs SET state='approved',approval='operator' WHERE id=?", (job,))
            elif action == 'resolve':
                if (uid != 0 or type(req['uid']) is not int or req['uid'] != row['uid'] or
                    req['operation'] != row['operation'] or row['state'] != 'unknown' or
                    req['disposition'] not in ('effect-confirmed', 'no-effect-confirmed', 'rollback-confirmed')):
                    raise Denied('root must reconcile exact unknown receipt')
                db.execute("UPDATE jobs SET state='reconciled',resolution=?,resolved=? WHERE id=?", (req['disposition'], now, job))
                LOG.info('operator resolved receipt=%s disposition=%s', job, req['disposition'])
            elif action == 'revoke':
                if row['state'] not in ('pending', 'approved'):
                    raise Denied('already dispatched or terminal; inspect effects instead')
                db.execute("UPDATE jobs SET state='revoked',finished=? WHERE id=?", (now, job))
            row = db.execute('SELECT * FROM jobs WHERE id=?', (job,)).fetchone()
        if action in ('approve', 'revoke'):
            LOG.info('action=%s receipt=%s actor_uid=%s resulting_state=%s', action, job, uid, row['state'])
        self.wake.set()
        return clean_job(row)

    def run_one(self):
        with self.lock, self.db() as db:
            now = self.now()
            self._expire(db, now)
            # After an interrupted operation, block ALL mutations until an operator reconciles the host.
            if db.execute("SELECT 1 FROM jobs WHERE state='running'").fetchone():
                return False
            blocked = any(not OPS[r['operation']].read_only for r in db.execute("SELECT operation FROM jobs WHERE state='unknown'"))
            rows = db.execute("SELECT * FROM jobs WHERE state='approved' ORDER BY created").fetchall()
            for row in rows:
                try:
                    p = self.active_policy(row['uid'], row['operation'])
                    if row['approval'] == 'policy' and row['operation'] not in p['auto']:
                        raise Denied('automatic approval removed')
                    if row['approval'] not in ('policy', 'operator'):
                        raise Denied('missing approval')
                    if row['binding'] != self.binding(row['operation']):
                        raise Denied('operation or broker revision changed')
                except Denied:
                    db.execute("UPDATE jobs SET state='revoked',finished=?,detail='policy changed' WHERE id=?", (now, row['id']))
                    continue
                if blocked and not OPS[row['operation']].read_only:
                    continue
                self._expire(db, self.now())
                if db.execute('SELECT state FROM jobs WHERE id=?', (row['id'],)).fetchone()[0] != 'approved':
                    continue
                db.execute("UPDATE jobs SET state='running',started=? WHERE id=?", (self.now(), row['id']))
                break
            else:
                return False
        # Commit before the side effect: a crash here is uncertain and cannot replay.
        try:
            code, detail = self.execute(OPS[row['operation']])
            state = 'succeeded' if code == 0 else ('unknown' if not OPS[row['operation']].read_only else 'failed')
        except Exception:
            code, detail, state = None, 'execution interrupted or unavailable', 'unknown'
        with self.lock, self.db() as db:
            db.execute('UPDATE jobs SET state=?,finished=?,exit_code=?,detail=? WHERE id=? AND state=\'running\'',
                       (state, self.now(), code, detail, row['id']))
        LOG.info('receipt=%s uid=%s operation=%s state=%s', row['id'], row['uid'], row['operation'], state)
        return True

    def worker(self):
        while not self.stop.is_set():
            try:
                if not self.run_one():
                    self.wake.wait(1)
                    self.wake.clear()
            except Exception:
                LOG.exception('maintenance dispatch suspended pending policy/state recovery')
                self.stop.wait(2)


def execute_operation(op):
    # No shell. Mutating commands stream to the root service journal, not to clients.
    # Read-only commands are systemctl show with a short fixed list of properties.
    proc = subprocess.Popen(op.argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE if op.read_only else None,
                            stderr=subprocess.DEVNULL if op.read_only else None,
                            cwd='/', env=ENV, start_new_session=True, close_fds=True)
    try:
        out, _ = proc.communicate(timeout=op.timeout)
    except subprocess.TimeoutExpired:
        os.killpg(proc.pid, signal.SIGKILL)
        proc.communicate()
        return None, 'timeout; inspect actual effects before retry'
    if proc.returncode != 0:
        return proc.returncode, 'operation did not confirm success; inspect host journal'
    if op.read_only:
        values = {}
        for line in out.decode('utf-8', 'replace').splitlines():
            k, _, v = line.partition('=')
            if k in ('LoadState', 'ActiveState', 'SubState') and len(v) <= 64 and v.replace('-', '').isalnum():
                values[k] = v
        if set(values) != {'LoadState', 'ActiveState', 'SubState'}:
            return 1, 'incomplete status'
        return 0, json.dumps(values, sort_keys=True)
    if op.argv[0] == '/usr/bin/apt-get' and op.argv[-2] == 'install':
        check = subprocess.run(('/usr/bin/dpkg-query', '-W', '-f=${db:Status-Status}', op.argv[-1]),
                               cwd='/', env=ENV, stdin=subprocess.DEVNULL, capture_output=True, timeout=15)
        if check.returncode != 0 or check.stdout.strip() != b'installed':
            return 1, 'package installation postcondition unconfirmed'
    if op.argv == OPS['screenshot.socket.start'].argv:
        check = subprocess.run(('/usr/bin/systemctl', 'is-active', 'ocw-screenshot.socket'),
                               cwd='/', env=ENV, stdin=subprocess.DEVNULL, capture_output=True, timeout=15)
        if check.returncode != 0 or check.stdout.strip() != b'active':
            return 1, 'socket activation postcondition unconfirmed'
    return 0, 'host operation completed and postcondition checked where applicable'


def read_frame(sock, clock=time.monotonic):
    """One fixed-size newline frame and an absolute receive budget, not per-byte timeout."""
    deadline = clock() + READ_DEADLINE
    raw = bytearray()
    while True:
        left = deadline - clock()
        if left <= 0:
            raise Denied('request deadline')
        sock.settimeout(left)
        chunk = sock.recv(MAX_REQUEST + 1 - len(raw))
        if clock() >= deadline:
            raise Denied('request deadline')
        if not chunk:
            raise Denied('incomplete request')
        raw.extend(chunk)
        if len(raw) > MAX_REQUEST:
            raise Denied('oversize request')
        if b'\n' in raw:
            if not raw.endswith(b'\n') or raw.count(b'\n') != 1:
                raise Denied('one request frame required')
            return bytes(raw)


class Handler(socketserver.BaseRequestHandler):
    def handle(self):
        _, uid, _ = struct.unpack('3i', self.request.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
        try:
            raw = read_frame(self.request)
            result = {'ok': True, 'result': self.server.broker.handle(uid, parse_json(raw))}
        except Denied as e:
            result = {'ok': False, 'error': str(e)}
        except (ValueError, UnicodeError, OSError):
            result = {'ok': False, 'error': 'invalid request or unavailable policy'}
        except Exception:
            LOG.exception('request failed')
            result = {'ok': False, 'error': 'maintenance unavailable'}
        try:
            self.request.settimeout(3)
            self.request.sendall(json.dumps(result, separators=(',', ':')).encode() + b'\n')
        except OSError:
            pass


def serve():
    if os.geteuid() != 0:
        raise SystemExit('service requires root-owned installation and systemd socket')
    secure_path(STATE, directory=True)
    if STATE.stat().st_mode & 0o077:
        raise SystemExit('state directory must be private')
    load_policy()
    if os.environ.get('LISTEN_PID') != str(os.getpid()) or os.environ.get('LISTEN_FDS') != '1':
        raise SystemExit('socket activation required')
    inherited = socket.socket(fileno=3)
    if inherited.family != socket.AF_UNIX or inherited.type != socket.SOCK_STREAM or not inherited.getsockopt(socket.SOL_SOCKET, socket.SO_ACCEPTCONN):
        raise SystemExit('invalid activation socket')
    lockfd = os.open(STATE / 'instance.lock', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    fcntl.flock(lockfd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    broker = Broker(STATE / 'jobs.sqlite3', load_policy)
    server = socketserver.UnixStreamServer('/run/ocw-maintenance/control.sock', Handler, bind_and_activate=False)
    server.socket.close()
    server.socket = inherited
    server.broker = broker
    thread = threading.Thread(target=broker.worker, daemon=True)
    thread.start()
    try:
        server.serve_forever()
    finally:
        broker.stop.set()
        server.server_close()
        os.close(lockfd)

if __name__ == '__main__':
    logging.basicConfig(level=logging.INFO, format='%(levelname)s %(message)s')
    serve()
