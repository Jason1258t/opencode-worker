import json
import os
import pathlib
import socket
import socketserver
import tempfile
import threading
import unittest
import uuid
from unittest.mock import patch
import broker

STATUS = 'screenshot.socket.status'
INSTALL = 'tools.install.jq'
START = 'screenshot.socket.start'

class BrokerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.db = pathlib.Path(self.temp.name) / 'jobs.sqlite3'
        self.now = 1000
        self.boot_now = 2000
        self.boot_id = "fixture-boot"
        self.build_id = "fixture-revision"
        self.policy_data = {'requesters': [1001, 1002, os.getuid()], 'enabled': [STATUS, INSTALL, START], 'auto': [STATUS]}
        self.calls = []
        self.start()

    def start(self):
        self.b = broker.Broker(self.db, lambda: broker.validate_policy(self.policy_data), self.execute, lambda: self.now, boot_clock=lambda: self.boot_now, boot_id=self.boot_id, build_id=self.build_id)

    def execute(self, op):
        self.calls.append(op.argv)
        return 0, 'fixture'

    def request(self, op=INSTALL, uid=1001, request_id=None):
        return self.b.handle(uid, {'action':'request','operation':op,'requestId':request_id or str(uuid.uuid4())})

    def action(self, action, row, actor=0, **extra):
        return self.b.handle(actor, {'action':action,'id':row['id'],**extra})

    def approve(self, row, actor=0):
        return self.action('approve', row, actor, uid=row['uid'], operation=row['operation'])

    def status(self, row, actor=1001):
        return self.action('status', row, actor)

    def test_operator_exact_one_effect(self):
        row = self.request()
        self.assertEqual(row['state'], 'pending')
        self.assertFalse(self.b.run_one())
        with self.assertRaises(broker.Denied): self.approve(row, 1001)
        with self.assertRaises(broker.Denied): self.action('approve', row, 0, uid=1002, operation=INSTALL)
        with self.assertRaises(broker.Denied): self.action('approve', row, 0, uid=1001, operation=START)
        self.approve(row)
        self.assertTrue(self.b.run_one())
        self.assertFalse(self.b.run_one())
        self.assertEqual(self.calls, [broker.OPS[INSTALL].argv])
        self.assertEqual(self.status(row)['state'], 'succeeded')
        with self.assertRaises(broker.Denied): self.approve(row)

    def test_read_auto_and_policy_revoke(self):
        row = self.request(STATUS)
        self.assertEqual(row['state'], 'approved')
        self.policy_data['auto'] = []
        self.assertFalse(self.b.run_one())
        self.assertEqual(self.status(row)['state'], 'revoked')
        self.assertEqual(self.calls, [])

    def test_expired_after_restart(self):
        row = self.request(); self.approve(row)
        self.now += broker.MAX_WAIT
        self.start()
        self.assertFalse(self.b.run_one())
        self.assertEqual(self.status(row)['state'], 'expired')

    def test_clock_rollback_fails_closed(self):
        row = self.request(); self.approve(row)
        self.now -= 1
        self.assertFalse(self.b.run_one())
        self.assertEqual(self.status(row)['state'], 'expired')

    def test_revocation_before_execution(self):
        row = self.request(); self.approve(row)
        self.action('revoke',row,1001)
        self.assertFalse(self.b.run_one())
        self.assertEqual(self.status(row)['state'], 'revoked')

    def test_restart_unknown_hold_and_resolution(self):
        row = self.request(); self.approve(row)
        with self.b.db() as db:
            db.execute("UPDATE jobs SET state='running' WHERE id=?", (row['id'],))
        self.start()
        self.assertEqual(self.status(row)['state'], 'unknown')
        with self.assertRaises(broker.Denied): self.request()
        next_job = self.request(START); self.approve(next_job)
        self.assertFalse(self.b.run_one())
        read = self.request(STATUS)
        self.assertTrue(self.b.run_one())
        self.assertEqual(self.status(read)['state'], 'succeeded')
        self.assertEqual(self.calls, [broker.OPS[STATUS].argv])
        with self.assertRaises(broker.Denied): self.action('resolve',row,1001,uid=1001,operation=INSTALL,disposition='effect-confirmed')
        self.action('resolve',row,0,uid=1001,operation=INSTALL,disposition='no-effect-confirmed')
        self.assertTrue(self.b.run_one())
        self.assertEqual(self.status(next_job)['state'], 'succeeded')

    def test_duplicate_request_after_success_and_restart(self):
        rid = str(uuid.uuid4()); row = self.request(request_id=rid)
        self.approve(row); self.b.run_one(); self.start()
        self.assertEqual(self.request(request_id=rid)['id'], row['id'])
        self.assertEqual(self.request(request_id=rid)['state'], 'succeeded')
        with self.assertRaises(broker.Denied): self.request(START,request_id=rid)
        self.assertFalse(self.b.run_one())
        self.assertEqual(len(self.calls),1)

    def test_requester_isolation_and_schema(self):
        row = self.request()
        with self.assertRaises(broker.Denied): self.status(row,1002)
        with self.assertRaises(broker.Denied): self.request(uid=4444)
        with self.assertRaises(broker.Denied): self.request('tools.install.jq; id')
        with self.assertRaises(broker.Denied): self.request('shell')
        with self.assertRaises(broker.Denied): self.b.handle(1001,{'action':'catalog','uid':0})
        with self.assertRaises(broker.Denied): self.b.handle(1001,{'action':'request','operation':INSTALL,'requestId':str(uuid.uuid4()),'argv':['/bin/sh']})
        with self.assertRaises(ValueError): broker.parse_json(b'{"action":"request","action":"approve"}')
        self.assertEqual(self.b.handle(1002,{'action':'list'})['jobs'],[])

    def test_policy_rechecked_for_approved_job(self):
        row = self.request(); self.approve(row)
        self.policy_data['enabled'].remove(INSTALL)
        self.assertFalse(self.b.run_one())
        self.assertEqual(self.status(row)['state'], 'revoked')

    def test_unknown_command_failure_not_retried(self):
        row = self.request(); self.approve(row)
        self.b.execute = lambda op: (1,'unconfirmed')
        self.assertTrue(self.b.run_one())
        self.assertEqual(self.status(row)['state'], 'unknown')
        self.assertFalse(self.b.run_one())

    def test_live_unix_peer_not_payload(self):
        path = str(pathlib.Path(self.temp.name)/'test.sock')
        server = socketserver.UnixStreamServer(path,broker.Handler)
        server.broker = self.b
        thread = threading.Thread(target=server.serve_forever, daemon=True); thread.start()
        self.addCleanup(server.server_close); self.addCleanup(thread.join,2); self.addCleanup(server.shutdown)
        with socket.socket(socket.AF_UNIX,socket.SOCK_STREAM) as s:
            s.connect(path); s.sendall(b'{"action":"catalog"}\n'); reply = json.loads(s.makefile('rb').readline())
        self.assertTrue(reply['ok']); self.assertEqual(len(reply['result']['operations']),3)
        with socket.socket(socket.AF_UNIX,socket.SOCK_STREAM) as s:
            s.connect(path); s.sendall(b'{"action":"catalog","uid":0}\n'); reply = json.loads(s.makefile('rb').readline())
        self.assertFalse(reply['ok'])

    def test_expiry_cannot_be_extended_by_wall_clock_or_reboot(self):
        row = self.request(); self.approve(row)
        self.boot_now += broker.MAX_WAIT
        self.now += 1
        self.start()
        self.assertFalse(self.b.run_one())
        self.assertEqual(self.status(row)['state'], 'expired')
        row = self.request(); self.approve(row)
        self.boot_id = 'next-boot'
        self.boot_now = 1
        self.start()
        self.assertFalse(self.b.run_one())
        self.assertEqual(self.status(row)['state'], 'expired')
        self.assertEqual(self.calls, [])

    def test_approval_is_bound_to_exact_broker_revision(self):
        a = self.request(); b = self.request(START)
        self.approve(a)
        self.build_id = 'new-revision'
        self.start()
        with self.assertRaises(broker.Denied): self.approve(b)
        self.assertFalse(self.b.run_one())
        self.assertEqual(self.status(a)['state'], 'revoked')
        self.action('revoke',b,1001)
        self.assertEqual(self.calls, [])

    def test_absolute_request_deadline_and_one_frame(self):
        class Drip:
            now = 0
            def settimeout(self, t): pass
            def recv(self, n):
                self.now += 1.1
                return b'x'
        drip = Drip()
        with self.assertRaisesRegex(broker.Denied, 'deadline'):
            broker.read_frame(drip, lambda: drip.now)
        class Pair:
            def settimeout(self, t): pass
            def recv(self, n): return b'{}\n{}\n'
        with self.assertRaisesRegex(broker.Denied,'one request frame'):
            broker.read_frame(Pair())

    def test_catalog_is_fixed(self):
        for name, op in broker.OPS.items():
            self.assertTrue(op.argv[0] in ('/usr/bin/systemctl','/usr/bin/apt-get'))
            if name.startswith('tools.install.'):
                self.assertEqual(op.argv[-1], name.removeprefix('tools.install.'))
                self.assertIn('--no-remove',op.argv)
        with self.assertRaises(ValueError): broker.validate_policy({'requesters':[1001],'enabled':['shell'],'auto':[]})
        with self.assertRaises(ValueError): broker.validate_policy({'requesters':[0],'enabled':[STATUS],'auto':[]})

if __name__ == '__main__': unittest.main()
