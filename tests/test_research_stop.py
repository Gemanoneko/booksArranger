"""Owned fixture catalog and socket pairs for stalled automatic research."""
import io
import json
import os
import socket
import tempfile
import threading
import time
import unittest
from email.message import Message
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

import automatic_processing
import public_research
import wikidata_books
from automatic_processing import AutomaticProcessing
from scanner import Inventory, connect
from scratch_area import DEFAULT_SCRATCH
from web_server import Handler


class AutomaticStopTests(unittest.TestCase):
    def setUp(self):
        fixture_root = Path(os.environ.get('BOOKS_QA_FIXTURE_ROOT', DEFAULT_SCRATCH))
        fixture_root.mkdir(parents=True, exist_ok=True)
        folder = tempfile.TemporaryDirectory(dir=fixture_root, prefix='books-research-stop-')
        self.addCleanup(folder.cleanup)
        base = Path(folder.name)
        source = base / 'library'
        source.mkdir()
        for title in ('Fixture Book', 'Unrelated Book'):
            (source / f'Fixture Author – {title}.mp3').write_bytes(b'fixture only')

        def metadata(path, *_):
            title = Path(path).stem.split(' – ')[-1]
            return {'tags': {'title': title, 'artist': 'Fixture Author', 'album': title, 'track': '1'},
                    'probe': {'format': {'duration': '1'}}}

        self.db = base / 'catalog.sqlite3'
        inventory = Inventory(self.db, {'Audiobooks': str(source), 'Podcasts': str(base / 'podcasts'),
                                        'Ebooks': str(base / 'ebooks')},
                              metadata, output_root=str(base / 'sorted'))
        self.entered = threading.Event()
        self.released = threading.Event()
        self.lookups = 0

        def lookup(row, *_):
            self.lookups += 1
            self.researched_id = row['id']
            self.entered.set()
            if not self.released.wait(5):
                raise AssertionError('Fixture failed to release the stalled provider')
            return {'reasons': ['Fixture provider did not return a match']}

        merge = SimpleNamespace(inventory=inventory, _no_scan=lambda: None,
                                reviews=SimpleNamespace(_row=inventory.candidate, _context=lambda _: {}),
                                candidate_status=lambda _id: None,
                                state=lambda: {'state': 'Completed'},
                                pause=Mock(), pause_work=Mock(), approve_automatic=Mock())
        self.auto = AutomaticProcessing(merge, SimpleNamespace(lookup=lookup))
        merge.automatic = self.auto
        self.server = SimpleNamespace(merge=merge, closing=False, token='private-fixture-token',
                                      server_port=5211, control_lock=threading.Lock(), merge_admissions=0,
                                      inventory=inventory,
                                      scan_active=lambda: bool(inventory.worker and inventory.worker.is_alive()))
        self.server.control_condition = threading.Condition(self.server.control_lock)
        self.addCleanup(self.auto.close)
        self.addCleanup(self.released.set)
        self.auto.start()
        self.assertTrue(self.entered.wait(3), self.auto.status())

    def stop_press(self):
        handler = Handler.__new__(Handler)
        handler.server = self.server
        handler.path = '/api/automatic/stop'
        handler.headers = Message()
        handler.headers['Host'] = '127.0.0.1:5211'
        handler.headers['X-Books-Token'] = self.server.token
        handler.headers['Content-Type'] = 'application/json'
        handler.headers['Content-Length'] = '2'
        handler.rfile = io.BytesIO(b'{}')
        handler.response = lambda code, body: setattr(handler, 'result', (code, body))
        handler.do_POST()
        return handler.result

    def test_stop_acknowledges_while_control_and_automatic_locks_are_held(self):
        results = []
        request = threading.Thread(target=lambda: results.append(self.stop_press()))
        with self.server.control_lock, self.auto.lock:
            request.start()
            request.join(.75)
            answered = not request.is_alive()
            signalled = self.auto.stop_event.is_set()
        request.join(3)
        self.assertTrue(answered, 'A Stop POST waited behind an unrelated held lock')
        self.assertTrue(signalled, 'The Stop press must reach the owned provider before durable dispatch')
        code, body = results[0]
        self.assertEqual(code, 202)
        self.assertEqual(body['automatic_processing']['state'], 'Stopping')
        self.assertFalse(body['automatic_processing']['can_start'])
        self.released.set()
        self.auto._stop_thread.join(3)
        self.auto.thread.join(3)
        self.assertFalse(self.auto._stop_thread.is_alive())
        self.assertFalse(self.auto.thread.is_alive())
        self.assertEqual(self.auto.status()['state'], 'Paused')
        self.auto.merge.pause.assert_not_called()  # no full jobs/status computation during Stop
        self.auto.merge.pause_work.assert_called_with(origin='user')
        self.auto.merge.approve_automatic.assert_not_called()
        self.assertEqual(self.lookups, 1)

    def test_stalled_provider_keeps_pending_draft_and_names_recovery_action(self):
        candidate, = [row for row in self.auto.inventory.candidates('Audiobooks')['rows']
                      if row['id'] != self.researched_id]
        self.auto.draft(candidate['id'], candidate['revision'], True)
        self.assertEqual(self.stop_press()[0], 202)
        self.assertTrue(self.auto.stop_event.wait(2))
        with patch.object(automatic_processing, 'STOP_SLOW_SECONDS', 0):
            state = self.auto.status()
        self.assertEqual(state['state'], 'Stopping')
        self.assertIn('Quit', state['reason'])
        self.assertTrue(self.auto.thread.is_alive())
        dispatch = self.auto._stop_thread
        for _ in range(10):
            self.assertEqual(self.stop_press()[0], 202)
        self.assertIs(self.auto._stop_thread, dispatch)
        self.released.set()
        dispatch.join(3)
        self.auto.thread.join(3)
        self.assertFalse(self.auto.thread.is_alive())
        with connect(self.db) as db:
            draft = db.execute('SELECT revision FROM automatic_manual_drafts WHERE id=?', (candidate['id'],)).fetchone()
            self.assertEqual(draft['revision'], candidate['revision'])
        self.assertEqual(self.auto.status()['state'], 'Paused')
        self.assertEqual(self.lookups, 1)
        from entered_names import book_values
        from merge_service import MergeService
        merge = MergeService(self.auto.inventory, self.db.parent / 'merge-cache')
        self.addCleanup(merge.close)
        new_names = {'title': 'Unrelated Book, Corrected', 'author': 'Fixture Author', 'series': '',
                     'number': '', 'universe': '', 'collection': False, 'light_novel': False}
        saved = merge.names_save(candidate['id'], candidate['revision'], new_names, candidate['fingerprint'])
        self.assertEqual(saved['outcome'], 'saved')
        current = merge.reviews._row('Audiobooks', candidate['id'])
        self.assertEqual(book_values(self.db, current)['title'], new_names['title'])

    def test_close_budget_keeps_dispatched_stop_owned_until_it_can_finish(self):
        entered = threading.Event()
        release = threading.Event()

        def pause(origin=None):
            self.assertEqual(origin, 'user')
            entered.set()
            if not release.wait(4):
                raise AssertionError('The fixture failed to release the pause checkpoint')

        self.auto.merge.pause_work.side_effect = pause
        outcomes = []

        def close():
            try:
                self.auto.close(timeout=.15)
            except TimeoutError as error:
                outcomes.append(error)

        closer = threading.Thread(target=close)
        try:
            self.assertEqual(self.stop_press()[0], 202)
            self.assertTrue(entered.wait(2))
            with self.assertRaisesRegex(ValueError, 'still stopping'):
                self.auto.start()
            closer.start()
            closer.join(.8)
            self.assertFalse(closer.is_alive(), 'Quit must not wait for a second pause on a held lock')
            self.assertEqual(len(outcomes), 1)
            self.assertTrue(self.auto._stop_thread.is_alive(), 'A timed-out Quit must keep the pending write owned')
        finally:
            release.set()
            self.released.set()
            if closer.ident is not None:
                closer.join(3)
        self.auto.close(timeout=3)
        self.assertFalse(self.auto._stop_thread.is_alive())
        self.assertFalse(self.auto.thread.is_alive())
        self.assertEqual(self.auto.status()['state'], 'Paused')

    def test_update_cancel_does_not_restart_a_user_stopped_pass(self):
        from desktop_backend import DesktopControl
        self.assertEqual(self.stop_press()[0], 202)
        self.assertTrue(self.auto.stop_event.wait(2))
        desktop = DesktopControl(self.server)
        before = desktop._update_before()
        self.assertTrue(before['automatic'])
        self.assertTrue(before['automatic_user_stop'])
        desktop.update = {'before': before}
        with patch.object(self.auto, 'start') as start, patch.object(desktop, '_resume_queue') as resume:
            outcome = desktop._resume_after_update('cancelled')
        self.assertEqual(outcome['resume_problems'], [])
        start.assert_not_called()
        resume.assert_not_called()


class HeaderPipe:
    """Use the real HTTP parser with a controlled socket pair in place of TLS."""
    def __init__(self, endpoint):
        self.endpoint = endpoint

    def connect(self, _address):
        pass  # socketpair is already connected

    def do_handshake(self):
        pass

    def __getattr__(self, name):
        return getattr(self.endpoint, name)


class ProviderCancellationTests(unittest.TestCase):
    def run_fetch(self, stop, timeout, serve):
        client, provider = socket.socketpair()
        self.addCleanup(provider.close)
        self.addCleanup(client.close)
        reached = threading.Event()
        result = []

        def responder():
            try:
                provider.settimeout(2)
                data = bytearray()
                while b'\r\n\r\n' not in data:
                    block = provider.recv(2048)
                    if not block:
                        return
                    data.extend(block)
                reached.set()
                serve(provider)
            except OSError:
                pass  # cancellation closes the reading socket

        def fetch():
            try:
                result.append(public_research.transport(wikidata_books.search_url('Fixture Book'), timeout, 100, stop))
            except Exception as error:
                result.append(error)

        address = (socket.AF_INET, socket.SOCK_STREAM, 0, '', ('1.1.1.1', 443))
        context = SimpleNamespace(wrap_socket=lambda sock, **_kwargs: sock)
        server = threading.Thread(target=responder)
        worker = threading.Thread(target=fetch)
        server.start()
        try:
            with patch.object(public_research, '_resolve', return_value=[address]), \
                 patch.object(public_research.socket, 'socket', return_value=HeaderPipe(client)), \
                 patch.object(public_research.ssl, 'create_default_context', return_value=context):
                worker.start()
                self.assertTrue(reached.wait(1), 'The fixture must receive the request before it stops')
                if stop is not None:
                    stop.set()
                worker.join(.6)
                timely = not worker.is_alive()
        finally:
            provider.close()
            worker.join(2)
            server.join(2)
        self.assertTrue(timely, 'Header fetch ignored Stop or its absolute deadline')
        self.assertFalse(worker.is_alive())
        self.assertFalse(server.is_alive())
        return result[0]

    def test_stalled_wikidata_headers_are_cancelled(self):
        stop = threading.Event()
        result = self.run_fetch(stop, 1.5, lambda sock: sock.recv(1))
        self.assertIsInstance(result, InterruptedError)

    def test_dripped_wikidata_headers_cannot_extend_fetch_deadline(self):
        def drip(sock):
            sock.sendall(b'HTTP/1.1 200 OK\r\nX-Fixture: ')
            for _ in range(22):
                sock.sendall(b'x')
                time.sleep(.035)
            sock.sendall(b'\r\nContent-Length: 2\r\n\r\n{}')
        result = self.run_fetch(None, .2, drip)
        self.assertIsInstance(result, TimeoutError)

    def test_prompt_wikidata_headers_and_response_complete_unmodified(self):
        result = self.run_fetch(None, 1, lambda sock: sock.sendall(
            b'HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 2\r\n\r\n{}'))
        self.assertEqual(result, b'{}')
