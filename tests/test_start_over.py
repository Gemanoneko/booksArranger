"""Start over, "Let the app handle it", the combined press, the bulk release and the pending start (Judy's RefusedRetry
follow-ups 2-4; Sergei, 2026-10-19).

A real catalog (book groups, candidate context, the jobs ledger, the refusal ledger, the automatic tables) and a real
AutomaticProcessing; its worker is a double that waits, so no research, scan or conversion runs. No library, no media.
"""
import io
from email.message import Message
import hashlib
import json
import os
import tempfile
import threading
import time
import unittest
import uuid
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

import audio_jobs
import automatic_processing
import book_restart
import groups
import m4b_readmission
import retry_refusal
import retry_intent
from audio_jobs import AudioJobs, RetryRefused, RETRY_BOOK_CHANGED
from automatic_processing import AutomaticProcessing
from merge_service import MergeService
from review_backend import member_key
from scanner import connect
from web_server import BrowserServer, Handler

AREA = Path(os.environ.get('BOOKS_QA_FIXTURE_ROOT', Path(__file__).resolve().parents[1] / 'scratch')) / 'start-over-tests'
REFUSED = 'M4B preservation requires review: Unsupported structural box'


class Catalog:
    """One catalog file: groups, context, jobs, refusals and the automatic tables, as in the app."""
    def __init__(self, folder):
        self.base = Path(folder)
        self.db = self.base / 'catalog.sqlite3'
        self.library = self.base / 'library'
        self.library.mkdir()
        self.jobs = AudioJobs(self.db, None, lambda manifest: True, lambda record: False)
        with connect(self.db) as db:
            groups.setup(db)
            db.execute('CREATE TABLE IF NOT EXISTS candidate_context(id TEXT PRIMARY KEY, revision INTEGER NOT NULL, data TEXT NOT NULL)')

    def book(self, name, files=('book.m4b',), revision=2, review=True, context=None, approved_by_app=False):
        folder = self.library / name
        folder.mkdir()
        paths = []
        for file in files:
            path = folder / file
            path.write_bytes(b'original ' + name.encode() + file.encode())
            paths.append(str(path))
        identity = str(uuid.uuid4())
        evidence = {'members': [{'path': path, 'metadata': {}} for path in paths], 'metadata': {}, 'conflicts': []}
        text = json.dumps({'title': 'Reviewed ' + name}) if review else ''
        with connect(self.db) as db:
            db.execute('INSERT INTO book_groups(id,root,scope,revision,fingerprint,evidence,review,approved,changed) VALUES(?,?,?,?,?,?,?,?,?)',
                       (identity, str(self.library), str(folder), revision, 'fp-' + name, json.dumps(evidence), text, 0, 0))
            data = dict(context or {})
            if approved_by_app:
                data['automatic_approval'] = {'matcher_version': 'v', 'work_id': 'w'}
            if data:
                db.execute('INSERT INTO candidate_context VALUES(?,?,?)', (identity, revision, json.dumps(data)))
        return identity, paths

    def stuck(self, identity, paths, frozen_revision=1):
        """The book's failed M4B job, frozen at an older revision, with a current source_changed refusal."""
        manifest = {'job_id': str(uuid.uuid4()), 'candidate_id': identity, 'candidate_revision': frozen_revision, 'root': str(self.library),
                    'sources': [{'path': path, 'sha256': hashlib.sha256(Path(path).read_bytes()).hexdigest(), 'fingerprint': {'size': 1, 'modified': 1}} for path in paths],
                    'metadata': {'title': 'Frozen'}, 'destination': str(self.base / 'out.m4b'), 'profile': 'p', 'evidence': {}, 'cover': {},
                    'source_chapters': [], 'cleanup_policy': {'enabled': False}}
        job_id = self.jobs.enqueue(manifest)
        self.jobs._update(job_id, state='needs attention', stage='checking', reason=REFUSED,
                          journal=json.dumps({'failure': {'exception_class': 'ValidationError', 'retryable': False, 'at': 1}}))
        self.refusal(job_id, 'source_changed')
        return job_id

    def refusal(self, job_id, cause, kind='retry'):
        record = retry_refusal.record('Failed M4B retained: Frozen review/source/cover/policy changed; failed job preserved', cause, '2026-10-19T08:00:00+00:00')
        with connect(self.db) as db:
            m4b_readmission.ensure(db)
            seq = db.execute('SELECT COALESCE(MAX(seq),0)+1 FROM m4b_readmissions').fetchone()[0]
            db.execute('INSERT OR REPLACE INTO m4b_readmissions VALUES(?,?,?,?,?,?,?,?)', (job_id, kind, seq, 'refused', None, json.dumps(record), 'a', 'b'))

    def held(self, identity, reason=book_restart.MANUAL_DRAFT, revision=None):
        group = self.group(identity)
        with connect(self.db) as db:
            db.execute('INSERT OR REPLACE INTO automatic_candidates VALUES(?,?,?,?,?,?,?,?)',
                       (identity, revision or group['revision'], group['fingerprint'], 'Held', json.dumps({'reasons': [reason], 'research_history': [{'attempt': 1}]}), time.time() + 300, 'at', 'v'))

    def lease(self, identity, seconds=300):
        with connect(self.db) as db:
            db.execute('INSERT OR REPLACE INTO automatic_manual_drafts VALUES(?,?,?)', (identity, self.group(identity)['revision'], time.time() + seconds))

    def group(self, identity):
        with connect(self.db) as db:
            return dict(db.execute('SELECT * FROM book_groups WHERE id=?', (identity,)).fetchone())

    def context(self, identity):
        with connect(self.db) as db:
            row = db.execute('SELECT revision,data FROM candidate_context WHERE id=?', (identity,)).fetchone()
        return (row[0], json.loads(row[1])) if row else None

    def automatic_row(self, identity):
        with connect(self.db) as db:
            row = db.execute('SELECT * FROM automatic_candidates WHERE id=?', (identity,)).fetchone()
        return dict(row) if row else None

    def job_row(self, job_id):
        return self.jobs._rows('SELECT * FROM audio_jobs WHERE job_id=?', (job_id,))[0]

    def set_aside(self):
        with connect(self.db) as db:
            return [tuple(row) for row in db.execute('SELECT job_id,candidate_id FROM audio_job_set_aside')]


class Reviews:
    """The review service's context read (its own rule: the context only at the book's current revision)."""
    def __init__(self, db):
        self.db = db
        self.lock = threading.RLock()

    def _context(self, row):
        with connect(self.db) as db:
            saved = db.execute('SELECT revision,data FROM candidate_context WHERE id=?', (row['id'],)).fetchone()
        return json.loads(saved[1]) if saved and saved[0] == row['revision'] else {}

    def _row(self, library, identity, revision=None):
        raise ValueError('Candidate no longer current')


class Base(unittest.TestCase):
    def setUp(self):
        AREA.mkdir(parents=True, exist_ok=True)
        self.temp = tempfile.TemporaryDirectory(dir=AREA)
        self.addCleanup(self.temp.cleanup)
        self.c = Catalog(self.temp.name)
        self.addCleanup(self.c.jobs.close)
        patcher = patch.object(MergeService, '_check_repairs')
        patcher.start()
        self.addCleanup(patcher.stop)
        s = MergeService.__new__(MergeService)
        s.jobs = self.c.jobs
        s.operation_lock = threading.RLock()
        s.draining = False
        sorted_root = self.c.base / 'sorted'
        sorted_root.mkdir()
        s.inventory = SimpleNamespace(worker=None, database=self.c.db, group_lock=threading.RLock(),
                                      roots={'Audiobooks': str(self.c.library)}, output_root=str(sorted_root), stop=lambda: None)
        s.reviews = Reviews(self.c.db)
        s.working = SimpleNamespace(admission_clear=lambda row: None)
        s.stage_root = self.c.base / 'staging'
        s.stage_root.mkdir()
        s.cleanup = SimpleNamespace(status=lambda job_id=None: None,pause=Mock())
        self.jobs_state = {'state': 'Idle', 'queued': 0, 'failed': 0}
        s.state = lambda: dict(self.jobs_state)
        s.status_snapshot = lambda: dict(self.jobs_state)  # the real one keeps a monitor connection open
        s.pause = Mock()
        s.invalidate_status = Mock()
        s.jobs.m4b_working_clear = s._m4b_working_clear
        s.jobs.repair_check_failed = s._repair_check_failed
        self.s = s
        self.release_worker = threading.Event()
        self.worker_runs = []
        self.desktop_controls = []
        def work(auto, run_id):
            self.worker_runs.append(run_id)
            self.release_worker.wait(30)
        worker = patch.object(AutomaticProcessing, '_work', work)
        worker.start()
        self.addCleanup(worker.stop)
        s.automatic = AutomaticProcessing(s, research=SimpleNamespace(client=None))
        self.addCleanup(self.finish)

    def finish(self):
        self.release_worker.set()
        thread = self.s.automatic.thread
        if thread:
            thread.join(10)
        self.s.automatic.closed = True
        self.s.automatic._pending_wake.set()
        pending = self.s.automatic._pending_thread
        if pending:
            pending.join(10)
        thread = self.s.automatic.thread  # the pending start may have started one meanwhile
        if thread:
            thread.join(10)
        # Quit answers before its catalog-writing stop thread finishes. Join it even
        # when a test assertion fails, before jobs and the private catalog are closed.
        for control in self.desktop_controls:
            if control.thread:
                control.thread.join(10)
                self.assertFalse(control.thread.is_alive(), 'private Quit thread must finish before catalog cleanup')

    def summary(self, job_id):
        return self.s.attention_summary([job_id]).get(job_id)

    def press(self, identity, job_id, revision=2, discard=False):
        return self.s.start_over('Audiobooks', identity, revision, job_id, discard)


class SourceChangedTests(Base):
    """Ruling 75b (Sergei 2026-10-31): a stopped job whose frozen source no longer matches the file on disk offers Start over
    (Салимов удел: part 1 was repaired and is now smaller than the job froze it). No refusal record is needed."""
    def stopped(self, identity, paths):
        sources = []
        for path in paths:
            facts = os.stat(path)
            sources.append({'path': path, 'size': facts.st_size, 'modified': str(facts.st_mtime_ns), 'sha256': hashlib.sha256(Path(path).read_bytes()).hexdigest(),
                            'fingerprint': {'size': facts.st_size, 'modified': str(facts.st_mtime_ns)}})
        manifest = {'job_id': str(uuid.uuid4()), 'candidate_id': identity, 'candidate_revision': 2, 'root': str(self.c.library), 'sources': sources,
                    'metadata': {'title': 'Frozen'}, 'destination': str(self.c.base / 'out.m4b'), 'profile': 'p', 'evidence': {}, 'cover': {},
                    'source_chapters': [], 'cleanup_policy': {'enabled': True}}
        job_id = self.c.jobs.enqueue(manifest)
        self.c.jobs._update(job_id, state='needs attention', stage='checking sources', reason='Full audio decode failed: [aac @ 0] channel element 0.0 is not allocated',
                            journal=json.dumps({'failure': {'exception_class': 'ValidationError', 'retryable': False, 'at': 1, 'stage': 'checking sources'}}))
        audio_jobs._CHANGED_KEPT.clear()
        return job_id

    def salem(self):
        identity, paths = self.c.book('salem', files=('Салимов удел 1.m4b', 'Салимов удел 2.m4b'), approved_by_app=True)
        return identity, paths, self.stopped(identity, paths)

    def test_admitted_parent_refuses_start_over_before_opening_unchanged_original(self):
        identity, paths = self.c.book('already admitted')
        job_id = self.stopped(identity, paths)
        with connect(self.c.db) as db:
            m4b_readmission.ensure(db)
            db.execute('INSERT INTO m4b_readmissions VALUES(?,?,?,?,?,?,?,?)',
                       (job_id, 'retry', 1, 'admitted', str(uuid.uuid4()), '', 'a', 'b'))
        before = self.c.job_row(job_id)
        with patch('scanner.fresh_stat', side_effect=AssertionError('Start over tried to open an unchanged original')):
            with self.assertRaises(RetryRefused) as result:
                self.press(identity, job_id)
        self.assertEqual(result.exception.cause, 'changed')
        self.assertEqual(self.c.job_row(job_id), before)
        self.assertEqual(self.c.set_aside(), [])
        self.assertTrue(Path(paths[0]).is_file())

    def test_salem_part_one_smaller_than_frozen_offers_start_over_and_the_press_sets_the_job_aside(self):
        identity, paths, job_id = self.salem()
        value = self.summary(job_id)
        self.assertEqual(value['group'], 'other')
        self.assertNotIn('source_changed', value, 'unchanged files: "Stopped — see details", no offer')
        self.assertNotIn('startover', value)
        Path(paths[0]).write_bytes(b'repaired')  # the frame dropped: a smaller file at the same path
        audio_jobs._CHANGED_KEPT.clear()
        value = self.summary(job_id)
        self.assertEqual(value['source_changed'], {'count': 1, 'names': ['Салимов удел 1.m4b']})
        self.assertEqual((value['group'], value['startover'], value['release_ok'], 'retry' in value), ('other', 'automatic', False, False))
        self.assertNotIn('source_changed', self.s.attention_summary(retry=False)[job_id], 'the polled counts never stat the files')
        before = self.c.job_row(job_id)
        part2 = Path(paths[1]).read_bytes()
        answer = self.press(identity, job_id)
        self.assertEqual((answer['set_aside'], answer['released'], answer['outcome']), (True, False, 'automatic'))
        self.assertEqual(self.c.set_aside(), [(job_id, identity)])
        self.assertEqual(self.c.job_row(job_id), before, 'the job row and journal are kept: nothing is deleted')
        self.assertEqual((Path(paths[0]).read_bytes(), Path(paths[1]).read_bytes()), (b'repaired', part2), 'the files are taken as they are now')
        self.assertNotIn(job_id, self.s.attention_summary(), 'out of Output needs attention')

    def test_a_newer_modification_time_alone_counts_and_several_files_are_counted(self):
        identity, paths, job_id = self.salem()
        for path in paths:
            facts = os.stat(path)
            os.utime(path, ns=(facts.st_atime_ns, facts.st_mtime_ns + 5_000_000_000))
        audio_jobs._CHANGED_KEPT.clear()
        self.assertEqual(self.summary(job_id)['source_changed'], {'count': 2, 'names': ['Салимов удел 1.m4b']})

    def test_unchanged_missing_or_unreachable_files_offer_nothing_and_the_press_is_refused(self):
        identity, paths, job_id = self.salem()
        with self.assertRaises(RetryRefused) as refused:
            self.press(identity, job_id)
        self.assertEqual(refused.exception.cause, 'changed')
        os.remove(paths[0])
        audio_jobs._CHANGED_KEPT.clear()
        self.assertNotIn('source_changed', self.summary(job_id), 'a missing file is not a changed one')
        with patch('os.path.isdir', return_value=False):
            audio_jobs._CHANGED_KEPT.clear()
            self.assertNotIn('source_changed', self.summary(job_id), 'a folder the app cannot reach says nothing')
        self.assertEqual(self.c.set_aside(), [])

    def test_a_file_put_back_before_the_press_is_refused(self):
        identity, paths, job_id = self.salem()
        original, facts = Path(paths[0]).read_bytes(), os.stat(paths[0])
        Path(paths[0]).write_bytes(b'repaired')
        audio_jobs._CHANGED_KEPT.clear()
        self.assertIn('source_changed', self.summary(job_id))
        Path(paths[0]).write_bytes(original)
        os.utime(paths[0], ns=(facts.st_atime_ns, facts.st_mtime_ns))
        with self.assertRaises(RetryRefused) as refused:
            self.press(identity, job_id)  # the press opens the files again; the row's cached answer never decides it
        self.assertEqual(refused.exception.cause, 'changed')
        self.assertEqual(self.c.set_aside(), [])

    def test_cleaned_originals_or_a_published_job_offer_nothing(self):
        identity, paths, job_id = self.salem()
        Path(paths[0]).write_bytes(b'repaired')
        with connect(self.c.db) as db:
            db.execute('CREATE TABLE IF NOT EXISTS source_cleanup(job_id TEXT PRIMARY KEY)')
            db.execute('INSERT INTO source_cleanup VALUES(?)', (job_id,))
        audio_jobs._CHANGED_KEPT.clear()
        self.assertNotIn('source_changed', self.summary(job_id), 'originals the app retired are not "changed"')
        with self.assertRaises(RetryRefused):
            self.press(identity, job_id)

    def test_a_saved_review_predicts_the_hold_and_a_current_review_changed_refusal_keeps_its_own_offer(self):
        identity, paths = self.c.book('held', files=('a.m4b', 'b.m4b'))
        job_id = self.stopped(identity, paths)
        Path(paths[0]).write_bytes(b'new')
        audio_jobs._CHANGED_KEPT.clear()
        value = self.summary(job_id)
        self.assertEqual((value['source_changed']['count'], value['startover']), (1, 'manual_draft'))
        self.c.refusal(job_id, 'source_changed')
        audio_jobs._CHANGED_KEPT.clear()
        value = self.summary(job_id)
        self.assertNotIn('source_changed', value, '"review changed" already offers Start over with its own words')
        self.assertEqual(value['startover'], 'manual_draft')


class StartOverTests(Base):
    def test_busy_grouping_refuses_without_waiting_for_its_lock(self):
        identity, paths = self.c.book('group lock')
        job_id = self.c.stuck(identity, paths)
        before = self.c.job_row(job_id)
        lock = Mock()
        lock.acquire.return_value = False
        self.s.inventory.group_lock = lock
        with self.assertRaises(RetryRefused) as result:
            self.press(identity, job_id)
        self.assertEqual(result.exception.cause, 'busy')
        lock.acquire.assert_called_once_with(blocking=False)
        self.assertEqual(self.c.job_row(job_id), before)
        self.assertEqual(self.c.set_aside(), [])

    def test_retained_working_history_offers_only_current_approved_fresh_conversion(self):
        identity, paths = self.c.book('retained', files=('01.mp3', '02.mp3'), context={
            'metadata_approved': True, 'source_coverage_confirmed': True, 'order_confirmed': True})
        job_id = self.c.stuck(identity, paths)
        with patch('storage_relocation_native.retained_job_ids', return_value={job_id}):
            result = self.summary(job_id)
        self.assertIs(result['retained_restart']['allowed'], True)
        self.assertNotIn('startover', result)
        self.assertNotIn('retry', result)
        self.assertNotIn('working', result)

    def test_the_job_is_set_aside_kept_and_the_book_goes_back_to_automatic_processing(self):
        identity, paths = self.c.book('auto', approved_by_app=True)
        job_id = self.c.stuck(identity, paths)
        self.c.held(identity, 'Approved automatically')  # an old record that must not read Queued/Held after the press
        working = self.s.stage_root / job_id / str(uuid.uuid4())
        working.mkdir(parents=True)
        (working / 'source00000.m4b').write_bytes(b'kept')
        before = self.c.job_row(job_id)
        failed = self.c.jobs.status()['failed']
        value = self.summary(job_id)
        self.assertEqual((value['startover'], value['release_ok'], 'retry' in value), ('automatic', False, False))
        answer = self.press(identity, job_id)
        self.assertEqual((answer['set_aside'], answer['released'], answer['outcome']), (True, False, 'automatic'))
        self.assertEqual(answer['pass'], {'action': 'started', 'visit': 'this_run'}, 'nothing was running: Start over starts it (O9)')
        # Kept: the row, its journal and its working files; it is only no longer the book's current job.
        self.assertEqual(self.c.job_row(job_id), before)
        self.assertTrue((working / 'source00000.m4b').is_file())
        self.assertEqual(self.c.set_aside(), [(job_id, identity)])
        self.assertIsNone(self.s.candidate_status(identity), 'no job for the book, so the pass can approve and queue it')
        self.assertNotIn(job_id, self.s.attention_summary(), 'out of Output needs attention')
        self.assertEqual(self.c.jobs.status()['failed'], failed - 1)
        self.assertNotIn(job_id, [job['job_id'] for job in self.c.jobs.status()['jobs']])
        record = self.c.automatic_row(identity)
        self.assertEqual((record['state'], json.loads(record['result'])['reasons'], record['retry_at'], record['revision']), ('Pending', [], None, 2))
        self.assertEqual(json.loads(record['result'])['research_history'], [{'attempt': 1}], 'research history kept')
        with connect(self.c.db) as db:
            marker = book_restart.markers(db)[identity]
        self.assertEqual((marker['kind'], marker['job_id'], marker['visit']), ('start_over', job_id, 'this_run'))
        self.assertEqual(book_restart.state(marker, None, None)['state'], 'waiting')
        self.assertTrue(self.s.automatic.thread.is_alive(), 'the pass is running')

    def test_presses_from_an_outdated_view_change_nothing(self):
        identity, paths = self.c.book('stale')
        job_id = self.c.stuck(identity, paths)
        for revision in (1, 3):
            with self.assertRaises(RetryRefused) as caught:
                self.press(identity, job_id, revision=revision)
            self.assertEqual((str(caught.exception), caught.exception.cause), (RETRY_BOOK_CHANGED, 'changed'))
        with self.assertRaises(RetryRefused):
            self.s.start_over('Audiobooks', str(uuid.uuid4()), 2, job_id)  # another book's id
        self.assertEqual(self.c.set_aside(), [], 'nothing set aside')
        # A refusal of another cause offers no Start over.
        other, other_paths = self.c.book('other')
        other_job = self.c.stuck(other, other_paths)
        self.c.refusal(other_job, 'unsupported_file')
        self.assertNotIn('startover', self.summary(other_job))
        with self.assertRaises(RetryRefused):
            self.press(other, other_job)
        # A newer job for the book: the stuck one is history, not the book's current job.
        newer, newer_paths = self.c.book('newer')
        stuck = self.c.stuck(newer, newer_paths)
        manifest = json.loads(self.c.job_row(stuck)['manifest'])
        manifest['job_id'] = str(uuid.uuid4())
        manifest['metadata'] = {'title': 'Newer work'}
        self.c.jobs.enqueue(manifest)
        with self.assertRaises(RetryRefused):
            self.press(newer, stuck)
        # Positive control, then a second press from the same (now outdated) view.
        self.press(identity, job_id)
        with self.assertRaises(RetryRefused) as caught:
            self.press(identity, job_id)
        self.assertEqual(str(caught.exception), RETRY_BOOK_CHANGED)
        self.assertEqual(self.c.set_aside(), [(job_id, identity)])

    def test_the_transaction_rechecks_every_rule_even_when_the_offer_was_made(self):
        def offered(job_id):
            return patch.object(MergeService, 'attention_summary', lambda service, job_ids=None, retry=True, source_check=None: {job_id: {'startover': 'automatic'}})
        identity, paths = self.c.book('newer')
        stuck = self.c.stuck(identity, paths)
        manifest = json.loads(self.c.job_row(stuck)['manifest'])
        manifest['job_id'] = str(uuid.uuid4())
        manifest['metadata'] = {'title': 'Newer work'}
        self.c.jobs.enqueue(manifest)
        with offered(stuck), self.assertRaises(RetryRefused):
            self.press(identity, stuck)  # a newer job exists
        other, other_paths = self.c.book('other')
        other_job = self.c.stuck(other, other_paths)
        self.c.refusal(other_job, 'unsupported_file')
        with offered(other_job), self.assertRaises(RetryRefused):
            self.press(other, other_job)  # the refusal is not source_changed
        queued, queued_paths = self.c.book('queued')
        queued_job = self.c.stuck(queued, queued_paths)
        self.c.jobs._update(queued_job, state='pending', stage='queued')
        with offered(queued_job), self.assertRaises(RetryRefused):
            self.press(queued, queued_job)  # the job no longer needs attention
        self.assertEqual(self.c.set_aside(), [])

    def test_a_set_aside_job_can_never_be_retried_or_repaired(self):
        identity, paths = self.c.book('aside')
        job_id = self.c.stuck(identity, paths)
        self.press(identity, job_id)
        with self.assertRaises(RetryRefused):
            self.s._m4b_parent(job_id, identity, 1, lambda row: True)  # not the book's current job any more
        # Retry's E6 (newest job) on a job refused before any attempt, the shape Retry requeues as itself.
        other, other_paths = self.c.book('held-before-start')
        held = self.c.stuck(other, other_paths)
        self.c.jobs._update(held, journal='{}')
        with self.c.jobs._db() as db:
            self.assertIsNotNone(self.c.jobs._retry_shape(db, self.c.job_row(held)), 'positive control: Retry would requeue it')
            book_restart.set_aside(db, held, other, 2)
            self.assertIsNone(self.c.jobs._retry_shape(db, self.c.job_row(held)))

    def test_the_failed_parent_of_a_set_aside_child_goes_with_it(self):
        identity, paths = self.c.book('chain')
        parent = self.c.stuck(identity, paths)
        manifest = json.loads(self.c.job_row(parent)['manifest'])
        manifest['job_id'] = str(uuid.uuid4())
        manifest['metadata'] = {'title': 'Retry child'}
        child = self.c.jobs.enqueue(manifest)
        self.c.jobs._update(child, state='needs attention', stage='checking', reason=REFUSED, journal=json.dumps({'failure': {'exception_class': 'ValidationError', 'retryable': False, 'at': 2}}))
        self.c.refusal(child, 'source_changed')
        with self.c.jobs._db() as db:
            self.assertEqual(self.c.jobs._newest_jobs(db, {identity}), {identity: child}, 'positive control: the child is current')
        before = {job_id: self.c.job_row(job_id) for job_id in (parent, child)}
        self.press(identity, child)
        self.assertEqual(sorted(self.c.set_aside()), sorted([(child, identity), (parent, identity)]))
        with self.c.jobs._db() as db:
            self.assertEqual(self.c.jobs._newest_jobs(db, {identity}), {}, 'the old parent does not become current again')
        self.assertIsNone(self.s.candidate_status(identity))
        self.assertEqual([key for key in self.s.attention_summary() if key in before], [])
        self.assertEqual({job_id: self.c.job_row(job_id) for job_id in before}, before, 'both rows kept as they were')

    def test_the_prediction_follows_the_saved_review_hold(self):
        auto, auto_paths = self.c.book('app', approved_by_app=True)
        manual, manual_paths = self.c.book('manual')
        multi, multi_paths = self.c.book('multi', files=('01.mp3', '02.mp3'))
        leased, leased_paths = self.c.book('leased', review=False)
        self.c.lease(leased)
        jobs = {identity: self.c.stuck(identity, paths) for identity, paths in ((auto, auto_paths), (manual, manual_paths), (multi, multi_paths), (leased, leased_paths))}
        expected = {auto: ('automatic', False), manual: ('manual_draft', True), multi: ('manual_draft', False), leased: ('manual_draft', False)}
        for identity, job_id in jobs.items():
            value = self.summary(job_id)
            self.assertEqual((value['startover'], value['release_ok']), expected[identity])
            # The same read-only test the pass runs (AutomaticProcessing.manual_draft).
            group = self.c.group(identity)
            row = {'id': identity, 'revision': group['revision'], 'fingerprint': group['fingerprint'],
                   'review': json.loads(group['review']) if group['review'] else None}
            self.assertEqual(self.s.automatic.manual_draft(row), value['startover'] == 'manual_draft')

    def test_the_combined_press_is_one_transaction(self):
        identity, paths = self.c.book('combined', context={'manual_note': 'hand edit', 'cover_id': 'c'})
        job_id = self.c.stuck(identity, paths)
        self.assertEqual(self.summary(job_id)['release_ok'], True)
        # The discard fails: nothing changes, the job stays current.
        with patch.object(book_restart, 'discard_review', side_effect=book_restart.Changed('x')):
            with self.assertRaises(RetryRefused):
                self.press(identity, job_id, discard=True)
        self.assertEqual(self.c.set_aside(), [])
        self.assertEqual(self.c.group(identity)['review'], json.dumps({'title': 'Reviewed combined'}))
        with patch.object(book_restart, 'mark', side_effect=book_restart.Changed('late')):
            with self.assertRaises(RetryRefused):
                self.press(identity, job_id, discard=True)
        self.assertEqual((self.c.set_aside(), self.c.group(identity)['revision']), ([], 2), 'a late failure rolls the discard back too')
        source = Path(paths[0]).read_bytes()
        answer = self.press(identity, job_id, discard=True)
        self.assertEqual((answer['set_aside'], answer['released'], answer['outcome']), (True, True, 'automatic'))
        group = self.c.group(identity)
        self.assertEqual((group['review'], group['revision'], group['approved']), ('', 3, 0))
        context_revision, context = self.c.context(identity)
        self.assertEqual(context_revision, 3)
        self.assertEqual(context, {
            'metadata_approved': False, 'source_coverage_confirmed': False, 'order_confirmed': False, 'source_hashes': {},
            'automatic_restart': {'candidate_id': identity, 'revision': 3, 'fingerprint': group['fingerprint'],
                                  'review': None, 'job_id': job_id}},
            'old notes, metadata proof, cover and track choices are discarded; only fresh restart authority remains')
        self.assertEqual(self.c.set_aside(), [(job_id, identity)])
        self.assertEqual(Path(paths[0]).read_bytes(), source, 'audio files untouched')

    def test_the_combined_press_needs_release_ok(self):
        multi, paths = self.c.book('multi', files=('01.mp3', '02.mp3'))
        job_id = self.c.stuck(multi, paths)
        with self.assertRaises(RetryRefused):
            self.press(multi, job_id, discard=True)
        leased, leased_paths = self.c.book('leased')
        leased_job = self.c.stuck(leased, leased_paths)
        self.c.lease(leased)
        with self.assertRaises(RetryRefused) as caught:
            self.press(leased, leased_job, discard=True)
        self.assertEqual((str(caught.exception), caught.exception.cause), (MergeService.EDITING, 'editing'))
        self.assertEqual(self.c.set_aside(), [])
        self.assertTrue(self.c.group(multi)['review'] and self.c.group(leased)['review'])


class FreshConversionTests(Base):
    def reviewed(self):
        identity, paths = self.c.book('retained originals', files=('01.mp3','02.mp3','03.mp3'))
        job_id = self.c.stuck(identity, paths)
        parent = self.c.job_row(job_id)
        fresh = json.loads(parent['manifest'])
        sources = []
        for original in fresh['sources']:
            path=Path(original['path'])
            stat=path.stat()
            sources.append(dict(original,size=stat.st_size,modified=str(stat.st_mtime_ns),
                                fingerprint={'size':stat.st_size,'modified':str(stat.st_mtime_ns)}))
        hashes={member_key(source['path']):source for source in sources}
        keys=list(hashes)
        reviewed={'title':'Newly approved English title'}
        context={'metadata_approved':True,'source_coverage_confirmed':True,'order_confirmed':True,
                 'track_order':keys,'included':keys,'cover_id':'approved-cover','source_hashes':hashes}
        with connect(self.c.db) as db:
            db.execute('UPDATE book_groups SET review=? WHERE id=?',(json.dumps(reviewed),identity))
            db.execute('INSERT INTO candidate_context VALUES(?,?,?)',(identity,2,json.dumps(context)))
        fresh.update(job_id=str(uuid.uuid4()),candidate_revision=2,metadata=reviewed,sources=sources,
                     output_root=self.s.inventory.output_root,destination=str(Path(self.s.inventory.output_root)/'Series'/'New title.m4b'),
                     cover={'id':'approved-cover'},chapters=[],cleanup_policy={'enabled':True,'empty_source_folders':False})
        def verify(*args,**kwargs):
            self.assertEqual(args,('Audiobooks',identity,2))
            self.assertTrue(kwargs['allow_existing_job'])
            for source in sources:
                if hashlib.sha256(Path(source['path']).read_bytes()).hexdigest()!=source['sha256']:
                    raise ValueError('Source changed — review required')
            return fresh
        self.s.reviews.build_manifest=Mock(side_effect=verify)
        return identity,paths,parent,fresh

    def test_fresh_conversion_waits_while_paused_and_keeps_retained_rows_and_bytes(self):
        identity,paths,parent,fresh=self.reviewed()
        job_id=parent['job_id']
        from working_lifecycle import WorkingLifecycle
        self.s.working=WorkingLifecycle(self.c.db,self.s.stage_root)
        attempt=str(uuid.uuid4())
        self.c.jobs._update(job_id,state='running',attempt_id=attempt)
        self.s.working.begin(dict(json.loads(parent['manifest']),attempt_id=attempt))
        stage=self.s.stage_root/job_id/attempt
        stage.mkdir(parents=True)
        kept=stage/'source00000.mp3'
        self.s.working.planned(stage,kept)
        kept.write_bytes(b'retained working source')
        self.c.jobs._update(job_id,state='needs attention')
        parent=self.c.job_row(job_id)
        def receipts():
            with connect(self.c.db) as db:
                return [tuple(row) for table in ('working_attempts','working_files')
                        for row in db.execute('SELECT * FROM '+table+' WHERE job_id=?',(job_id,))]
        before=receipts()
        originals=[Path(path).read_bytes() for path in paths]
        with patch('storage_relocation_native.retained_job',return_value=True),patch('working_lifecycle.retained_job',return_value=True):
            request=self.s.start_new_conversion('Audiobooks',identity,2,job_id)
            self.assertEqual((request['state'],request['kind']),('queued',m4b_readmission.FRESH_CONVERSION))
            self.s.reviews.build_manifest.assert_not_called()
            self.assertIsNone(self.c.jobs._thread,'the press must leave the paused queue alone')
            self.assertEqual(self.worker_runs,[],'the automatic pass must stay paused')
            with self.assertRaisesRegex(RetryRefused,'can’t be retried or cleared'):
                self.s.clear_working_files('Audiobooks',identity,2,job_id)
            child=self.s._next_m4b_readmission()  # same admission hook as a resumed audiobook queue
        self.assertEqual(child,fresh['job_id'])
        self.assertNotEqual(child,job_id)
        child_row=self.c.job_row(child)
        manifest=json.loads(child_row['manifest'])
        self.assertIsNone(child_row['attempt_id'])
        self.assertEqual((manifest['candidate_revision'],manifest['destination'],manifest['cleanup_policy']),
                         (2,fresh['destination'],fresh['cleanup_policy']))
        self.assertNotEqual(manifest['destination'],json.loads(parent['manifest'])['destination'])
        self.assertNotEqual(manifest['cleanup_policy'],json.loads(parent['manifest'])['cleanup_policy'])
        with connect(self.c.db) as db:
            self.assertTrue(retry_intent.guard(db,manifest,fresh,fresh['output_root']))
            self.assertEqual(m4b_readmission.describe(db,job_id)['child_job_id'],child)
        self.assertEqual(self.c.job_row(job_id),parent)
        self.assertEqual(receipts(),before)
        self.assertEqual(kept.read_bytes(),b'retained working source')
        self.assertEqual([Path(path).read_bytes() for path in paths],originals)
        self.assertEqual(self.c.set_aside(),[])

    def test_fresh_conversion_keeps_originals_and_retires_no_history_on_source_proof_refusal(self):
        identity,paths,parent,_=self.reviewed()
        job_id=parent['job_id']
        with patch('storage_relocation_native.retained_job',return_value=True):
            self.s.start_new_conversion('Audiobooks',identity,2,job_id)
            Path(paths[-1]).write_bytes(b'changed fixture original')
            self.assertIsNone(self.s._next_m4b_readmission())
        with connect(self.c.db) as db:
            result=m4b_readmission.describe(db,job_id)
            self.assertEqual(db.execute('SELECT COUNT(*) FROM audio_jobs').fetchone()[0],1)
        self.assertEqual((result['state'],result['reason']),('refused','Source changed — review required'))
        self.assertEqual(Path(paths[-1]).read_bytes(),b'changed fixture original')
        self.assertEqual(self.c.job_row(job_id),parent)


    def test_older_retry_requires_review_then_uses_the_new_approved_revision_and_policy(self):
        identity,paths,original_parent,fresh=self.reviewed()
        job_id=original_parent['job_id']
        self.c.jobs._update(job_id,journal='{}',reason='Work refused before its attempt')
        parent=self.c.job_row(job_id)
        revision,approved=self.c.context(identity)
        with connect(self.c.db) as db:
            db.execute('DELETE FROM m4b_readmissions WHERE parent_job_id=?',(job_id,))
            db.execute('UPDATE candidate_context SET data=? WHERE id=?',(json.dumps(dict(approved,metadata_approved=False)),identity))
        current=self.summary(job_id)
        self.assertNotIn('retry',current)
        self.assertFalse(current['fresh_review']['allowed'])
        self.assertIn('Manual review',current['fresh_review']['reason'])
        with self.assertRaisesRegex(RetryRefused,'earlier review'):
            self.s.retry_blocked_job('Audiobooks',identity,revision,job_id)
        with self.assertRaisesRegex(RetryRefused,'Manual review'):
            self.s.start_new_conversion('Audiobooks',identity,revision,job_id)
        self.s.reviews.build_manifest.assert_not_called()
        with connect(self.c.db) as db:
            db.execute('UPDATE candidate_context SET data=? WHERE id=?',(json.dumps(approved),identity))
        self.assertTrue(self.summary(job_id)['fresh_review']['allowed'])
        self.assertEqual(self.s.start_new_conversion('Audiobooks',identity,revision,job_id)['state'],'queued')
        child=self.s._next_m4b_readmission()
        self.assertEqual(child,fresh['job_id'])
        detail=json.loads(self.c.job_row(child)['manifest'])
        self.assertEqual((detail['destination'],detail['cleanup_policy']),(fresh['destination'],fresh['cleanup_policy']))
        self.assertEqual(self.c.job_row(job_id),parent)
        self.assertTrue(all(Path(path).is_file() for path in paths))


class ReleaseTests(Base):
    def releasable(self, name='one', **kwargs):
        identity, paths = self.c.book(name, context={'manual_note': 'hand edit'}, **kwargs)
        self.c.held(identity)
        return identity, paths

    def test_release_discards_the_saved_review_and_sends_the_book_back(self):
        identity, paths = self.releasable()
        older = self.c.stuck(identity, paths)
        self.press(identity, older)  # an older job, set aside: kept
        self.c.held(identity, revision=2)
        source = Path(paths[0]).read_bytes()
        answer = self.s.release('Audiobooks', identity, 2)
        self.assertEqual((answer['released'], answer['outcome'], answer['pass']['action'], answer['pass']['visit']), (True, 'automatic', 'running', 'this_run'))
        group = self.c.group(identity)
        self.assertEqual((group['review'], group['revision']), ('', 3))
        self.assertIsNone(self.c.context(identity))
        self.assertEqual((self.c.automatic_row(identity)['state'], self.c.automatic_row(identity)['revision']), ('Pending', 3))
        self.assertEqual(Path(paths[0]).read_bytes(), source)
        self.assertEqual(self.c.set_aside(), [(older, identity)], 'the older job is kept')
        with connect(self.c.db) as db:
            self.assertEqual(book_restart.markers(db)[identity]['kind'], 'release')
        self.assertIn(identity, self.s.automatic._requeued, 'the running run reaches it next')

    def test_release_refuses_every_book_it_does_not_cover(self):
        def refused(identity, revision=2):
            with self.assertRaises(RetryRefused) as caught:
                self.s.release('Audiobooks', identity, revision)
            return caught.exception.cause
        multi, _ = self.releasable('multi', files=('01.mp3', '02.mp3'))
        self.assertEqual(refused(multi), 'changed', 'a multi-file book can be queued by hand')
        leased, _ = self.releasable('leased')
        self.c.lease(leased)
        self.assertEqual(refused(leased), 'editing')
        other, _ = self.c.book('other-hold', context={'manual_note': 'x'})
        self.c.held(other, 'Cover source unavailable')
        self.assertEqual(refused(other), 'changed', 'held for another reason')
        approved, _ = self.c.book('approved', approved_by_app=True)
        self.c.held(approved)
        self.assertEqual(refused(approved), 'changed', 'an approval record at its revision: not held for a saved review')
        with_job, job_paths = self.releasable('job')
        self.c.stuck(with_job, job_paths)
        self.assertEqual(refused(with_job), 'changed', 'a book with a job')
        current, _ = self.releasable('outdated')
        self.assertEqual(refused(current, revision=1), 'changed')
        for identity in (multi, leased, other, approved, with_job, current):
            self.assertTrue(self.c.group(identity)['review'], 'nothing discarded')
        with patch.object(book_restart, 'discard_review', side_effect=__import__('sqlite3').OperationalError('database is locked')):
            self.assertEqual(refused(current), 'busy')

    def test_release_selected_takes_each_book_alone_and_starts_once(self):
        books = [self.releasable('b%d' % index)[0] for index in range(3)]
        multi, _ = self.releasable('multi', files=('01.mp3', '02.mp3'))
        changed, _ = self.releasable('changed')
        with patch.object(AutomaticProcessing, 'request_start', return_value={'action': 'started'}) as start:
            answer = self.s.release_selected('Audiobooks', [(identity, 2) for identity in books] + [(multi, 2), (changed, 1)])
        self.assertEqual(answer['released'], 3)
        self.assertEqual(sorted((item['id'], item['cause']) for item in answer['refused']), sorted([(multi, 'changed'), (changed, 'changed')]))
        self.assertEqual(start.call_count, 1, 'one start, after the last book')
        self.assertEqual(answer['pass'], {'action': 'started', 'visit': 'this_run'})
        self.assertEqual([self.c.group(identity)['review'] for identity in books], ['', '', ''])


class PassTests(Base):
    """The pass reaches a book put back (n), and the press starts it or waits for its blocker (O9, O12)."""
    def test_requeue_while_running_paused_and_after_the_last_research_step(self):
        auto = self.s.automatic
        auto.start()
        self.assertEqual(auto.requeue('book-a'), 'this_run')
        checkpoint = {'pending': ['x'], 'done': ['book-a', 'y'], 'deferred': ['book-a']}
        deferred = checkpoint['deferred']
        self.assertTrue(auto._take_requeued(checkpoint))
        self.assertEqual(checkpoint, {'pending': ['book-a', 'x'], 'done': ['y'], 'deferred': []})
        self.assertIs(checkpoint['deferred'], deferred, 'changed in place: the worker holds that list')
        auto._closing_run = True
        self.assertEqual(auto.requeue('book-b'), 'next_run')
        self.release_worker.set()
        auto.thread.join(10)
        # A paused run continues from its saved checkpoint: the book is put back on it.
        with connect(self.c.db) as db:
            db.execute("UPDATE automatic_runs SET state='Paused',phase='research',checkpoint=?", (json.dumps({'pending': ['x'], 'done': ['book-c'], 'deferred': []}),))
        self.assertEqual(auto.requeue('book-c'), 'this_run')
        self.assertEqual(json.loads(auto._run_row()['checkpoint']), {'pending': ['book-c', 'x'], 'done': [], 'deferred': []})

    def test_a_book_put_back_during_the_conversion_wait_is_researched_in_the_same_run(self):
        visited = []
        rows = Mock(side_effect=lambda library, identity, revision=None: visited.append(identity) or (_ for _ in ()).throw(ValueError('gone')))
        auto = AutomaticProcessing.__new__(AutomaticProcessing)
        auto.__dict__.update(self.s.automatic.__dict__)
        merge = SimpleNamespace(reviews=SimpleNamespace(_row=rows), candidate_status=lambda identity: None, resume=Mock())
        calls = {'n': 0}
        def state():
            calls['n'] += 1
            if calls['n'] == 2:  # the conversion wait's idle check (one read before it looks for queued work: 0.30.0 item F)
                auto.requeue('late-book')  # a Start over press while the run waits for conversions
            return {'state': 'Idle', 'queued': 0, 'cleanup_active': False, 'failed': 0}
        merge.state = state
        auto.merge = merge
        auto.thread = threading.current_thread()  # requeue takes the running path
        with connect(self.c.db) as db:
            db.execute("INSERT INTO automatic_runs VALUES('run','Running','research',?,'','a','b',0)", (json.dumps({'pending': [], 'done': [], 'deferred': []}),))
        worker = threading.Thread(target=REAL_WORK, args=(auto, 'run'), daemon=True)
        worker.start()
        worker.join(10)
        if worker.is_alive():
            auto.stop_event.set()
            worker.join(10)
            self.fail('the run never finished')
        self.assertEqual(visited, ['late-book'])
        self.assertEqual(auto._run_row()['state'], 'Completed')

    def test_request_start_outcomes(self):
        auto = self.s.automatic
        self.assertEqual(auto.request_start(), {'action': 'started'})
        self.assertEqual(auto.request_start(), {'action': 'running'})
        self.release_worker.set()
        auto.thread.join(10)
        with connect(self.c.db) as db:
            db.execute("UPDATE automatic_runs SET state='Paused',phase='research'")
        self.release_worker.clear()
        self.assertEqual(auto.request_start(), {'action': 'continued'})
        self.release_worker.set()
        auto.thread.join(10)
        self.assertEqual(auto.request_start(server_closing=True)['action'], 'blocked', 'a blocker that cannot clear')
        self.assertIsNone(auto.start_pending)

    def test_a_blocked_press_leaves_one_pending_start_that_fires_when_the_blocker_clears(self):
        auto = self.s.automatic
        notified = Mock()
        auto.on_change = notified
        self.jobs_state['state'] = 'Pausing'  # only Pausing blocks Start (ruling 34)
        with patch.object(automatic_processing, 'PENDING_POLL', 0.05):
            first = auto.request_start()
            self.assertEqual((first['action'], first['pending_kind']), ('pending', 'conversion'))
            self.assertEqual(auto.request_start()['action'], 'pending')
            self.assertEqual(auto.start_pending, {'kind': 'conversion'}, 'one pending start for the app')
            status = auto.status(jobs=dict(self.jobs_state))
            self.assertEqual((status['start_pending'], status['start_block']), ({'kind': 'conversion'}, {'kind': 'conversion', 'clears': True}))
            time.sleep(0.3)
            self.assertIsNone(auto.thread, 'still waiting while the blocker holds')
            self.jobs_state['state'] = 'Paused'  # the jobs were paused: the blocker cleared
            deadline = time.monotonic() + 5
            while not (auto.thread and auto.thread.is_alive()) and time.monotonic() < deadline:
                time.sleep(0.02)
            self.assertTrue(auto.thread and auto.thread.is_alive(), 'started by itself, with no press')
            self.assertIsNone(auto.start_pending)
            self.assertTrue(notified.called, 'the next poll shows it')

    def test_every_start_tells_the_server_which_library_it_scans(self):
        auto = self.s.automatic
        server = SimpleNamespace(active_library=None)
        auto.on_started = lambda: setattr(server, 'active_library', 'Audiobooks')
        self.assertEqual(auto.request_start(), {'action': 'started'})
        self.assertEqual(server.active_library, 'Audiobooks', 'a pass started by Start over shows its scan as Start does')

    def test_cancel_another_blocker_and_a_blocker_that_cannot_clear(self):
        auto = self.s.automatic
        self.jobs_state['state'] = 'Pausing'  # only Pausing blocks Start (ruling 34)
        with patch.object(automatic_processing, 'PENDING_POLL', 0.05):
            auto.request_start()
            auto.cancel_start()
            self.assertIsNone(auto.start_pending)
            self.jobs_state['state'] = 'Paused'
            time.sleep(0.3)
            self.assertIsNone(auto.thread, 'cancelled: it does not start when the blocker clears')
            # Conversion, then a scan: it keeps waiting and changes kind.
            self.jobs_state['state'] = 'Pausing'  # only Pausing blocks Start (ruling 34)
            auto.request_start()
            self.s.inventory.worker = SimpleNamespace(is_alive=lambda: True)
            self.jobs_state['state'] = 'Paused'
            deadline = time.monotonic() + 5
            while auto.start_pending == {'kind': 'conversion'} and time.monotonic() < deadline:
                time.sleep(0.02)
            self.assertEqual(auto.start_pending, {'kind': 'scan'})
            # A blocker that cannot clear ends it.
            auto.volatile_failure = {'diagnostic': {}, 'reason': 'x', 'candidate_result': {}}
            deadline = time.monotonic() + 5
            while auto.start_pending is not None and time.monotonic() < deadline:
                time.sleep(0.02)
            self.assertIsNone(auto.start_pending)
            self.assertIsNone(auto.thread)


class PendingStartStopTests(Base):
    """Senua M1 and M2 (v0.19.0 review; probe senua-0190/probe_pending.py): Quit, Stop and the app's own safety stops
    end a pending start, and no start fires once Quit or shutdown has begun. Before the fix a pending start fired during
    the Quit drain (which could then hang Quit at "finishing") and after a disk-full or working-file hold."""
    def setUp(self):
        super().setUp()
        poll = patch.object(automatic_processing, 'PENDING_POLL', 0.05)
        poll.start()
        self.addCleanup(poll.stop)
        self.notified = Mock()
        self.s.automatic.on_change = self.notified

    def pending(self):
        """A book converts, so Start over leaves one pending start."""
        self.jobs_state['state'] = 'Pausing'  # only Pausing blocks Start (ruling 34)
        answer = self.s.automatic.request_start()
        self.assertEqual((answer['action'], answer['pending_kind']), ('pending', 'conversion'))

    def never_starts(self, case):
        time.sleep(0.4)  # eight polls of the pending loop
        auto = self.s.automatic
        self.assertIsNone(auto.thread, case + ': nothing started by itself')
        self.assertIsNone(auto.start_pending, case)
        loop = auto._pending_thread
        if loop:
            loop.join(5)
            self.assertFalse(loop.is_alive(), case + ': the pending loop ended')

    def test_quit_ends_a_pending_start_and_quit_finishes(self):
        from desktop_backend import DesktopControl
        self.pending()
        self.s.cleanup.thread = None
        self.s.cleanup.current = None
        self.s._post_current = None
        lock = threading.Lock()
        server = SimpleNamespace(merge=self.s, inventory=self.s.inventory, closing=False, merge_admissions=0, control_lock=lock,
                                 control_condition=threading.Condition(lock), scan_active=lambda: False, finish_shutdown=Mock())
        self.s.automatic.server_closing = lambda: server.closing  # as BrowserServer wires it
        control = DesktopControl(server)
        self.desktop_controls.append(control)
        stopped = threading.Event()
        real_stop = self.s.automatic.stop_work
        def stop(*args, **kwargs):
            try:
                return real_stop(*args, **kwargs)
            finally:
                stopped.set()
        with patch.object(self.s.automatic, 'stop_work', side_effect=stop):
            self.assertEqual(control.quit()['phase'], 'finishing')
            self.assertTrue(server.closing, 'the request immediately refuses further controls')
            # Quit's stops run on its owned thread (0.22.3); completion, not the
            # immediate request reply, is the boundary for the cancellation check.
            self.assertTrue(stopped.wait(5), 'Quit must signal the automatic stop promptly')
            self.assertTrue(self.s.draining)
            self.assertIsNone(self.s.automatic.start_pending, 'Quit ends the pending start')
            self.assertTrue(self.notified.called, 'the next poll shows it')
            self.jobs_state['state'] = 'Paused'  # clearing the blocker cannot revive the cancelled start
            self.never_starts('Quit')
            control.thread.join(5)
            self.assertFalse(control.thread.is_alive(), 'Quit does not hang at finishing')
            self.assertEqual(control.phase, 'exiting', control.error)
            server.finish_shutdown.assert_called_once_with()

    def test_a_start_never_fires_once_quit_or_shutdown_has_begun(self):
        auto = self.s.automatic
        server = SimpleNamespace(closing=False)
        auto.server_closing = lambda: server.closing
        self.pending()
        # Web shutdown sets closing first; automatic.close() comes only after the scan is joined (finish_shutdown).
        # The blocker clears inside that window: the start re-reads the flag right before it fires.
        server.closing = True
        self.jobs_state['state'] = 'Paused'
        self.never_starts('shutdown')
        # A Start over press admitted before Quit reaches request_start after it, carrying the flag it read then.
        self.assertEqual(auto.request_start(server_closing=False)['action'], 'blocked')
        server.closing = False
        self.s.draining = True  # a desktop Quit drain, read from the merge service
        self.assertEqual(auto.request_start()['action'], 'blocked')
        self.assertIsNone(auto.thread)
        self.assertIsNone(auto.start_pending)
        self.assertEqual(auto.status(jobs=dict(self.jobs_state))['start_block']['kind'], 'closing')
        self.assertFalse(auto.status(jobs=dict(self.jobs_state))['can_start'])

    def test_stop_and_the_safety_stops_end_a_pending_start(self):
        auto = self.s.automatic
        for force, case in ((True, 'disk-full or working-file hold'), (False, 'Stop automatic processing')):
            self.notified.reset_mock()
            self.pending()
            auto.stop(force=force)  # jobs.on_space_hold and jobs.on_working_hold call stop(force=True)
            self.assertIsNone(auto.start_pending, case)
            self.assertTrue(self.notified.called, case + ': the next poll shows it')
            self.assertIsNone(auto.status(jobs={'state': 'Paused', 'queued': 1, 'failed': 0})['start_pending'],
                              case + ': no "waiting to start" row or notice')
            self.jobs_state['state'] = 'Paused'  # the jobs worker returned after the hold; the queue is kept
            self.never_starts(case)


class MarkerListTests(Base):
    """The Started over marker on list rows, the release flag, and the Started over filter (follow-up 3, sections 2 and 4)."""
    def auto(self, identity, state, reasons=()):
        group = self.c.group(identity)
        with connect(self.c.db) as db:
            db.execute('INSERT OR REPLACE INTO automatic_candidates VALUES(?,?,?,?,?,?,?,?)',
                       (identity, group['revision'], group['fingerprint'], state, json.dumps({'reasons': list(reasons)}), None, 'at', 'v'))
        return {'state': state, 'reasons': list(reasons)}

    def marked(self, name, **kwargs):
        identity, paths = self.c.book(name, **kwargs)
        with connect(self.c.db) as db:
            book_restart.mark(db, identity, 'start_over', None)
        return identity

    def row(self, identity, automatic=None, job=None):
        return {'id': identity, 'automatic': automatic, 'creation': {'job': job}}

    def test_each_marker_state_on_a_list_row(self):
        app = self.marked('app', approved_by_app=True)
        cases = [(None, None, {'state': 'waiting'}), ('Researching', None, {'state': 'working'}),
                 ('Waiting for source', None, {'state': 'working', 'source_wait': True}),
                 ('Held', ['Cover source unavailable'], {'state': 'held'}), ('Held', [book_restart.MANUAL_DRAFT], {'state': 'held', 'hold': 'manual_draft'}),
                 ('Needs attention', ['x'], {'state': 'failed'})]
        for state, reasons, expected in cases:
            automatic = self.auto(app, state, reasons or ()) if state else None
            value = self.s.restart_view([self.row(app, automatic)])[0]['restart']
            self.assertEqual({key: value.get(key) for key in expected}, expected, state)
            self.assertEqual(value['kind'], 'start_over')
            self.assertNotIn('expect', value, 'an app-approved book is not held')
        self.assertEqual(self.s.restart_view([self.row(app, None, {'state': 'Queued'})])[0]['restart']['state'], 'queued')
        self.assertNotIn('restart', self.s.restart_view([self.row(app, None, {'state': 'Audiobook created'})])[0], 'ended')
        self.assertNotIn('restart', self.s.restart_view([self.row(app, None, {'state': 'Output needs attention'})])[0], 'ended')
        manual = self.marked('manual')
        value = self.s.restart_view([self.row(manual)])[0]['restart']
        self.assertEqual((value['expect'], value['release_expected']), ('hold', True))
        multi = self.marked('multi', files=('01.mp3', '02.mp3'))
        value = self.s.restart_view([self.row(multi)])[0]['restart']
        self.assertEqual((value['expect'], value['release_expected']), ('hold', False), 'a multi-file book never gets the button')
        self.assertNotIn('restart', self.s.restart_view([self.row(self.c.book('plain')[0])])[0], 'no marker, no state')

    def test_next_run_only_while_the_run_that_passed_the_book_runs(self):
        identity = self.marked('late')
        self.s.automatic.start()
        run = self.s.automatic._run_row()
        with connect(self.c.db) as db:
            book_restart.set_visit(db, identity, 'next_run', run['id'])
        self.assertEqual(self.s.restart_view([self.row(identity)])[0]['restart'].get('visit'), 'next_run')
        with connect(self.c.db) as db:
            book_restart.set_visit(db, identity, 'next_run', 'an-earlier-run')
        self.assertNotIn('visit', self.s.restart_view([self.row(identity)])[0]['restart'])

    def held(self, name, **kwargs):
        identity = self.c.book(name, **kwargs)[0]
        return identity, self.auto(identity, 'Held', [book_restart.MANUAL_DRAFT])

    def test_the_release_flag_follows_the_saved_review_hold(self):
        one, auto = self.held('one')
        row = self.s.restart_view([self.row(one, auto)])[0]
        self.assertEqual((row['release'], row['automatic']['hold'], row['automatic']['lease']), ({'allowed': True}, 'manual_draft', False))
        multi, auto = self.held('multi', files=('01.mp3', '02.mp3'))
        self.assertEqual(self.s.restart_view([self.row(multi, auto)])[0]['release'], {'allowed': False})
        leased, auto = self.held('leased')
        self.c.lease(leased)
        row = self.s.restart_view([self.row(leased, auto)])[0]
        self.assertEqual((row['release'], row['automatic']['lease']), ({'allowed': False}, True))
        busy, auto = self.held('busy')
        self.assertEqual(self.s.restart_view([self.row(busy, auto, {'state': 'Queued'})])[0]['release'], {'allowed': False}, 'a book with a job')
        other = self.c.book('other')[0]
        row = self.s.restart_view([self.row(other, self.auto(other, 'Held', ['Cover source unavailable']))])[0]
        self.assertNotIn('release', row, 'held for another reason')

    def test_the_started_over_filter_order_and_counts(self):
        waiting = self.marked('waiting')
        working = self.marked('working')
        self.auto(working, 'Researching')
        held = self.marked('held')
        self.auto(held, 'Held', [book_restart.MANUAL_DRAFT])
        failed = self.marked('failed')
        self.auto(failed, 'Needs attention', ['x'])
        queued = self.marked('queued')
        order, counts = self.s.restart_index({queued: {'state': 'Queued'}})
        self.assertEqual(sorted(order, key=lambda key: order[key]), [failed, waiting, working, held])
        self.assertNotIn(queued, order, 'queued by automatic processing: it has left the filter')
        self.assertEqual(counts, {'waiting': 1, 'working': 1, 'held': 1, 'failed': 1, 'next_run': 0, 'release': 1})
        self.c.lease(held)
        self.assertEqual(self.s.restart_index({})[1]['release'], 0, 'no release while an editor is open')

    def test_the_book_list_accepts_and_applies_the_filter(self):
        from review_backend import CandidateReviewService
        waiting = self.marked('waiting')
        plain = self.c.book('plain')[0]
        failed = self.marked('failed')
        self.auto(failed, 'Needs attention', ['x'])
        listed = []
        def candidates(label, limit=100, offset=0, search='', status='all', ids=None):
            listed.append(ids)
            return {'rows': [{'id': identity, 'revision': 2, 'fingerprint': 'fp-' + name} for identity, name in ((waiting, 'waiting'), (plain, 'plain'), (failed, 'failed'))
                             if ids is None or identity in ids], 'total': 3}
        reviews = CandidateReviewService.__new__(CandidateReviewService)
        reviews.inventory = SimpleNamespace(database=self.c.db, candidates=candidates)
        reviews.page_local = threading.local()
        reviews.jobs = self.s
        reviews.enrich = lambda row, check_sources=True: dict(row, automatic=None, creation={'job': None})
        self.s.converted_ids = lambda: set()
        page = reviews._page(status='restarted')
        self.assertEqual(([row['id'] for row in page['rows']], page['total']), ([failed, waiting], 2), 'failed first: it needs Sergei')
        self.assertEqual(page['rows'][1]['restart']['state'], 'waiting')
        self.assertEqual((page['restart_counts']['waiting'], page['restart_counts']['failed']), (1, 1))
        self.assertEqual(listed, [{waiting, failed}])
        searched = reviews._page(status='restarted', search='a')  # a search lists every match; the filter decides each row
        self.assertEqual([row['id'] for row in searched['rows']], [failed, waiting])
        self.assertNotIn('restart_counts', reviews._page(status='all'), 'counts only in this filter')


REAL_WORK = AutomaticProcessing._work


class RouteTests(unittest.TestCase):
    def setUp(self):
        # Local, socket-free route fixture: importing this suite patches no other suite.
        self.route_id = str(uuid.uuid4())
        self.server = BrowserServer.__new__(BrowserServer)
        self.server.server_address = ('127.0.0.1', 5211)
        self.server.server_port = 5211
        self.server.token = 'fixture-token'
        self.server.closing = False
        self.server.control_lock = threading.Lock()
        self.server.control_condition = threading.Condition(self.server.control_lock)
        self.server.merge_admissions = 0
        self.server.recovery_operations = 0
        self.server.inventory = SimpleNamespace(worker=None, roots={'Audiobooks': 'fixture-audio'})
        self.merge = SimpleNamespace(state=Mock(return_value={'state': 'Paused', 'queued': 0, 'failed': 0}))
        self.server.merge = self.merge

    def identity(self):
        return {'library': 'Audiobooks', 'id': self.route_id, 'revision': 1}

    def test_fast_startover_refusal_and_queued_fresh_route_need_no_status_refresh(self):
        from merge_service import StartOverRefused
        job=str(uuid.uuid4())
        self.merge.start_over=Mock(side_effect=StartOverRefused(RETRY_BOOK_CHANGED,'changed'))
        self.merge.start_new_conversion=Mock(return_value={'state':'queued','kind':'fresh_conversion'})
        self.merge.restart_row=Mock(side_effect=AssertionError('unexpected row refresh'))
        self.merge.automatic=SimpleNamespace(status=Mock(side_effect=AssertionError('unexpected status refresh')))
        body=self.identity()|{'job_id':job}
        self.assertEqual(self.call('/api/audiobook/startover',body)[:2],
                         (409,{'error':RETRY_BOOK_CHANGED,'cause':'changed'}))
        self.assertEqual(self.call('/api/audiobook/start-new-conversion',body)[:2],
                         (202,{'state':'queued','kind':'fresh_conversion'}))

    def call(self, path, data=None):
        handler = Handler.__new__(Handler)
        handler.server = self.server
        handler.path = path
        handler.headers = Message()
        handler.headers['Host'] = '127.0.0.1:5211'
        handler.headers['X-Books-Token'] = self.server.token
        payload = json.dumps(data or {}).encode()
        handler.headers['Content-Type'] = 'application/json'
        handler.headers['Content-Length'] = str(len(payload))
        handler.rfile = io.BytesIO(payload)
        handler.result = None
        handler.response = lambda status, body, content_type='application/json': setattr(handler, 'result', (status, body, content_type))
        handler.do_POST()
        return handler.result

    def test_start_over_release_and_cancel_routes(self):
        job = str(uuid.uuid4())
        automatic = SimpleNamespace(status=Mock(return_value={'state': 'Running'}), cancel_start=Mock())
        self.merge.automatic = automatic
        self.merge.start_over = Mock(return_value={'set_aside': True, 'outcome': 'automatic', 'pass': {'action': 'started'}, 'row': None})
        self.merge.release = Mock(return_value={'released': True, 'pass': {'action': 'running'}, 'row': None})
        self.merge.release_selected = Mock(return_value={'released': 1, 'refused': [], 'pass': {'action': 'running'}})
        self.merge.restart_row = Mock(return_value={'id': self.route_id})
        self.server.scan_active = lambda: False
        status, body, _ = self.call('/api/audiobook/startover', self.identity() | {'job_id': job, 'discard_review': True})
        self.assertEqual((status, body['automatic_processing']), (202, {'state': 'Running'}))
        self.merge.start_over.assert_called_once_with('Audiobooks', self.route_id, 1, job, True, server_closing=False)
        self.assertEqual(self.call('/api/audiobook/startover', self.identity() | {'job_id': job, 'discard_review': 'yes'})[0], 400)
        self.assertEqual(self.call('/api/audiobook/startover', self.identity() | {'job_id': job, 'extra': 1})[0], 400)
        self.merge.start_over.side_effect = RetryRefused(RETRY_BOOK_CHANGED, 'changed')
        status, body, _ = self.call('/api/audiobook/startover', self.identity() | {'job_id': job})
        self.assertEqual((status, body), (409, {'error': RETRY_BOOK_CHANGED, 'cause': 'changed', 'row': {'id': self.route_id}}))
        self.assertEqual(self.call('/api/audiobook/release', self.identity())[0], 202)
        items = [{'id': str(uuid.uuid4()), 'revision': 2}, {'id': str(uuid.uuid4()), 'revision': 3}]
        self.assertEqual(self.call('/api/audiobook/release-selected', {'library': 'Audiobooks', 'items': items})[0], 202)
        self.assertEqual(self.merge.release_selected.call_args.args[1], [(items[0]['id'], 2), (items[1]['id'], 3)])
        self.assertEqual(self.call('/api/audiobook/release-selected', {'library': 'Audiobooks', 'items': items + items[:1]})[0], 400, 'each book once')
        self.assertEqual(self.call('/api/audiobook/release-selected', {'library': 'Audiobooks', 'items': []})[0], 400)
        self.assertEqual(self.call('/api/automatic/cancel-start', {})[0], 202)
        automatic.cancel_start.assert_called_once_with()
        self.assertEqual(self.call('/api/automatic/cancel-start', {'x': 1})[0], 400)

