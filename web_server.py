"""Loopback-only browser interface for inventory, reviewed metadata and audiobook jobs."""
import contextlib
import argparse
import copy
import time
import json
import os
from pathlib import Path
import secrets
import signal
import sys
import threading
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

from catalog_owner import BASE, catalog_lock
from merge_service import QUIET_MAX_AGE, StatusUnavailable, MergeService, ApprovalRefused
from review_backend import ATTENTION_GROUPS
from metadata import GENRES
from scanner import DEFAULT_ROOTS, Inventory, connect
from action_queue import ActionQueue
import background_work
import series_backfill

PORT = 5210
MAX_BODY = 256 * 1024

def version():
    # package.json is the single version source; packaged backends carry a generated VERSION.
    try:
        value = json.loads((BASE / 'package.json').read_text(encoding='utf-8'))['version']
        if isinstance(value, str) and value.strip():
            return value.strip()
    except (OSError, ValueError, KeyError, TypeError):
        pass
    try:
        return (BASE / 'VERSION').read_text(encoding='utf-8').strip()
    except OSError:
        return 'prototype'

CLEANUP_STEPS = {'recovery copies', 'originals', 'temporary', 'folders', 'former outputs', 'verifying replacement', 'retiring former outputs'}
# Conversion steps as the four steps shown to the user (Step N of 4); measured sub-steps share their step.
CONVERSION_STEPS = {'checking sources': 1, 'repairing': 1, 'preparing': 1, 'source copies': 1, 'checking audio': 2, 'matching format': 2, 'normalizing': 2,
                    'joined audio': 2, 'creating': 3, 'encoding': 3, 'checking': 4, 'copying': 4, 'publishing': 4}
ACTIVITY_STATES = {'Running': 'running', 'Pausing': 'pausing', 'Paused': 'paused', 'Needs attention': 'attention'}
ACTIVITY_ORDER = {'conversion': 0, 'cleanup': 1, 'identity': 2, 'series': 3, 'scan': 4}


def _measure(source, unit=None):
    """done/total/unit (+item/items) when they form a real measurement; otherwise indeterminate."""
    done = source.get('completed') if isinstance(source, dict) else None
    total = source.get('total') if isinstance(source, dict) else None
    if type(done) not in (int, float) or type(total) not in (int, float) or not total > 0 or not 0 <= done <= total:
        return {'indeterminate': True}
    value = {'done': done, 'total': total, 'unit': source.get('unit') or unit, 'indeterminate': False}
    fraction = source.get('fraction')
    if type(fraction) in (int, float) and 0 <= fraction <= 1:
        value['fraction'] = fraction
    if type(source.get('item')) is int and type(source.get('items')) is int and 1 <= source['item'] <= source['items']:
        value.update(item=source['item'], items=source['items'])
    return value


def activities(jobs, scan, scan_library, automatic, started_at=None, now_ms=None):
    """Every running activity as one row (ProgressRows spec): what it is doing now and, where measurable, how far.

    One row per kind, in the spec's fixed order: conversion, originals cleanup (and the temporary
    files after it), the finished-book identity check, and scan or research. step_started_at is
    exact where the work records it, else when this server first saw the step (started_at memo).
    Labels and step text are the UI's, except the research step, which is the research's own text.
    """
    import time
    now_ms = int(time.time() * 1000) if now_ms is None else now_ms
    memo = started_at if started_at is not None else {}
    rows = []
    jobs = jobs if isinstance(jobs, dict) else {}
    progress = jobs.get('progress')
    if jobs.get('current_title') and isinstance(progress, dict) and progress.get('phase') and not progress.get('attention'):
        step = progress['phase']
        kind = 'cleanup' if step in CLEANUP_STEPS else 'conversion'
        unit = {'encoding': 'seconds', 'originals': 'files', 'recovery copies': 'files'}.get(step)
        row = {'id': kind, 'kind': kind, 'subject': jobs['current_title'], 'step': step,
               'state': ACTIVITY_STATES.get(jobs.get('state'), 'running'), 'reason': progress.get('reason', '')} | _measure(progress, unit)
        if jobs.get('current_task_kind')=='duplicate_source_cleanup':row['task_kind']='duplicate_source_cleanup'
        media=jobs.get('current_media_failure')
        if isinstance(media,dict) and media.get('schema')=='books-media-failure-v1':row['media_failure']=media
        if kind == 'conversion':
            row.update(step_index=CONVERSION_STEPS.get(step, 1), step_count=4)
        if type(progress.get('started')) is int:
            row['step_started_at'] = progress['started']
        rows.append(row)
    held = jobs.get('attention_row')
    if isinstance(held, dict) and not any(row['kind'] == 'cleanup' for row in rows):
        rows.append({'id': 'cleanup', 'kind': 'cleanup', 'subject': held.get('title') or '', 'step': held.get('phase') or 'originals',
                     'state': 'attention', 'reason': held.get('reason') or '', 'task_kind':held.get('task_kind'),
                     'book_id': held.get('book_id'), 'held_total': held.get('held_total') or 1, 'cause': held.get('cause') or 'other'} | _measure(held, 'files'))
    check = jobs.get('published_check')
    if isinstance(check, dict):
        row = {'id': 'identity', 'kind': 'identity', 'subject': '', 'step': 'identity', 'state': 'running'} | _measure(check, 'books')
        if type(check.get('started')) is int:
            row['step_started_at'] = check['started']
        rows.append(row)
    series = jobs.get('series_update')
    if isinstance(series, dict) and isinstance(series.get('title'), str) and series['title']:
        # v0.16.12 series backfill: "Updating series: <title> · N of M books".
        rows.append({'id': 'series', 'kind': 'series', 'subject': series['title'], 'step': 'series ' + ('updating' if series.get('step') == 'updating' else 'looking up'),
                     'state': 'running'} | _measure({'completed': series.get('done'), 'total': series.get('total')}, 'books'))
    if scan_library and isinstance(scan, dict):
        checked, pending = scan.get('checked'), scan.get('pending')
        measured = _measure({'completed': checked, 'total': checked + pending}, 'files') if type(checked) is int and type(pending) is int else {'indeterminate': True}
        rows.append({'id': 'scan', 'kind': 'scan', 'subject': scan_library, 'step': 'scanning', 'step_text': scan.get('current') or '', 'state': 'running'} | measured)
    elif isinstance(automatic, dict) and automatic.get('state') in ('Running', 'Stopping') and automatic.get('phase') == 'research':
        current = automatic.get('current') if isinstance(automatic.get('current'), dict) else {}
        text = ' - '.join(part for part in (current.get('source'), current.get('stage')) if isinstance(part, str) and part)
        rows.append({'id': 'scan', 'kind': 'scan', 'subject': current.get('title', '') if isinstance(current.get('title'), str) else '', 'step': 'researching',
                     'step_text': text, 'state': 'pausing' if automatic['state'] == 'Stopping' else 'running'} | _measure(automatic.get('research_pass'), 'books'))
    seen = set()
    for row in rows:
        # Research's subject is the book being researched; its step (the sweep) keeps one clock.
        key = (row['id'], row['step'], '' if row['step'] == 'researching' else row['subject'])
        seen.add(key)
        if 'step_started_at' not in row:
            row['step_started_at'] = memo.setdefault(key, now_ms)
    for key in [key for key in memo if key not in seen]:
        del memo[key]
    return sorted(rows, key=lambda row: ACTIVITY_ORDER[row['kind']])


def needs_you_only(jobs, automatic, rows, scanning, queue):
    """0.29.0 item 8 (Judy section 8): True only when nothing runs, nothing waits and the app will not act by itself, so
    only Sergei's review of Needs attention can move things on. The page never guesses this: a scheduled cleanup retry,
    a metadata retry, a queued action or a book waiting to be checked each make it False."""
    jobs = jobs if isinstance(jobs, dict) else {}
    automatic = automatic if isinstance(automatic, dict) else {}
    queue = queue if isinstance(queue, dict) else {}
    counts = jobs.get('attention_counts')
    attention = sum(value for key, value in counts.items() if key != 'all' and type(value) is int and value > 0) if isinstance(counts, dict) else int(jobs.get('failed') or 0)
    running = any(isinstance(row, dict) and row.get('state') in ('running', 'pausing') for row in rows or [])
    admission = jobs.get('start_admission') if isinstance(jobs.get('start_admission'), dict) else {}
    retry = jobs.get('retry_checks') if isinstance(jobs.get('retry_checks'), dict) else {}
    maintenance = jobs.get('maintenance') if isinstance(jobs.get('maintenance'), dict) else {}
    waiting = (int(jobs.get('queued') or 0) > 0 or bool(queue.get('queued_actions')) or bool(queue.get('queue_running')) or int(retry.get('waiting') or 0) > 0
               or admission.get('state') in ('checking', 'waiting') or bool(jobs.get('start_waiting')) or int(jobs.get('todo_still_checking') or 0) > 0
               or maintenance.get('state') in ('checking', 'stopping') or bool(jobs.get('timed_retry')) or bool(jobs.get('cleanup_active')))
    automatic_busy = (automatic.get('state') in ('Running', 'Stopping', 'Paused') or bool(automatic.get('start_pending'))
                      or automatic.get('next_retry_at') is not None)
    # jobs['state'] is the queue worker's momentary state, not work: the rows, counts and schedules above decide.
    return bool(attention > 0 and not running and not scanning and not waiting and not automatic_busy)


STARTED = time.monotonic()  # the engine's own start: "Loaded in" counts from here
# Startup (ruling 28; Judy's 0.22.1 UX spec, section 3). The shell owns step 1 (the process is launching); the engine
# reports the rest. Parts are what the page may show, each whole: absent from /api/state until it arrives.
LOAD_STEPS = ('engine', 'catalog', 'session', 'sources', 'books')  # 'sources': the 0.29.0 check pass (items 1, 3, 5)
LOAD_PARTS = ('library', 'status', 'books', 'attention', 'jobs')
NOT_YET = 'Not yet: Books Arranger is still loading. This works when loading finishes.'
# Read-only presses (View metadata, Open folder) work as soon as the books are on screen (3.6).
LOOKING = {'/api/inspect', '/api/open-folder', '/api/candidate/names', '/api/author-rules'}  # 0.22.2: opening Edit names only reads (Judy 1.7)
# Ruling 75a (2026-10-31): reads that arrive as POSTs (a details panel, a "Goes to" preview, opening a folder, the names editor,
# the author rules, a delete preview that is not queued) change nothing, so their reply no longer throws away the shared
# status computation (Handler.response, status_control): under load every panel read restarted it from the beginning.
READ_ONLY_POSTS = frozenset(LOOKING | {'/api/candidate/routing-preview', '/api/candidate/approve-preview', '/api/candidate/delete-preview',
                                       '/api/candidate/join-preview','/api/sorting-moves','/api/filing/record','/api/filing/could-not',
                                       '/api/audiobook/finished-metadata/preview'})
# 0.30.0 sorting moves (Sergei 2026-11-18, items 2, 5 and 6): the planned list (read) and its approval (moves only the books of
# the exact list Sergei saw, named by its digest). Nothing moves a book in Sorted without that approval.
SORTING_ROUTES = ('/api/sorting-moves', '/api/sorting-moves/apply',
                  '/api/audiobook/finished-metadata/preview', '/api/audiobook/finished-metadata/apply',
                  # 0.31.0 milestone B (R18, R24): the app applies the list itself. Two reads for the page: the record of the
                  # renames and moves it made (Judy 3.4) and the books it could not rename or move, with reason keys (3.4a).
                  '/api/filing/record', '/api/filing/could-not')
def approve_code(text):
    """Each Approve gate its own code (2026-10-26, «Спящие красавицы»: every other refusal read "Approve was not accepted"), so
    the row names the real reason and the next step. Unknown gates answer 'refused' and the row shows the engine's sentence."""
    for code, marks in APPROVE_CODES:
        if any(mark in text for mark in marks):
            return code
    return 'title' if text == 'Type a title first.' else 'refused'


APPROVE_CODES = (('changed', ('Candidate changed', 'Source files changed', 'evidence changed')), ('moved', ('Destination changed',)),
                 ('job_exists', ('Audiobook job already exists',)), ('name_taken', ('already exists',)),
                 # 0.31.0 step 1c (destination_clash.REFUSED): another row plans this name or a waiting book has it.
                 ('same_name', ('Another book would get the same name',)),
                 ('format', ('Audio format needs an encoding decision',)), ('profiles', ('audio profiles differ',)),
                 ('chapters', ('carry their own chapters', 'must keep its chapters', 'has no chapters of its own', 'without its own chapters', 'could not be checked; the whole set')),
                 ('cover', ('Cover not verified', 'Cover evidence bytes changed', 'Cover decoder unavailable', 'Neutral artwork cache changed')),
                 ('sources', ('Source files unavailable or unreadable', 'Folder contents could not be checked')),
                 ('draft', ('Manual draft retained',)), ('closing', ('is closing',)), ('binding', ('Collection source/component binding changed',)),
                 ('identity', ('Book identity uncertain', 'Author and work not independently verified', "couldn't read this book's identity")))
NAMES_ROUTES = ('/api/candidate/names', '/api/candidate/names-save', '/api/candidate/names-forget')
# 0.29.0 item 4: light_novel is a yes/no field beside collection (entered_names.FIELDS and BOOL_FIELDS are the store's).
NAME_FIELDS = ('title', 'author', 'series', 'number', 'universe', 'collection', 'light_novel')
NAME_BOOLS = ('collection', 'light_novel')
NAMES_QUEUED = {'retry': 'A retry is queued for this book. Cancel it to use this.', 'repair': 'A repair is queued for this book. Cancel it to use this.',
                'delete': 'A delete is queued for this book. Cancel it to use this.'}


class LoadAborted(Exception):
    """Quit, a stop or an update arrived while loading: the loader ends at its next checkpoint."""


def still_loading(server):
    loading = getattr(server, 'loading', None)
    return loading is not None and not loading.finished


class Loading:
    """What the startup loader is doing: its step and counter, when either last moved, the named cause it waits for,
    whether ending it now is safe, and the parts the page may show. Ages, never clock times: a clock change cannot fake
    progress. took_ms stays for the session, so a reloaded page shows the same "Loaded in"."""

    def __init__(self, started=None):
        self.lock = threading.Lock()
        self.started = STARTED if started is None else started
        self.step, self.done, self.total, self.unit = 'catalog', None, None, None
        self.moved = time.monotonic()
        self.waiting_for = None
        self.writing = 0
        self.parts = set()
        self.took_ms = None
        self.error = ''
        self.abort = threading.Event()

    def checkpoint(self):
        if self.abort.is_set():
            raise LoadAborted('Loading stopped')

    def begin(self, step, total=None, unit=None):
        self.checkpoint()
        with self.lock:
            self.step, self.total, self.unit = step, total, unit
            self.done = 0 if total is not None else None
            self.moved = time.monotonic()

    def advance(self, done, total=None):
        self.checkpoint()
        with self.lock:
            if total is not None:
                self.total = total
            if done != self.done:
                self.done = done
                self.moved = time.monotonic()

    def ready(self, *parts):
        with self.lock:
            self.parts.update(parts)
            self.moved = time.monotonic()

    @contextlib.contextmanager
    def changing(self):
        """The loader is writing the catalog: restarting the engine now is not offered (restart_safe false)."""
        with self.lock:
            self.writing += 1
        try:
            yield
        finally:
            with self.lock:
                self.writing -= 1

    def finish(self):
        with self.lock:
            self.parts.update(LOAD_PARTS)
            self.step, self.done, self.total, self.unit = 'done', None, None, None
            self.took_ms = round((time.monotonic() - self.started) * 1000)
            self.moved = time.monotonic()

    @property
    def finished(self):
        return self.took_ms is not None

    def view(self):
        with self.lock:
            step = self.step
            return {'step': step, 'n': LOAD_STEPS.index(step) + 1 if step in LOAD_STEPS else len(LOAD_STEPS), 'of': len(LOAD_STEPS),
                    'done': self.done, 'total': self.total, 'unit': self.unit,
                    'progress_age_ms': max(0, round((time.monotonic() - self.moved) * 1000)),
                    'waiting_for': copy.deepcopy(self.waiting_for), 'restart_safe': not self.writing,
                    'parts': {name: name in self.parts for name in LOAD_PARTS}, 'took_ms': self.took_ms, 'error': self.error}


class BrowserServer(ThreadingHTTPServer):
    allow_reuse_address = False
    daemon_threads = True
    loading = None  # Loading while the deferred catalog loads; kept after it ends (took_ms)
    loader = None
    merge_factory = None

    def __init__(self, address, inventory, merge_factory=None, defer=False):
        """defer=True (the desktop and browser apps): bind and answer at once; start_loading() opens the catalog in the
        background. Without it the catalog is opened here, as tests and tools expect."""
        if address[0] != '127.0.0.1':
            raise ValueError('Books Arranger only binds to IPv4 loopback')
        self.inventory = inventory
        self.token = secrets.token_urlsafe(32)
        self.instance = secrets.token_hex(16)
        self.loaded_version = version()
        self.restart_context = False
        self.active_library = None
        self.control_lock = threading.Lock()
        self.control_condition = threading.Condition(self.control_lock)
        self.merge_admissions = 0
        self.recovery_operations = 0
        self.merge = None
        self.closing = False
        self.loading = None
        self.loader = None
        self.merge_factory = merge_factory
        super().__init__(address, Handler)
        if defer:
            self.loading = Loading()
            self.loading.ready('library', 'status')  # the inventory is open: folders, filters and file counts
            return
        try:
            self.merge = self._open_merge()
            self._start_background()
            self._restore_queue()
        except BaseException:
            try:
                if self.merge is not None:
                    self.merge.close()
                    self.merge=None
            finally:
                super().server_close()
            raise

    @property
    def actions(self):
        """Queued Retry, Repair and Delete book (0.22.1, Judy section 1): one per server, in memory only. Made on first
        use, so a server built without __init__ (tests) has one too."""
        value = self.__dict__.get('_actions')
        if value is None:
            value = self.__dict__['_actions'] = ActionQueue(self)
            value.explainer = self.explain_blocker
        return value

    def explain_blocker(self, kind, item):
        """0.30.0: the blocker object of a queued action as /api/state gives it (background_work.explain_one), for a press's
        own answer: the jobs fields read now (jobs_now), the running action from the queue."""
        merge = self.merge
        try:
            jobs = merge.jobs_now() if callable(getattr(type(merge), 'jobs_now', None)) else {}
        except Exception:
            jobs = {}
        running = self.actions.view().get('queue_running')
        return background_work.explain_one(kind, item, jobs, running, merge)

    def _open_merge(self, progress=None):
        factory = self.merge_factory
        if factory is None:
            from merge_service import MergeService
            factory = MergeService
        cache = Path(self.inventory.database).parent / 'merge-cache'
        merge = factory(self.inventory, cache, progress=progress) if progress is not None else factory(self.inventory, cache)
        # Whatever starts automatic processing (Start, Start over, release, a pending start), its scan is the
        # Audiobooks library's: the scan line and progress row follow it as after the Start button.
        automatic=getattr(merge,'automatic',None)
        if automatic is not None and hasattr(automatic,'on_started'):automatic.on_started=lambda:setattr(self,'active_library','Audiobooks')
        # A start that fires later (the O12 pending start) reads the server's closing flag at that moment, as the
        # control gate does for a press: nothing starts once Quit or shutdown has begun.
        if automatic is not None and hasattr(automatic,'server_closing'):automatic.server_closing=lambda:self.closing
        # Rulings 69 and 71h: moving a finished book is always a queued action (Cancel while it waits; never stopped half
        # way), whether Sergei pressed it or the book was published before reaching the folder he chose.
        if hasattr(merge,'run_move'):
            # 0.31.0 milestone B (R26): the move's origin travels with its queued action ('rules': the app's own, no Cancel).
            merge.move_requester=lambda move,title:self.actions.enqueue('move',move['candidate_id'],title,{'move_id':move['move_id']}|({'origin':move['origin']} if move.get('origin') else {}),always=True)
        return merge

    def _check_sources(self, merge, **options):
        """The 0.29.0 check pass, never fatal: a failure leaves every book listed and every folder in place.
        0.30.0 item A: it runs in retained-runtime mode too (see Retained-runtime passes, below)."""
        check = getattr(merge, 'check_sources', None)
        if check is None or self.closing:
            return None
        try:
            return check(**options)
        except Exception as error:
            print(f'Books Arranger could not check the source folders: {error}', file=sys.stderr, flush=True)
            return None

    def _check_sources_later(self, after=None, **options):
        """The pass on its own thread. after: a thread the pass waits for first (the scan worker that asked for it)."""
        merge = self.merge

        def run():
            if after is not None and after is not threading.current_thread():
                after.join()
            self._check_sources(merge, **options)
        threading.Thread(target=run, name='books-source-check', daemon=True).start()

    RETURN_RETRY_SECONDS = 15
    RETURN_TRIES = 8

    def _check_sources_returned(self, roots):
        """A root that answers again (Check again, the page's 30 s re-check): its pass, on its own thread, waiting for a pass
        already running (wait=True). Senua D-m3: the route records the root as answering before this pass runs, so the page
        stops asking about it; a pass that was skipped (a scan ran, then was stopped: a stopped scan runs no pass) or failed
        is tried again, RETURN_RETRY_SECONDS apart, at most RETURN_TRIES more times, until a pass has checked the root
        (this one, or a finished scan's). Never while a scan runs: its own end runs a pass for every root."""
        merge = self.merge
        asked = time.monotonic()

        def checked():
            stamps = merge.__dict__.get('_source_checked_at') or {}
            import source_presence
            return all(stamps.get(source_presence._key(root), float('-inf')) >= asked for root in roots)

        def run():
            tries = 0
            while True:
                if self.closing or checked():
                    return
                worker = getattr(self.inventory, 'worker', None)
                if worker is not None and worker.is_alive():
                    # Senua D-m3 (0.29.0 final review): a running scan is waited for, never counted as a try. A scan longer
                    # than the eight tries (about 2 min) used them all up, and if it was then stopped (no pass at its end)
                    # the root that came back stayed unchecked until the next finished scan or launch.
                    time.sleep(self.RETURN_RETRY_SECONDS)
                    continue
                if self._check_sources(merge, roots=roots, wait=True) is not None or tries >= self.RETURN_TRIES:
                    return
                tries += 1
                time.sleep(self.RETURN_RETRY_SECONDS)
        threading.Thread(target=run, name='books-source-check', daemon=True).start()

    def _check_sources_after_scan(self):
        """0.29.0 (Judy section 0): a finished scan runs the check pass. The scan calls this on its own worker thread, and a
        pass refuses while a scan worker is alive (check_sources), so the pass waits for that worker to end (Futaba M-2,
        Senua S-m9: started at once it saw the worker alive and never ran). A scan started meanwhile ends with its own pass."""
        self._check_sources_later(after=threading.current_thread())

    # Retained-runtime passes (0.30.0 item A). v0.28.2 turned every background pass off while the catalog runs in
    # retained-runtime mode (historical staging, chapter-repair, cover and series-backfill files the storage move copied
    # without resume or disposal authority), as a blanket guard beside its per-job ones; later passes copied the gate. A
    # portable installation is always in that mode (its binding needs a source detach, and a detach needs the retained
    # registration), so since Sergei's 14 Nov move none of these ran. Each runs again: the source check, housekeeping
    # (recovery purge, working and finished-book cleanup, series backfill, optional fields), the published-book check
    # with its regroup pass, the restart restore and the queued-actions restore. A retained job is left alone by each,
    # as by its retry, cleanup and recovery purge since v0.28.2 (retained_job), and native_io refuses to write or delete
    # a retained file whatever asks. Move recovery stays off in that mode (MergeService.__init__): not reviewed here.
    def _start_background(self):
        # 0.29.0 (Judy section 0): a finished scan runs the check pass.
        self.inventory.after_scan = self._check_sources_after_scan
        if hasattr(self.merge,'start_retention'):self.merge.start_retention(self.recovery_admission)
        # Published-book hashing reads every finished book from the library share; it must not delay health.
        if hasattr(self.merge,'start_published_check'):self.merge.start_published_check()

    def _restore_queue(self):
        """The queued actions saved before the last close come back (ActionQueue.restore); never fatal. Each repeats its
        own checks when it runs (a retained job's Retry is refused there) and starts no queue."""
        if self.closing:
            return
        try:
            self.actions.restore()
        except Exception as error:
            print(f'Books Arranger could not take back the queued actions: {error}', file=sys.stderr, flush=True)

    def _restore_saved_work(self, merge):
        # The restart-intent rules decide what resumes; the conversion queue never takes a retained job.
        if self.closing:
            return
        restore=getattr(merge,'restore_work_after_restart',None)
        if restore is not None:
            try:restore()
            except Exception as error:
                # Recovery admission can refuse independently of a successful catalog load. Nothing starts, and the
                # jobs line says so (Senua R-m5): a refused restore never reads as a deliberate pause.
                print(f'Books Arranger could not resume saved work: {error}', file=sys.stderr, flush=True)
                report=getattr(merge,'report_restore_failure',None)
                if report is not None:
                    try:report(error)
                    except Exception:pass

    # ------------------------------------------------------------------ startup loader (ruling 28, 0.22.1)
    # Sergei 2026-10-25: "Show me the screen and load whatever you want after." The engine used to open the whole
    # catalog before it answered anything: 1 min 40 s on the 706 MB catalog with no window. Now it answers at once and
    # loads here, reporting its step, its counter and the parts the page may show.
    def start_loading(self):
        self.loader = threading.Thread(target=self._load, name='books-loader', daemon=True)
        self.loader.start()
        return self.loader

    def _load(self):
        loading = self.loading
        try:
            self._load_catalog(loading)
            # 0.30.0 (Sergei, Q4: remember): the queued actions saved before the last close wait again ('loading' until
            # loading ends), ahead of any press made while loading. Read here, in the catalog step: it needs the catalog only.
            self._restore_queue()
            loading.begin('session', 0, 'items')
            merge = self._open_merge(progress=lambda done, total: loading.advance(done, total))
            if loading.abort.is_set():
                merge.close()
                raise LoadAborted('Loading stopped')
            self.merge = merge
            # 0.29.0 (Judy section 1): the check pass is part of loading, before the list appears, so it never shows ghosts.
            loading.begin('sources', 0, 'books')
            # Senua S-m4 (stall half): the loader's abort stops the pass, so a Quit while a share stalls is not held up by it.
            self._check_sources(merge, progress=lambda done, total: loading.advance(done, total), stop=loading.abort)
            loading.checkpoint()
            # Step 5: the first status (counted per book) and the first book page, so the page's first reads are warm.
            loading.begin('books', 0, 'books')
            warm = getattr(merge, 'warm_status', None)
            jobs = warm(progress=lambda done, total: loading.advance(done, total)) if callable(warm) else merge.state()
            automatic = merge.automatic.status(jobs=jobs, scanning=False, server_closing=self.closing) if hasattr(merge, 'automatic') else None
            self._loaded_jobs = (jobs, automatic)
            loading.ready('jobs', 'attention')
            loading.checkpoint()
            pager = getattr(merge, 'cached_page', None)
            if callable(pager):
                # Poll readers may time out while the one shared first-page read
                # still runs. Pending work is not a failed catalog load.
                while True:
                    loading.checkpoint()
                    try:
                        pager(100, 0, '', 'converted')
                        break
                    except StatusUnavailable:
                        # cached_page joins its existing single flight; do not
                        # rebuild the service/status or start another reader.
                        if loading.abort.wait(.1):
                            loading.checkpoint()
            loading.ready('books')
            loading.checkpoint()
            self.inventory.after_scan = self._check_sources_after_scan  # starts nothing: a finished scan runs the check pass
            loading.finish()
            # Background work (recovery retention, series and optional-field lookups, the published-book check, the saved
            # conversions) changes the catalog and reads the library share, which the first status needs too. 0.31.1 (Sergei,
            # 2026-11-24: loaded in 4 min 40 s, then "Stuck" for over an hour): it started as loading ended, the recovery
            # cleanup took the engine's one Python core, and the first status after loading never finished, so every page
            # read answered "still updating" with no earlier answer to give. It now starts once that status has an answer.
            if self._first_status(loading):
                self._start_background()
                self._restore_saved_work(merge)
        except LoadAborted:
            return
        except BaseException as error:
            if loading.abort.is_set():
                return  # stopped while loading: whatever failed after that is not the load's failure
            # The engine ends with its message (its exit is the shell's Stopped); loading changes nothing it cannot redo.
            message = str(error)[:512] or type(error).__name__
            with loading.lock:
                loading.error = message
            try:
                print('Books Arranger could not load the catalog: ' + message, file=sys.stderr, flush=True)
            except Exception:
                pass
            with self.control_condition:
                self.closing = True
            threading.Thread(target=self.finish_shutdown, name='books-load-failed', daemon=True).start()

    FIRST_STATUS_HOLD = 600.0  # seconds the background work waits for the first status after loading, at most

    def _first_status(self, loading):
        """0.31.1: on the loader, after loading: the first status computation (the shared one the page's reads join) runs
        until it has an answer, so the background work never starts beside it. True: start the background work now (the
        answer came, the computation failed, or FIRST_STATUS_HOLD passed). False: the engine is closing or was stopped."""
        deadline = time.monotonic() + self.FIRST_STATUS_HOLD
        stopped = lambda: self.closing or loading.abort.is_set() or self.merge is None or self.merge.__dict__.get('_closing')
        while not stopped():
            try:
                self.polled_jobs()
                return True
            except StatusUnavailable:
                if time.monotonic() >= deadline:
                    return not stopped()
                loading.abort.wait(.05)  # each read already waited for the computation (STATUS_WAIT)
            except Exception:
                return not stopped()  # it failed: it no longer needs the engine to itself
        return False

    def _load_catalog(self, loading):
        """Step 2: the catalog's own checks, and the stored book groups brought up to date (a grouping change rebuilds them
        once, after an update: about 12 s on the live catalog). Rebuilding writes the catalog: no restart is offered."""
        from catalog_contention import groups_current, synchronize_groups
        roots = list(self.inventory.source_roots('Audiobooks')) if hasattr(self.inventory, 'source_roots') else [self.inventory.roots['Audiobooks']]
        loading.checkpoint()
        if not groups_current(self.inventory, roots):
            with loading.changing(), self.inventory.group_lock:
                synchronize_groups(self.inventory, roots)
        loading.checkpoint()

    def stop_loading(self, timeout=60.0):
        """Quit, a stop or an update while loading: the loader ends at its next checkpoint (a catalog write it began
        finishes first). Raises TimeoutError, as an inventory worker does, if it has not ended. 0.31.1: a loader still
        waiting for the first status after loading (_first_status) is stopped and waited for too, so it never starts the
        background work after the close stopped it."""
        loader = self.loader
        if self.loading is None or self.loading.finished and not (loader is not None and loader.is_alive()):
            return
        self.loading.abort.set()
        if loader is not None and loader is not threading.current_thread():
            loader.join(timeout)
            if loader.is_alive():
                raise TimeoutError('Loading has not reached its safe checkpoint; ownership retained')

    def still_loading(self):
        return still_loading(self)

    @contextlib.contextmanager
    def recovery_admission(self):
        with self.control_condition:
            if self.closing or self.scan_active() or self.merge_admissions:raise ValueError('App is busy or closing; recovery deletion waits')
            self.merge_admissions+=1
            self.recovery_operations+=1
        try:yield
        finally:
            with self.control_condition:
                self.merge_admissions-=1;self.recovery_operations-=1;self.control_condition.notify_all()

    def server_close(self):
        if self.loading is not None:
            self.loading.abort.set()
        if self.merge is not None:
            self.merge.close()
            self.merge = None
        super().server_close()

    ADMISSIONS_CLOSE = 30.0  # seconds a shutdown waits for presses still running (desktop Quit waits for them first, saying so)

    def finish_shutdown(self):
        import critical_sections
        self.stop_loading()  # Quit while loading: nothing else runs yet (Judy 3.2)
        # Nothing waiting runs any more; the waiting actions are saved for the next start (0.30.0, Sergei Q4: remember).
        # One already running holds an admission, waited for below; if it comes back to wait, it is saved in its place.
        self.actions.close()
        # 0.30.0 item F: bounded like every other wait of the close (it had none). A press still running after the bound
        # keeps ownership: the close fails as 'blocked', and the desktop status says what still runs. Senua's 0.30.0
        # review, M4: while a file change is open (a Delete book's file loop: critical_sections), the press is waited for to
        # that change's end, up to critical_sections.FILE_CHANGE_BOUND.
        started = time.monotonic()
        with self.control_condition:
            while self.merge_admissions:
                waited = time.monotonic() - started
                if waited >= critical_sections.FILE_CHANGE_BOUND or waited >= self.ADMISSIONS_CLOSE and not critical_sections.open_sections():
                    raise TimeoutError('A press is still running; ownership retained')
                self.control_condition.wait(timeout=.5)
        self.inventory.stop()
        worker=self.inventory.worker
        if worker and worker.is_alive():
            worker.join(timeout=20)
            if worker.is_alive():raise TimeoutError('Inventory worker has not reached its safe checkpoint; ownership retained')
        if self.merge is not None:self.merge.close()
        self.shutdown()

    def scan_active(self):
        return bool(self.inventory.worker and self.inventory.worker.is_alive())

    def run_queued(self, item):
        """ActionQueue's runner for the presses ruling 35 queues (Approve and its kin, Keep as separate books, Scan again, Remove
        from list, Remove this copy, Save and Forget names, Start or Resume scanning): the same call the press makes, every
        check made again now. Returns the outcome fields ({'result': 'done', 'answer'} or {'result': 'refused', 'code', 'error'}),
        or None when a blocker came back (the action waits again)."""
        merge = self.merge
        action, book, args = item['action'], item['book_id'], item['args']
        try:
            if action in ('approve', 'convert'):
                extra = {'names': args['names']} if args.get('names') is not None else {}
                if args.get('fingerprint'):extra['fingerprint'] = args['fingerprint']  # ruling 76a: the files he saw
                result = merge.approve_book(book, args['revision'], args.get('title'), args.get('author'), without_missing=action == 'convert',
                                            choice=args.get('choice'), path=args.get('path'), **extra)
                # Futaba's 0.22.3 QA, m-1: the book's list row too, so the strip names its status when it leaves the list.
                return {'result': 'done', 'answer': {'job_id': result['job_id'], **({'list_row': result['list_row']} if result.get('list_row') else {})}}
            if action == 'separate':
                return {'result': 'done', 'answer': merge.keep_separate(book, args['revision'])}
            if action == 'join':
                # 0.30.0 item D: every part checked again now; a part converting makes it wait (None), never refused or aborted.
                import book_join
                import sqlite3
                try:
                    answer = merge.join_books(args['items'], args['title'], args.get('author'))
                except book_join.Busy:
                    return None
                except sqlite3.OperationalError as error:
                    if 'locked' in str(error).casefold() or 'busy' in str(error).casefold():
                        return None  # a busy catalog is a wait, never a refusal
                    raise
                except book_join.Refused as refusal:
                    return {'result': 'refused', 'code': refusal.cause, 'error': str(refusal)[:500], 'part': refusal.title}
                answer['requests'] += self.actions.drop_presses([entry['id'] for entry in args['items']])
                return {'result': 'done', 'answer': answer}
            if action == 'scan_again':
                return {'result': 'done', 'answer': merge.scan_again(book, args['revision'])}
            if action == 'dismiss':
                return {'result': 'done', 'answer': merge.dismiss_attention(book, args['revision'])}
            if action == 'names':
                return {'result': 'done', 'answer': {k: v for k, v in merge.names_save(book, args['revision'], args['names'], **({'fingerprint': args['fingerprint']} if args.get('fingerprint') else {})).items() if k != 'row'}}
            if action == 'names_forget':
                return {'result': 'done', 'answer': {k: v for k, v in merge.names_forget(book, args['revision'], args['entry_id']).items() if k != 'row'}}
            if action == 'copy':
                import book_delete
                try:
                    result = merge.delete_book(book, args['revision'], args['paths'], args.get('folders', []), 'copy')
                except book_delete.DeleteRefused as refusal:
                    if refusal.code == 'busy' and self.actions.blocker('copy', book):
                        return None
                    payload = refusal.payload()
                    return {'result': 'refused', 'code': payload.get('code', 'refused'), 'error': str(refusal)}
                return {'result': 'done', 'answer': {k: result.get(k) for k in ('deleted', 'bytes', 'forgotten', 'folders')}}
            if action == 'destination':
                import destination_overrides, book_move
                try:
                    answer = merge.destination_choose(book, args['revision'], args.get('folder'))
                except (destination_overrides.Refused, book_move.Refused) as refusal:
                    return {'result': 'refused', 'code': refusal.cause, 'cause': refusal.cause, 'error': str(refusal)}
                return {'result': 'done', 'answer': answer}
            if action == 'move':
                import book_move
                try:
                    move = merge.run_move(args['move_id'])
                except book_move.WaitsForWrite:
                    return None  # R33: the app is writing this book; the move waits for it (its blocker says so) and runs after

                if isinstance(move, dict) and move.get('state') == 'unfinished':
                    # Ruling 73k: its retries ran out and it waits for a restart, both files kept. The page words it from the
                    # cause and folder (the queue adds the title); the raw error is on the move line, for Technical details.
                    return {'result': 'refused', 'cause': 'unfinished', 'code': 'unfinished', 'folder': move.get('folder') or '', 'move': move}
                return {'result': 'done', 'answer': {'move': move}}
            if action == 'cleanup' and args.get('identity_retry') is True:
                return {'result':'done','answer':merge.retry_source_cleanup('Audiobooks',book,args['revision'],args['job_id'],args['cleanup_id'])}
            if action == 'cleanup':
                return {'result': 'done', 'answer': merge.start_historical_cleanup(args['job_id'])}
            if action == 'restore':
                return {'result': 'done', 'answer': merge.restore_cleanup(args['job_id'])}
            if action in ('scan_start', 'scan_resume'):
                with self.control_lock:
                    if self.closing:
                        return {'result': 'refused', 'code': 'closing', 'error': 'Books Arranger is closing. The scan was not started.'}
                    # Under the control lock every other request is admitted or not: one admitted beside this worker's own
                    # (a Delete, an Approve, a recovery purge) makes the scan wait, as the direct route refuses (M4).
                    if self.actions.blocker(action, book, held=1):
                        return None
                    library = args['library']
                    self.inventory.launch(library, resume=action == 'scan_resume')
                    self.active_library = library
                return {'result': 'done', 'answer': {'library': library}}
        except MergeService.SeriesAsked as answer:
            return {'result':'saved','code':answer.code,'answer':answer.payload()}
        except ApprovalRefused as error:
            return {'result':'refused','code':error.code,'error':str(error)}
        except ValueError as error:
            text = str(error)
            if self.actions.item_blocker(item, held=1):
                return None  # the thing it waited for came back between the look and the run: it waits again
            code = approve_code(text) if action in ('approve', 'convert') else getattr(error, 'code', None) or ('changed' if 'changed' in text.casefold() else 'refused')
            extra={}
            if getattr(error,'admission_error',None):extra['admission_error']=error.admission_error
            if text.startswith('This book is already converting'):
                code='book_converting';extra['job_origin']=(merge.candidate_status(book) or {}).get('job_origin','unknown')
            return {'result': 'refused', 'code': code, 'error': text[:500],**extra}
        return {'result': 'refused', 'code': 'failed', 'error': 'Unknown queued action'}

    def jobs_active(self):
        # 0.30.0: the live read (a queued scan asks this every 0.5 s; the full status computation took seconds to minutes).
        state = self.merge.jobs_now() if callable(getattr(type(self.merge), 'jobs_now', None)) else self.merge.state()
        return state.get('state') in {'Running','Pausing','running','pausing'}

    def polled_jobs(self):
        """The audiobook jobs status for a poll (0.30.0): the shared status computation's answer (its counts can be seconds
        to minutes old under load) with its running part read now (MergeService.live_state)."""
        merge = self.merge
        jobs = merge.status_snapshot() if hasattr(merge, 'status_snapshot') else merge.state()
        return merge.live_state(jobs) if callable(getattr(type(merge), 'live_state', None)) else jobs

    def server_bind(self):
        import socket
        if hasattr(socket, 'SO_EXCLUSIVEADDRUSE'):
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()

    @property
    def origins(self):
        return {f'http://127.0.0.1:{self.server_port}', f'http://localhost:{self.server_port}'}

    def health(self):
        return {'application': 'Books Arranger', 'version': self.loaded_version, 'instance': self.instance,
                'pid': os.getpid(), 'port': self.server_port, 'closing': self.closing, 'restart_context': self.restart_context, 'recovery_active':bool(self.recovery_operations)}

    def invalidate_status(self):
        """Called before every trusted control reply: polling reads after it never get a pre-control answer."""
        invalidate=getattr(self.merge,'invalidate_status',None)
        if invalidate:invalidate()

    def state(self, library, cached=False):
        """cached=True is for polling reads only; restart/update fences and control replies stay fresh.

        While the app is quiet (merge_service.status_snapshot), a poll also reuses the library and automatic
        status: together they read about 100 MB of the real catalog per poll.
        """
        if self.still_loading():
            return self.loading_state(library)
        active = bool(self.inventory.worker and self.inventory.worker.is_alive())
        quiet=getattr(self.merge,'_quiet_token',None) if cached else None
        token=quiet() if callable(quiet) else None
        jobs=self.polled_jobs() if cached else self.merge.state()
        key=(library,active,self.closing,self.active_library,json.dumps(jobs,sort_keys=True,default=str))
        kept=self.__dict__.get('_quiet_parts')
        bound=self.merge.quiet_max_age() if hasattr(self.merge,'quiet_max_age') else QUIET_MAX_AGE
        if token is not None and kept and kept[0]==(token,key) and 0<=time.monotonic()-kept[1]<bound:
            status,automatic=copy.deepcopy(kept[2])
        else:
            status=self.inventory.status(library)
            automatic=self.merge.automatic.status(jobs=jobs,scanning=active,server_closing=self.closing) if hasattr(self.merge,'automatic') else None
            if token is not None and quiet()==token:self._quiet_parts=((token,key),time.monotonic(),copy.deepcopy((status,automatic)))
        loaded = {'loading': self.loading.view()} if self.loading is not None else {}
        queue = self.actions.view()
        # 0.30.0 (Judy's spec 2.1): each queued action's blocker names what really holds it, from this poll's jobs fields.
        background_work.explain_queue(queue, jobs, self.merge)
        scan = self.inventory.status(self.active_library) if active and self.active_library in self.inventory.roots else None
        sources = self._source_view()
        return self.health() | loaded | {'library': library, 'root': self.inventory.roots[library],
            'libraries': list(self.inventory.roots), 'genres': list(GENRES),'source_roots':list(self.inventory.source_roots(library)) if hasattr(self.inventory,'source_roots') else [self.inventory.roots[library]],'audiobook_output_root':getattr(self.inventory,'output_root',None),
            'active_library': self.active_library if active else None,
            'stopping': active and self.inventory.stop_event.is_set(),
            'status': status, 'audiobook_jobs': jobs,
            'automatic_processing': automatic, **queue,
            'activities': (rows:=activities(jobs, scan, self.active_library if active else None, automatic, self.__dict__.setdefault('_activity_started', {}))),
            'needs_you_only': needs_you_only(jobs, automatic, rows, active, queue),
            # 0.30.0 (Sergei 2026-11-18, Judy's spec): every running job and everything waiting (background_work).
            'work': background_work.view(self, jobs, automatic, queue, active, scan, sources.get('library_roots'), self.__dict__.setdefault('_work_started', {})),
            # 0.31.1 (Judy's stuck-load spec, 8.4): finished books found again after a move by hand, for the status line.
            **({'relinked': self.merge.relinked_view(), 'removed': self.merge.removed_view(), 'removal_refused': self.merge.removal_refused()}
               if callable(getattr(self.merge, 'relinked_view', None)) else {}),
            # 0.31.3 (Judy's late-write clean-up spec, 4 and 7.3): the old files removed or kept by the clean-up, for the
            # status line; read after 'work' above, so the poll that drops its row carries this end.
            **({'late_cleanup': series_backfill.outcome_view(self.merge)} if getattr(self.merge, '__dict__', {}).get('series_backfill') is not None else {}),
            # 0.29.0 item 1 (Judy section 1): each library root's state and the last check pass's report.
            **sources}

    def _source_view(self):
        view = self.merge.source_check_view() if hasattr(self.merge, 'source_check_view') else None
        progress = getattr(self.merge, '__dict__', {}).get('_source_progress')
        value = {'source_check_progress': dict(progress)} if isinstance(progress, dict) else {}
        if not view:
            return value
        return value | {'library_roots': view['roots'], 'source_check': {key: item for key, item in view.items() if key != 'roots'}}

    def loading_state(self, library):
        """/api/state while loading: answered at once, with only the parts that have arrived. A part that has not
        arrived is absent, never 0, [] or '' (Judy 3.5): the page shows its placeholder for it."""
        view = self.loading.view()
        value = self.health() | {'loading': view, 'library': library, 'root': self.inventory.roots[library],
            'libraries': list(self.inventory.roots), 'genres': list(GENRES),
            'source_roots': list(self.inventory.source_roots(library)) if hasattr(self.inventory, 'source_roots') else [self.inventory.roots[library]],
            'audiobook_output_root': getattr(self.inventory, 'output_root', None), 'active_library': None, 'stopping': False}
        if view['parts']['status']:
            value['status'] = self.inventory.status(library)
        loaded = self.__dict__.get('_loaded_jobs')
        if view['parts']['jobs'] and loaded is not None:
            jobs, automatic = copy.deepcopy(loaded)
            queue = self.actions.view()
            value.update(audiobook_jobs=jobs, automatic_processing=automatic,
                         activities=activities(jobs, None, None, automatic, self.__dict__.setdefault('_activity_started', {})),
                         work=background_work.view(self, jobs, automatic, queue, False, None, None, self.__dict__.setdefault('_work_started', {})))
        return value

# The presses that queue (0.22.1, Judy 1.1).
QUEUED_ROUTES = frozenset({'/api/audiobook/cleanup/retry','/api/audiobook/retry', '/api/audiobook/repair', '/api/candidate/delete', '/api/candidate/delete-preview'})
# Ruling 35 (Sergei 2026-10-26): these presses queue too, Approve always (Handler.queue_press, Server.run_queued).
QUEUE_PRESSES = {'/api/candidate/approve': 'approve', '/api/candidate/keep-separate': 'separate', '/api/candidate/scan-again': 'scan_again',
                 '/api/candidate/dismiss': 'dismiss', '/api/candidate/names-save': 'names', '/api/candidate/names-forget': 'names_forget',
                 '/api/candidate/destination': 'destination',
                 '/api/scan/start': 'scan_start', '/api/scan/resume': 'scan_resume',
                 '/api/candidate/join': 'join'}  # 0.30.0 item D: Join into one book, always queued (book_join)


class Handler(BaseHTTPRequestHandler):
    server_version = 'BooksArranger'

    def setup(self):
        super().setup()
        self.connection.settimeout(5)

    def log_message(self, *_args):
        # Avoid logging source filenames or canonical metadata to a console/server log.
        pass

    def response(self, status, body, content_type='application/json; charset=utf-8'):
        # A trusted control drops the shared status answer BEFORE its reply leaves, so the
        # page's follow-up /api/state read cannot receive the pre-control snapshot.
        invalidate=getattr(self.server,'invalidate_status',None) if self.__dict__.pop('status_control',False) else None
        if invalidate:invalidate()
        raw = json.dumps(body, ensure_ascii=False).encode('utf-8') if isinstance(body,(dict,list)) else body
        try:
            self.send_response(status)
            self.send_header('Content-Type', content_type)
            self.send_header('Content-Length', str(len(raw)))
            self.send_header('Cache-Control', 'no-store')
            self.send_header('X-Content-Type-Options', 'nosniff')
            self.send_header('Referrer-Policy', 'no-referrer')
            self.send_header('Cross-Origin-Resource-Policy', 'same-origin')
            self.send_header('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' blob:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'")
            self.end_headers()
            self.wfile.write(raw)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            self.close_connection = True

    def fail(self, status, message):
        self.response(status, {'error':message})

    def trusted(self, token=False):
        if self.headers.get('Host') not in {f'127.0.0.1:{self.server.server_port}',f'localhost:{self.server.server_port}'}:
            self.refuse('Invalid local host')
            return False
        origin = self.headers.get('Origin')
        if origin and origin not in self.server.origins:
            self.refuse('Cross-origin access is blocked')
            return False
        if self.headers.get('Sec-Fetch-Site') not in {None,'none','same-origin'}:
            self.refuse('Cross-site access is blocked')
            return False
        if token and not secrets.compare_digest(self.headers.get('X-Books-Token','').encode('utf-8'),self.server.token.encode('ascii')):
            self.refuse('Missing or invalid local request token')
            return False
        return True

    def refuse(self, message):
        """403 before the request body was read. The declared body (one Content-Length, at most MAX_BODY) is read and
        dropped first, for 2 s in all: a socket closed with unread data is reset, and on Windows the client then sees
        WinError 10053 instead of the 403 (two flaky gate runs, 2026-10-25). Nothing of the body is used.

        The 2 s are a total (Senua's 0.22.0 final review, N17): each read is one socket receive (read1) whose timeout is
        the time left, so a sender that trickles bytes cannot hold this handler longer. A timeout ends the drain and the
        403 is sent anyway."""
        try:
            lengths = (self.headers.get_all('Content-Length',[]) or []) if getattr(self, 'command', None) == 'POST' else []
            if len(lengths) == 1 and lengths[0].isascii() and lengths[0].isdigit() and len(lengths[0]) <= 6 and 0 < int(lengths[0]) <= MAX_BODY \
                    and not self.headers.get('Transfer-Encoding'):
                deadline = time.monotonic() + 2
                read = getattr(self.rfile, 'read1', None) or self.rfile.read
                remaining = int(lengths[0])
                try:
                    while remaining > 0:
                        left = deadline - time.monotonic()
                        if left <= 0:
                            break
                        self.connection.settimeout(left)
                        chunk = read(min(remaining, 65536))
                        if not chunk:
                            break
                        remaining -= len(chunk)
                finally:
                    self.connection.settimeout(2)  # the 403 itself is written with the same 2 s as before
        except (OSError, ValueError, AttributeError, TypeError):
            pass  # a request double, a closed socket or the deadline: answer as before
        self.fail(403, message)

    def query(self):
        parsed = urlsplit(self.path)
        query = parse_qs(parsed.query,keep_blank_values=True)
        if any(len(values) != 1 for values in query.values()):
            raise ValueError('Repeated query parameters are not accepted')
        return parsed.path,{key:values[0] for key,values in query.items()}

    def library(self, value):
        if not isinstance(value,str) or value not in self.server.inventory.roots:
            raise ValueError('Choose one configured library')
        return value

    def loaded(self, part):
        """The part has arrived and the catalog service is open (always, once loading has ended)."""
        loading=getattr(self.server,'loading',None)
        return self.server.merge is not None and (loading is None or loading.finished or loading.view()['parts'][part])

    def do_GET(self):
        if not self.trusted():
            return
        try:
            path,query = self.query()
            if path == '/api/health':
                if query:
                    raise ValueError('Health takes no query parameters')
                self.response(200,self.server.health())
            elif path == '/':
                if query:
                    raise ValueError('The application page takes no query parameters')
                page = (BASE / 'web' / 'index.html').read_text(encoding='utf-8').replace('{{REQUEST_TOKEN}}',self.server.token)
                self.response(200,page.encode('utf-8'),'text/html; charset=utf-8')
            elif path in {'/app.js','/desktop-ui.js','/load-state.js','/style.css'}:
                content_type = 'text/javascript; charset=utf-8' if path.endswith('.js') else 'text/css; charset=utf-8'
                self.response(200,(BASE / 'web' / path[1:]).read_bytes(),content_type)
            elif path == '/api/manual-conversion':
                if not self.trusted(token=True):return
                if query:raise ValueError('Manual conversion takes no query parameters')
                if not self.loaded('books'):
                    self.response(503,{'error':'Your books are still loading','code':'loading'});return
                self.response(200,self.server.merge.manual_conversions.list())
            elif path in {'/api/cover','/api/inventory'} and not self.loaded('books'):
                # Still loading: a "still updating" answer, which the page counts as an answer (Judy 3.4).
                if not self.trusted(token=True): return
                self.response(503,{'error':'Your books are still loading','code':'loading'})
            elif path == '/api/cover':
                if not self.trusted(token=True): return
                if set(query) != {'id'}: raise ValueError('Cover requires only its cached identity')
                id = self.uuid_value(query['id'])
                raw = self.server.merge.reviews.cover_bytes(id)
                if len(raw)>8 * 1024 * 1024: raise ValueError('Cached cover exceeds bound')
                if raw.startswith(b'\x89PNG\r\n\x1a\n'): content_type='image/png'
                elif raw.startswith(b'\xff\xd8\xff'): content_type='image/jpeg'
                else: raise ValueError('Cached cover format is unsupported')
                self.response(200,raw,content_type)
            elif path in {'/api/state','/api/inventory'}:
                if not self.trusted(token=True):
                    return
                allowed = {'library'} if path == '/api/state' else {'library','offset','search','status','view','group'}
                if set(query)-allowed:
                    raise ValueError('Unknown query parameters')
                library = self.library(query.get('library'))
                if path == '/api/state':
                    self.response(200,self.server.state(library,cached=True))
                else:
                    offset = query.get('offset','0')
                    if not offset.isascii() or not offset.isdigit() or len(offset)>9:
                        raise ValueError('Offset must be a non-negative bounded integer')
                    search = query.get('search','')
                    if len(search)>500:
                        raise ValueError('Search is too long')
                    selected_status=query.get('status','all')
                    view=query.get('view','files')
                    if view not in {'files','candidates'}:raise ValueError('Unknown inventory view')
                    if view=='candidates':
                        if library!='Audiobooks': raise ValueError('Book candidates apply only to Audiobooks')
                        group=query.get('group') or None
                        # The one list of chips (review_backend.ATTENTION_GROUPS); its own older set refused every new chip.
                        if group is not None and group not in ATTENTION_GROUPS:raise ValueError('Unknown attention group')
                        pager=getattr(self.server.merge,'cached_page',None)  # a quiet app reuses the identical page
                        if callable(pager):result=pager(100,int(offset),search,selected_status,group)
                        else:result=self.server.merge.reviews.page(100,int(offset),search,selected_status,group) if group else self.server.merge.reviews.page(100,int(offset),search,selected_status)
                        self.response(200,result | {'offset':int(offset),'page_size':100})
                        return
                    result = self.server.inventory.rows(library,100,int(offset),search,selected_status,page=True)
                    rows=result['rows']
                    # Probe internals are catalog evidence, not needed for rendering the browser table.
                    for row in rows:
                        row['record_id']=self.server.merge.file_id(library,row['path'])
                        row['metadata'].pop('probe',None)
                        # Nanosecond timestamps exceed JavaScript's exact integer range.
                        row['modified'] = str(row['modified'])
                    self.response(200,result | {'offset':int(offset),'page_size':100})
            else:
                self.fail(404,'No such Books Arranger route')
        except (ValueError,TypeError) as error:
            self.fail(400,str(error))
        except StatusUnavailable:
            self.fail(503,'Status is still updating; retrying')
        except Exception:
            self.fail(500,'Local catalog request failed; source files remain untouched')

    def body(self):
        if self.headers.get('Content-Type','').split(';')[0].strip().lower() != 'application/json':
            raise ValueError('Request body must be application/json')
        raw_length = self.headers.get('Content-Length','')
        if len(self.headers.get_all('Content-Length',[])) != 1:
            raise ValueError('Exactly one content length is required')
        if not raw_length.isascii() or not raw_length.isdigit() or len(raw_length)>6 or int(raw_length)>MAX_BODY:
            raise ValueError('Request body missing or exceeds 256 KiB')
        if self.headers.get('Transfer-Encoding'):
            raise ValueError('Chunked requests are not accepted')
        raw = self.rfile.read(int(raw_length))
        if len(raw) != int(raw_length): raise ValueError('Request body is truncated')
        def pairs(items):
            result={}
            for key,value in items:
                if key in result: raise ValueError('Repeated JSON fields are not accepted')
                result[key]=value
            return result
        def invalid_constant(_value): raise ValueError('Non-finite JSON values are not accepted')
        data = json.loads(raw.decode('utf-8'),object_pairs_hook=pairs,parse_constant=invalid_constant)
        if not isinstance(data,dict):
            raise ValueError('Request body must be a JSON object')
        return data

    @staticmethod
    def uuid_value(value):
        try:
            if not isinstance(value,str) or str(uuid.UUID(value)) != value: raise ValueError()
        except (ValueError,TypeError,AttributeError): raise ValueError('Identity must be a canonical UUID') from None
        return value

    @staticmethod
    def text_value(value, limit=16000, nullable=False):
        if nullable and value is None: return None
        if not isinstance(value,str) or len(value)>limit: raise ValueError('Text exceeds its allowed bound')
        return value

    @staticmethod
    def names_value(value,partial=False):
        """Edit names values: an object of the seven fields (texts; collection and light novel booleans); partial: any of
        series, number, universe, collection and light novel (Approve and its preview). 0.29.0 (Futaba B-1): the page sends
        light_novel from an open editor, so both lists carry it."""
        allowed=('series','number','universe','collection','light_novel') if partial else NAME_FIELDS
        if not isinstance(value,dict) or not value and not partial or any(key not in allowed for key in value):raise ValueError('Edit names takes '+', '.join(key.replace('_',' ') for key in allowed))
        for key,item in value.items():
            if key in NAME_BOOLS:
                if type(item) is not bool:raise ValueError(('Collection' if key=='collection' else 'Light novel')+' must be an explicit boolean')
            elif not isinstance(item,str) or len(item)>1000:raise ValueError('Text exceeds its allowed bound')
        return dict(value)

    def candidate_identity(self,data):
        library=self.library(data.get('library'))
        if library!='Audiobooks': raise ValueError('Audiobook operations apply only to Audiobooks')
        id=self.uuid_value(data.get('id'))
        revision=data.get('revision')
        if type(revision) is not int or not 1<=revision<=9223372036854775807: raise ValueError('Invalid candidate revision')
        return library,id,revision

    @staticmethod
    def queue_flag(data):
        value=data.get('queue',False)
        if type(value) is not bool:raise ValueError('queue must be an explicit boolean')
        return value

    def join_items(self,data):
        """0.30.0 item D: the books of a join, [{id, revision}] in the dialog's play order: 2 to 200, each once."""
        import book_join
        items=data.get('items')
        if not isinstance(items,list) or not 2<=len(items)<=book_join.LIMIT:raise ValueError('Join takes 2 to %d books'%book_join.LIMIT)
        found=[]
        for item in items:
            if not isinstance(item,dict) or set(item)!={'id','revision'}:raise ValueError('Join takes each book as its id and revision')
            _library,id,revision=self.candidate_identity({'library':data['library'],'id':item['id'],'revision':item['revision']})
            found.append({'id':id,'revision':revision})
        if len({item['id'] for item in found})!=len(found):raise ValueError('Each book can be joined once')
        return found

    @staticmethod
    def queue_title(data):
        """The title the page shows for the book, kept with a queued action for its outcome line (display only)."""
        value=data.get('title','')
        if not isinstance(value,str) or len(value)>500:raise ValueError('Title exceeds its allowed bound')
        return value

    def queue_press(self,path,data,always=False):
        """Ruling 35 (Sergei 2026-10-26): a press with queue: true on one of QUEUE_PRESSES is accepted whatever is happening,
        with Sergei's values kept in the queued action: queued when something is in the way (always, for Approve), else None
        (the caller runs it now). The same validation as the press itself; nothing of the engine is read, so it works while
        loading."""
        if path=='/api/audiobook/cleanup/retry':
            self.shape(data,{'library','id','revision','job_id','cleanup_id','queue'},{'title'})
            library,id,revision=self.candidate_identity({key:data[key] for key in ('library','id','revision')})
            return self.server.actions.enqueue('cleanup',id,self.queue_title(data),{'identity_retry':True,'revision':revision,'job_id':self.uuid_value(data['job_id']),'cleanup_id':self.uuid_value(data['cleanup_id'])},always=always)
        if path in ('/api/audiobook/retry','/api/audiobook/repair'):
            self.shape(data,{'library','id','revision','job_id','queue'},{'title'})
            library,id,revision=self.candidate_identity({key:data[key] for key in ('library','id','revision')})
            return self.server.actions.enqueue('retry' if path.endswith('/retry') else 'repair',id,self.queue_title(data),{'revision':revision,'job_id':self.uuid_value(data['job_id'])},always=always)
        if path=='/api/candidate/delete':
            import book_delete
            self.shape(data,{'library','id','revision','paths','queue'},{'mode','folders','title'})
            library,id,revision=self.candidate_identity({key:data[key] for key in ('library','id','revision')})
            mode=data.get('mode','delete')
            if mode not in book_delete.MODES:raise ValueError('Delete takes a known mode')
            paths,folders=data['paths'],data.get('folders',[])
            for values in (paths,folders):
                if not isinstance(values,list) or len(values)>10000 or any(not isinstance(p,str) or not 1<=len(p)<=1000 for p in values):raise ValueError('Delete takes the listed file and folder paths')
            return self.server.actions.enqueue('delete' if mode=='delete' else 'copy',id,self.queue_title(data),{'revision':revision,'paths':paths,'folders':folders},always=always)
        action=QUEUE_PRESSES[path]
        if path=='/api/candidate/join':
            self.shape(data,{'library','items','title','queue'},{'author'})
            items=self.join_items(data)
            title=self.text_value(data['title'],1000);author=self.text_value(data.get('author'),1000,nullable=True)
            return self.server.actions.enqueue('join',items[0]['id'],' '.join(title.split()),{'items':items,'title':title,'author':author},always=always)
        if path in ('/api/scan/start','/api/scan/resume'):
            self.shape(data,{'library','queue'},{'title'})
            library=self.library(data['library'])
            return self.server.actions.enqueue(action,'library:'+library,library,{'library':library},always=always)
        title=self.queue_title(data)
        if path=='/api/candidate/approve':
            self.shape(data,{'library','id','revision','queue'},{'title','author','names','without_missing','choice','path','label','fingerprint','request_id','request_expires'})
            library,id,revision=self.candidate_identity(data)
            if type(data.get('without_missing',False)) is not bool: raise ValueError('Convert what\'s there must be an explicit boolean')
            if data.get('choice') not in (None,'same','different'): raise ValueError('Same author? takes same or different')
            args={'revision':revision,'title':self.text_value(data.get('title'),1000,nullable=True),'author':self.text_value(data.get('author'),1000,nullable=True),
                  'choice':data.get('choice'),'path':self.text_value(data.get('path'),1000,nullable=True),
                  'names':self.names_value(data['names'],partial=True) if data.get('names') is not None else None}
            seen=self.fingerprint_value(data.get('fingerprint'))  # ruling 76a: the files the row showed, kept only when sent
            if seen is not None:args['fingerprint']=seen
            label=data.get('label','')
            if not isinstance(label,str) or len(label)>500:raise ValueError('Title exceeds its allowed bound')
            receipt=(self.uuid_value(data.get('request_id')),data.get('request_expires')) if 'request_id' in data or 'request_expires' in data else None
            return self.server.actions.enqueue('convert' if data.get('without_missing') else 'approve',id,label or args['title'] or '',args,always=always,**({'receipt':receipt} if receipt else {}))
        if path in ('/api/candidate/keep-separate','/api/candidate/scan-again','/api/candidate/dismiss'):
            self.shape(data,{'library','id','revision','queue'},{'title'})
            library,id,revision=self.candidate_identity(data)
            return self.server.actions.enqueue(action,id,title,{'revision':revision},always=always)
        if path=='/api/candidate/names-save':
            self.shape(data,{'library','id','revision','names','queue'},{'title','fingerprint'})
            library,id,revision=self.candidate_identity(data)
            seen=self.fingerprint_value(data.get('fingerprint'))  # ruling 76a
            return self.server.actions.enqueue(action,id,title,{'revision':revision,'names':self.names_value(data['names']),**({'fingerprint':seen} if seen is not None else {})},always=always)
        if path=='/api/candidate/destination':
            self.shape(data,{'library','id','revision','folder','queue'},{'title'})
            library,id,revision=self.candidate_identity(data)
            return self.server.actions.enqueue(action,id,title,{'revision':revision,'folder':self.folder_value(data['folder'])},always=always)
        if path=='/api/candidate/names-forget':
            self.shape(data,{'library','id','revision','entry_id','queue'},{'title'})
            library,id,revision=self.candidate_identity(data)
            return self.server.actions.enqueue(action,id,title,{'revision':revision,'entry_id':self.text_value(data['entry_id'],64)},always=always)
        raise ValueError('This press does not queue')

    @staticmethod
    def fingerprint_value(value):
        """Ruling 76a: the files' fingerprint the row showed (a SHA-256 in hex), or None."""
        if value is None:return None
        if not isinstance(value,str) or len(value)!=64 or any(c not in '0123456789abcdef' for c in value):raise ValueError('Invalid source fingerprint')
        return value

    @staticmethod
    def folder_value(value):
        """Ruling 69: the folder the picker returned, or None for Use computed folder. The engine validates it."""
        if value is None:return None
        if not isinstance(value,str) or not 1<=len(value)<=1000 or '\x00' in value:raise ValueError('A folder is one absolute path')
        return value

    @staticmethod
    def shape(data,required,optional=()):
        if not set(required)<=set(data) or set(data)-set(required)-set(optional): raise ValueError('Request fields are incomplete or unknown')

    def automatic_status(self):
        """A fresh automatic-processing status for a control's answer (the page takes it at once, as after Start)."""
        merge=self.server.merge
        polled=getattr(self.server,'polled_jobs',None)
        jobs=polled() if callable(polled) else merge.status_snapshot() if hasattr(merge,'status_snapshot') else merge.state()
        return merge.automatic.status(jobs=jobs,scanning=self.server.scan_active(),server_closing=self.server.closing)

    def refused(self,error,identity=None):
        """409 for a Start over, release or Clear working files press that changed nothing: the message, its typed
        cause (the page picks its words from it) and the book's refreshed row."""
        body={'error':str(error)}
        if getattr(error,'cause',None):body['cause']=error.cause
        from merge_service import StartOverRefused
        if identity and not isinstance(error,StartOverRefused):
            row=self.server.merge.restart_row(identity) if hasattr(self.server.merge,'restart_row') else None
            if row is not None:body['row']=row
        self.response(409,body)

    def sources_check(self,data):
        """0.29.0 (Judy section 1): Check again, and the page's 30 s re-check while a root does not answer. The roots are
        probed now; a pass runs (in the background) only for a root that did not answer at the last check and answers with
        content now (Senua S-M3: the pass ran, folder deletion included, on every healthy root every 30 s). 0.30.0 (Senua
        S-m3): no merge admission is held (do_POST): the probe takes up to 11 s on a hung root, and Start scan, Restart Books
        Arranger and recovery deletion were refused meanwhile. It reads the drives and replaces only the pass report."""
        if data:raise ValueError('Check again requires an empty object')
        import source_presence
        merge=self.server.merge
        roots=list(self.server.inventory.source_roots('Audiobooks')) if hasattr(self.server.inventory,'source_roots') else [self.server.inventory.roots['Audiobooks']]
        states=source_presence.probe_roots(roots)
        report=merge.__dict__.get('_source_report')
        known={source_presence._key(r['path']):r for r in report['roots']} if report is not None else None
        if report is not None:
            merge._source_report=dict(report,roots=[dict(known.get(source_presence._key(s['path']),{}),**s) for s in states])
        # No report yet (the start pass did not run): every root that answers is the one that came back.
        back=[s['path'] for s in states if source_presence.answers(s) and (known is None or not source_presence.answers(known.get(source_presence._key(s['path']))))]
        if back and not self.server.closing:self.server._check_sources_returned(back)  # retried if skipped or failed (Senua D-m3)
        self.response(200,{'source_check':merge.source_check_view() if hasattr(merge,'source_check_view') else None,'checking':bool(back)})

    def merge_request(self,path,data):
        if path.startswith('/api/manual-conversion/'):
            action=path.rsplit('/',1)[1]
            try:
                self.response(200,getattr(self.server.merge.manual_conversions,action)(data))
            except OSError as error:
                self.fail(400,str(error))
            return
        if path=='/api/sources/rows':
            # Window focus (Judy section 0): stale rows only, at most once per 30 s; never books, never folders (Futaba m-1).
            if data:raise ValueError('The row check requires an empty object')
            merge=self.server.merge;now=time.monotonic()
            if now-merge.__dict__.get('_rows_checked_at',-1e9)>=30:
                merge._rows_checked_at=now;self.server._check_sources_later(books=False,folders=False)
            self.response(202,{'accepted':True});return
        if path=='/api/sources/dismiss':
            if data:raise ValueError('Dismiss requires an empty object')
            self.response(200,{'source_check':self.server.merge.dismiss_source_report()});return
        if path=='/api/automatic/cancel-start':
            # Cancel automatic start (O12): the pending start ends; books keep waiting for a press.
            if data:raise ValueError('Automatic controls require an empty object; scope is Audiobooks')
            self.server.merge.automatic.cancel_start()
            self.response(202,{'automatic_processing':self.automatic_status()});return
        if path=='/api/audiobook/startover':
            # Start over: set the stuck job aside (kept) and send the book back to automatic processing, which starts if
            # it is not running. discard_review: "Start over and let the app handle it", one transaction.
            self.shape(data,{'library','id','revision','job_id'},{'discard_review'})
            library,id,revision=self.candidate_identity({key:data[key] for key in ('library','id','revision')})
            job_id=self.uuid_value(data['job_id']);discard=data.get('discard_review',False)
            if type(discard) is not bool:raise ValueError('discard_review must be an explicit boolean')
            from audio_jobs import RetryRefused
            try:result=self.server.merge.start_over(library,id,revision,job_id,discard,server_closing=self.server.closing)
            except RetryRefused as error:
                self.refused(error,id);return
            self.response(202,result|{'automatic_processing':self.automatic_status()});return
        if path=='/api/audiobook/start-new-conversion':
            self.shape(data,{'library','id','revision','job_id'})
            library,id,revision=self.candidate_identity({key:data[key] for key in ('library','id','revision')})
            from audio_jobs import RetryRefused
            try:
                result=self.server.merge.start_new_conversion(library,id,revision,self.uuid_value(data['job_id']),server_closing=self.server.closing)
            except RetryRefused as error:
                self.refused(error);return
            self.response(202,result);return
        if path=='/api/audiobook/prepare-recovery':
            self.shape(data,{'job_id'})
            job_id=self.uuid_value(data['job_id'])
            self.response(200,self.server.merge.prepare_producer_recovery(job_id));return
        if path=='/api/audiobook/clear-working':
            # Clear working files: verified disposal of an earlier attempt's leftovers; originals are never touched.
            self.shape(data,{'library','id','revision','job_id'})
            library,id,revision=self.candidate_identity({key:data[key] for key in ('library','id','revision')})
            job_id=self.uuid_value(data['job_id'])
            from audio_jobs import RetryRefused
            try:result=self.server.merge.clear_working_files(library,id,revision,job_id)
            except RetryRefused as error:
                self.refused(error,id);return
            self.response(202,result);return
        if path=='/api/audiobook/release':
            # "Let the app handle it": discard the held book's saved review and let automatic processing take it.
            self.shape(data,{'library','id','revision'})
            library,id,revision=self.candidate_identity(data)
            from audio_jobs import RetryRefused
            try:result=self.server.merge.release(library,id,revision,server_closing=self.server.closing)
            except RetryRefused as error:
                self.refused(error,id);return
            self.response(202,result|{'automatic_processing':self.automatic_status()});return
        if path=='/api/audiobook/release-selected':
            # "Let the app handle selected": one call, each book through its own compare-and-set, one start after the last.
            self.shape(data,{'library','items'})
            if data['library']!='Audiobooks':raise ValueError('Audiobook operations apply only to Audiobooks')
            items=data['items']
            if not isinstance(items,list) or not 1<=len(items)<=1000:raise ValueError('Select between 1 and 1000 books')
            checked=[]
            for item in items:
                if not isinstance(item,dict):raise ValueError('Each selected book needs its identity and revision')
                self.shape(item,{'id','revision'})
                checked.append(self.candidate_identity({'library':'Audiobooks',**item})[1:])
            if len({identity for identity,_ in checked})!=len(checked):raise ValueError('Each book may be selected once')
            result=self.server.merge.release_selected('Audiobooks',checked,server_closing=self.server.closing)
            self.response(202,result|{'automatic_processing':self.automatic_status()});return
        if path in {'/api/automatic/start','/api/automatic/draft'}:
            automatic=self.server.merge.automatic
            if path.endswith('/draft'):
                self.shape(data,{'id','revision','active'})
                identity=self.uuid_value(data['id']);revision=data['revision']
                if type(revision) is not int or revision<1:raise ValueError('Invalid candidate revision')
                self.response(200,automatic.draft(identity,revision,data['active']));return
            if data:raise ValueError('Automatic controls require an empty object; scope is Audiobooks')
            if path.endswith('/start'):
                try:value=automatic.start(server_closing=self.server.closing)
                except ValueError as error:
                    current=automatic.status(jobs=self.server.merge.state(),scanning=self.server.scan_active(),server_closing=self.server.closing)
                    self.response(409,{'error':current.get('start_block_reason') or str(error),'automatic_processing':current});return
                self.server.active_library='Audiobooks'
                # 0.31.1 (Futaba's QA, Major 2): a Start checks every finished book again, in the background.
                recheck=getattr(self.server.merge,'recheck_finished_books',None)
                if callable(recheck):recheck()
            self.response(202,{'automatic_processing':value});return
        if path=='/api/queue/cancel':
            # Cancel a queued action (Judy 1.7): out of the queue, nothing started; 409 'started' when it is too late.
            self.shape(data,{'id'})
            answer=self.server.actions.cancel(self.uuid_value(data['id']))
            if answer is None:self.response(409,{'error':'It has already started.','code':'started'});return
            self.response(200,answer);return
        if path=='/api/queue/ack':
            # The page has shown these outcomes (Judy 1.6): they leave /api/state.
            self.shape(data,{'ids'})
            ids=data['ids']
            if not isinstance(ids,list) or len(ids)>1000:raise ValueError('Acknowledge takes a list of outcome ids')
            self.response(200,self.server.actions.acknowledge([self.uuid_value(value) for value in ids]));return
        reviews=self.server.merge.reviews
        if path=='/api/audiobook/cleanup/retry':
            self.shape(data,{'library','id','revision','job_id','cleanup_id'},{'queue','title'})
            library,id,revision=self.candidate_identity({key:data[key] for key in ('library','id','revision')})
            job_id=self.uuid_value(data['job_id']);cleanup_id=self.uuid_value(data['cleanup_id'])
            if self.queue_flag(data):
                answer=self.server.actions.enqueue('cleanup',id,self.queue_title(data),{'identity_retry':True,'revision':revision,'job_id':job_id,'cleanup_id':cleanup_id})
                if answer is not None:self.response(202,answer);return
            self.response(202,self.server.merge.retry_source_cleanup(library,id,revision,job_id,cleanup_id));return
        if path=='/api/audiobook/retry':
            self.shape(data,{'library','id','revision','job_id'},{'queue','title'})
            library,id,revision=self.candidate_identity({key:data[key] for key in ('library','id','revision')})
            job_id=self.uuid_value(data['job_id'])
            if self.queue_flag(data):
                answer=self.server.actions.enqueue('retry',id,self.queue_title(data),{'revision':revision,'job_id':job_id})
                if answer is not None:self.response(202,answer);return  # queued; None: nothing waits, it runs now
            from audio_jobs import RetryRefused
            try:result=self.server.merge.retry_blocked_job(library,id,revision,job_id)
            except RetryRefused as error:
                # Retry's clear-first did not finish: typed, with the book's refreshed row (the panel must not keep
                # offering Retry and Clear from the state before the press).
                if getattr(error,'cause',None):self.refused(error,id);return
                self.fail(409,str(error));return  # Nothing changed; the message is shown as written.
            self.response(202,result);return
        if path=='/api/audiobook/confirm-convert':
            # Confirm and convert (0.21.1, Сказка): Sergei's own ticked statements, verbatim; the same answers as Retry.
            self.shape(data,{'library','id','revision','job_id','statements'})
            library,id,revision=self.candidate_identity({key:data[key] for key in ('library','id','revision')})
            job_id=self.uuid_value(data['job_id']);statements=data['statements']
            if not isinstance(statements,list) or len(statements)!=2 or not all(isinstance(item,str) for item in statements):raise ValueError('Both statements must be confirmed')
            from audio_jobs import RetryRefused
            try:result=self.server.merge.confirm_origin_and_convert(library,id,revision,job_id,statements)
            except RetryRefused as error:
                if getattr(error,'cause',None):self.refused(error,id);return
                self.fail(409,str(error));return
            self.response(202,result);return
        if path=='/api/audiobook/repair':
            # Repair button: the same request shape and answers as Retry.
            self.shape(data,{'library','id','revision','job_id'},{'queue','title'})
            library,id,revision=self.candidate_identity({key:data[key] for key in ('library','id','revision')})
            job_id=self.uuid_value(data['job_id'])
            if self.queue_flag(data):
                answer=self.server.actions.enqueue('repair',id,self.queue_title(data),{'revision':revision,'job_id':job_id})
                if answer is not None:self.response(202,answer);return
            from audio_jobs import RetryRefused
            try:result=self.server.merge.repair_blocked_job(library,id,revision,job_id)
            except RetryRefused as error:
                if getattr(error,'cause',None):self.refused(error,id);return
                self.fail(409,str(error));return
            self.response(202,result);return
        if path=='/api/audiobook/keep':
            # Keep files: the kept files stop being flagged; nothing is deleted.
            self.shape(data,{'library','id','revision','job_id'})
            library,id,revision=self.candidate_identity({key:data[key] for key in ('library','id','revision')})
            job_id=self.uuid_value(data['job_id'])
            from audio_jobs import RetryRefused
            try:result=self.server.merge.keep_files(library,id,revision,job_id)
            except RetryRefused as error:
                self.fail(409,str(error));return
            self.response(202,result);return
        if path=='/api/audiobook/retry-all':
            # Retry all: the whole Can retry group, server side; progress arrives in the status payload.
            self.shape(data,{'library','items'} if 'items' in data else {'library'})
            if data['library']!='Audiobooks':raise ValueError('Audiobook operations apply only to Audiobooks')
            items=data.get('items')
            if items is not None:
                if not isinstance(items,list) or not 1<=len(items)<=10000:raise ValueError('Invalid retry selection')
                for item in items:
                    self.shape(item,{'id','revision','job_id','kind'})
                    self.candidate_identity({'library':'Audiobooks','id':item['id'],'revision':item['revision']})
                    self.uuid_value(item['job_id'])
                    if item['kind'] not in ('retry','repair'):raise ValueError('Invalid retry action')
                if len({item['job_id'] for item in items})!=len(items):raise ValueError('Duplicate retry target')
            from audio_jobs import RetryRefused
            skip=self.server.actions.queued_jobs() if items is None else set()  # queued presses are left out (Judy 1.3)
            try:run=self.server.merge.retry_all(items) if items is not None else self.server.merge.retry_all(skip=skip) if skip else self.server.merge.retry_all()
            except RetryRefused as error:
                from audio_jobs import RETRY_SCANNING
                if str(error)==RETRY_SCANNING:self.response(409,{'error':str(error),'code':'scanning'});return  # the page waits for the scan
                self.fail(409,str(error));return
            self.response(202,{'retry_all':run});return
        if path=='/api/audiobook/replace':
            self.shape(data,{'library','id','revision','parent_job_id'})
            library,id,revision=self.candidate_identity({key:data[key] for key in ('library','id','revision')})
            parent=self.uuid_value(data['parent_job_id'])
            self.response(202,self.server.merge.replace_audiobook(library,id,revision,parent));return
        if path in {'/api/inspect','/api/open-folder'}:
            self.shape(data,{'library','view','id'}, {'folder_kind','directory_id'} if path=='/api/open-folder' else ())
            library=self.library(data['library'])
            view=data['view']
            if view not in {'files','candidates'}: raise ValueError('Invalid record view')
            if view=='candidates':
                if library!='Audiobooks': raise ValueError('Book candidates apply only to Audiobooks')
                identity=self.uuid_value(data['id'])
            else:
                identity=data['id']
                if not isinstance(identity,str) or len(identity)!=64 or any(c not in '0123456789abcdef' for c in identity): raise ValueError('Invalid catalog record identity')
            if path=='/api/inspect':
                self.response(200,self.server.merge.inspect(library,view,identity));return
            kind=data.get('folder_kind','source')
            if kind not in {'source','output'}: raise ValueError('Invalid folder kind')
            directory_id=None if data.get('directory_id') is None else self.uuid_value(data['directory_id'])
            from merge_service import FolderOpenRefused
            try:answer=self.server.merge.open_folder(library,view,identity,folder_kind=kind,directory_id=directory_id)
            except FolderOpenRefused as error:self.response(400,error.payload());return
            self.response(200,answer);return
        if path in {'/api/audiobook/pause','/api/audiobook/resume'}:
            if data: raise ValueError('Audiobook job controls require an empty object')
            # Ruling 35: Resume while a Pause or an earlier start is still settling is kept and made when it settles.
            merge=self.server.merge
            if path.endswith('/pause'):
                # Restart intent: a running pass stops as the user's; otherwise the queue pauses (read only for Pause).
                automatic=getattr(merge,'automatic',None)
                self.response(200,automatic.pause_jobs() if hasattr(automatic,'pause_jobs') else merge.pause())
            else:self.response(200,merge.resume_press() if hasattr(merge,'resume_press') else merge.resume())
            return
        if path=='/api/audiobook/resume-cancel':
            # Resume audiobook jobs pressed again while it waits for the queue to settle: it is taken back.
            if data: raise ValueError('Audiobook job controls require an empty object')
            answer=self.server.merge.cancel_waiting_start()
            if answer is None:self.response(409,{'error':'It has already started.','code':'started'});return
            self.response(200,answer);return
        if path=='/api/audiobook/recovery/delete':
            if set(data)!={'job_id','token','count','bytes'}:raise ValueError('Recovery deletion requires the displayed book and recovery scope')
            job_id=data['job_id']
            if not isinstance(job_id,str) or str(uuid.UUID(job_id))!=job_id:raise ValueError('Invalid audiobook identity')
            if not isinstance(data['token'],str) or len(data['token'])!=64 or any(c not in '0123456789abcdef' for c in data['token']):raise ValueError('Invalid recovery scope token')
            if type(data['count']) is not int or not 0<data['count']<=10000 or type(data['bytes']) is not int or not 0<=data['bytes']<=9223372036854775807:raise ValueError('Invalid recovery scope count or bytes')
            # Ruling 35: during a scan, a source cleanup or another deletion it is queued and made when they end.
            self.response(202,self.server.merge.delete_recovery(job_id,data['token'],data['count'],data['bytes']));return
        if path=='/api/audiobook/recovery/cancel':
            self.shape(data,{'job_id'})
            answer=self.server.merge.cancel_recovery(self.uuid_value(data['job_id']))
            if answer is None:self.response(409,{'error':'It has already started.','code':'started'});return
            self.response(200,answer);return
        if path in {'/api/audiobook/cleanup','/api/audiobook/restore'}:
            self.shape(data,{'job_id'})
            job_id=self.uuid_value(data['job_id'])
            # Ruling 35: while a scan or audiobook work runs, queued and run when they end (no page sends these two).
            answer=self.server.actions.enqueue('cleanup' if path.endswith('/cleanup') else 'restore',job_id,'',{'job_id':job_id})
            if answer is not None:self.response(202,answer);return
            if path.endswith('/cleanup'):
                result=self.server.merge.start_historical_cleanup(job_id)
                self.response(202,result)
            else:
                self.response(200,self.server.merge.restore_cleanup(job_id))
            return
        if path=='/api/audiobook/queue':
            self.shape(data,{'library','candidates'})
            library=self.library(data['library'])
            if library!='Audiobooks': raise ValueError('Queue applies only to Audiobooks')
            candidates=data['candidates']
            if not isinstance(candidates,list) or not 1<=len(candidates)<=100: raise ValueError('Select at most one visible page of candidates')
            ids=set()
            for item in candidates:
                if not isinstance(item,dict): raise ValueError('Invalid candidate selection')
                self.shape(item,{'id','revision'})
                self.candidate_identity({'library':library,**item})
                if item['id'] in ids: raise ValueError('Repeated candidate selection')
                ids.add(item['id'])
            self.response(200,self.server.merge.queue(library,candidates));return
        if path=='/api/candidate/metadata-choice':
            import metadata_choices
            self.shape(data,{'library','id','revision','signature','choices'},{'manual_note'})
            library,id,revision=self.candidate_identity(data)
            try:
                result=reviews.choose_metadata(library,id,revision,self.text_value(data['signature']),data['choices'],self.text_value(data.get('manual_note','')))
            except metadata_choices.ChoiceChanged as error:
                try:row=reviews.enrich(reviews._row(library,id))
                except ValueError:row=None
                self.response(409,{'error':str(error),'code':error.code,'row':row});return
            self.response(200,result);return
        if path in ('/api/candidate/delete-preview','/api/candidate/delete'):
            # Delete book (ruling 23; Judy's spec section 9). A typed refusal (409, code) is sent only when no file was
            # touched; the confirm sends exactly the paths the dialog showed.
            # mode 'copy' is Remove this copy (ruling 25; Judy's update spec, section 4), on the same two routes.
            import book_delete
            # queue: true (0.22.1, Judy 1.5): Delete book only. The preview names what the delete would wait for ('blocked')
            # instead of refusing it as busy; the confirm queues when anything blocks it, and runs at once otherwise.
            self.shape(data,{'library','id','revision'}|({'paths'} if path.endswith('/delete') else set()),{'mode','queue'}|({'folders','title'} if path.endswith('/delete') else set()))
            library,id,revision=self.candidate_identity({key:data[key] for key in ('library','id','revision')})
            mode=data.get('mode','delete')
            if mode not in book_delete.MODES:raise ValueError('Delete takes a known mode')
            queued=self.queue_flag(data)  # ruling 35: Remove this copy queues too (action 'copy')
            if path.endswith('/delete-preview'):
                if not queued:
                    self.response(200,self.server.merge.delete_preview(id,revision,mode));return
                result=self.server.merge.delete_preview(id,revision,mode,wait=True)
                if result.get('refusal') is None and not result.get('blocked'):
                    kind=self.server.actions.waiting('delete' if mode=='delete' else 'copy',id)
                    if kind:result['blocked']=self.server.explain_blocker(kind,{'book_id':id})  # 0.30.0: with its cause
                self.response(200,result);return
            paths,folders=data['paths'],data.get('folders',[])
            for values in (paths,folders):
                if not isinstance(values,list) or len(values)>10000 or any(not isinstance(p,str) or not 1<=len(p)<=1000 for p in values):raise ValueError('Delete takes the listed file and folder paths')
            if queued:
                answer=self.server.actions.enqueue('delete' if mode=='delete' else 'copy',id,self.queue_title(data),{'revision':revision,'paths':paths,'folders':folders})
                if answer is not None:self.response(202,answer);return
            try:result=self.server.merge.delete_book(id,revision,paths,folders,mode)
            except book_delete.DeleteRefused as refusal:
                self.response(409,{'error':str(refusal),**refusal.payload()});return
            self.response(200,result);return
        if path=='/api/candidate/destination':
            # Rulings 69, 71h-k: Choose folder (folder from the picker) or Use computed folder (folder null). A book not
            # finished saves the folder and nothing else (71j); a finished book's move is queued, never a conversion.
            import destination_overrides,book_move
            self.shape(data,{'library','id','revision','folder'},{'title'})
            library,id,revision=self.candidate_identity({key:data[key] for key in ('library','id','revision')})
            folder=self.folder_value(data['folder'])
            try:result=self.server.merge.destination_choose(id,revision,folder,relink=False)
            except (destination_overrides.Refused,book_move.Refused) as refusal:
                if refusal.cause=='relink_required':
                    answer=self.server.actions.enqueue('destination',id,self.queue_title(data),{'revision':revision,'folder':folder},always=True)
                    self.response(202,answer);return
                self.response(409,{'error':str(refusal),'cause':refusal.cause,'code':refusal.cause});return
            self.response(200,result);return
        if path=='/api/candidate/join-preview':
            # Join into one book (0.30.0 item D; Judy's spec 8.2-8.5): the dialog's facts. Read-only. With title (and author)
            # only the Goes to line. 'blocked': what the queued join would wait for, with its cause (a part converting).
            self.shape(data,{'library','items'},{'title','author'})
            items=self.join_items(data)
            title=self.text_value(data.get('title'),1000,nullable=True);author=self.text_value(data.get('author'),1000,nullable=True)
            actions=self.server.actions
            result=self.server.merge.join_preview(items,title,author,actions.book_actions() if hasattr(actions,'book_actions') else None)
            if title is None:
                ids=[item['id'] for item in items]
                kind=actions.waiting('join',ids[0],parts=ids)
                result['blocked']=self.server.explain_blocker(kind,{'action':'join','book_id':ids[0],'parts':ids}) if kind else None
            self.response(200,result);return
        if path=='/api/candidate/join':
            # Without queue: true (the page always queues it): run now, in this request. Refusals are typed (409, code).
            import book_join
            self.shape(data,{'library','items','title'},{'author'})
            items=self.join_items(data)
            try:result=self.server.merge.join_books(items,self.text_value(data['title'],1000),self.text_value(data.get('author'),1000,nullable=True))
            except book_join.Busy as error:
                self.response(409,{'error':str(error),'code':'busy'});return
            except book_join.Refused as refusal:
                self.response(409,{'error':str(refusal),'code':refusal.cause,'part':refusal.title});return
            result['requests']+=self.server.actions.drop_presses([item['id'] for item in items])
            self.response(200,result);return
        if path=='/api/audiobook/retry-cancel':
            # Sergei's answer 9 (0.30.0): Cancel an accepted Retry or Repair that has not started (m4b_readmission.withdraw).
            from audio_jobs import RetryRefused
            self.shape(data,{'library','id','revision','job_id'})
            library,id,revision=self.candidate_identity({key:data[key] for key in ('library','id','revision')})
            job_id=self.uuid_value(data['job_id'])  # QA D3: a malformed id is a bad request (400), never a refusal (409)
            try:result=self.server.merge.withdraw_readmission(library,id,revision,job_id)
            except RetryRefused as error:
                self.response(409,{'error':str(error),'code':error.cause or 'changed'});return
            except ValueError as error:
                self.response(409,{'error':str(error),'code':'changed' if 'changed' in str(error) else 'refused'});return
            self.response(200,result);return
        if path=='/api/candidate/keep-separate':
            # "Keep as separate books" (Judy 2026-10-25): records the set's files as separate books; touches no file.
            self.shape(data,{'library','id','revision'})
            library,id,revision=self.candidate_identity(data)
            try:result=self.server.merge.keep_separate(id,revision)
            except ValueError as error:
                text=str(error)
                self.response(409,{'error':text,'code':'changed' if 'Candidate changed' in text or 'Source files changed' in text else 'refused'});return
            self.response(200,result);return
        if path=='/api/sorting-moves':
            # 0.30.0: the books in Sorted the app now files elsewhere (items 2, 5, 6) and those left as they are. Reads only.
            self.shape(data,set())
            self.response(200,self.server.merge.sorting_moves());return
        if path in ('/api/audiobook/finished-metadata/preview','/api/audiobook/finished-metadata/apply'):
            preview=path.endswith('/preview')
            self.shape(data,{'library','id','revision','title','series','number'} | (set() if preview else {'job_id','digest'}))
            _library,id,revision=self.candidate_identity(data)
            values=[self.text_value(data[key],1000) for key in ('title','series','number')]
            worker=self.server.merge.series_backfill
            try:
                result=worker.operator_preview(id,revision,*values) if preview else worker.approve_operator(
                    id,revision,*values,self.uuid_value(data['job_id']),self.fingerprint_value(data['digest']))
            except ValueError as error:
                self.response(409,{'error':str(error),'code':'refused'});return
            self.response(200,result);return
        if path=='/api/filing/record':
            # 0.31.0 (Judy 3.4): newest first, at most 200 entries; 'search' looks in every entry (title, author, both paths).
            self.shape(data,set(),{'search','limit'})
            search,limit=data.get('search',''),data.get('limit')
            if not isinstance(search,str) or len(search)>200 or limit is not None and (type(limit) is not int or not 1<=limit<=200):
                raise ValueError('search is a text of up to 200 characters; limit is 1 to 200')
            self.response(200,self.server.merge.filing_record(search,limit));return
        if path=='/api/filing/could-not':
            # 0.31.0 (Judy 3.4a, R24): the books the rules could not rename or move, each with its reason key. Reads only.
            self.shape(data,set())
            self.response(200,self.server.merge.filing_could_not());return
        if path=='/api/sorting-moves/apply':
            # 0.30.0: Sergei's explicit approval of the list he saw (its digest); job_ids narrows it to some of its books.
            self.shape(data,{'digest'},{'job_ids'})
            ids=data.get('job_ids')
            if ids is not None and (not isinstance(ids,list) or not 1<=len(ids)<=2000 or any(not isinstance(i,str) or not 1<=len(i)<=100 for i in ids)):
                raise ValueError('job_ids lists the books to move')
            try:result=self.server.merge.sorting_moves_apply(data['digest'],ids)
            except ValueError as error:
                self.response(409,{'error':str(error),'code':'changed' if 'changed' in str(error) else 'refused'});return
            self.response(200,result);return
        if path=='/api/author-rules':
            # 0.22.3 (Judy 4.1, Senua M5): the author rules research learned online that are in force, newest first. Reads only.
            self.shape(data,set())
            found=self.server.merge.learned_author_rules()
            self.response(200,{'rules':found,'total':len(found)});return
        if path=='/api/author-rule/retract':
            # Senua's 0.22.0 review, m6: take back one author rule, a seed included; touches no file.
            self.shape(data,{'rule_id'})
            if not isinstance(data['rule_id'],str) or not 1<=len(data['rule_id'])<=100:raise ValueError('Retract takes one rule id')
            try:result=self.server.merge.retract_author_rule(data['rule_id'])
            except ValueError as error:
                self.response(409,{'error':str(error),'code':'refused'});return
            self.response(200,result);return
        if path in ('/api/candidate/scan-again','/api/candidate/dismiss'):
            # Missing files (ruling 10): look for them now, or stop listing a book with nothing left. Neither touches a file.
            self.shape(data,{'library','id','revision'})
            library,id,revision=self.candidate_identity(data)
            try:result=self.server.merge.scan_again(id,revision) if path.endswith('/scan-again') else self.server.merge.dismiss_attention(id,revision)
            except ValueError as error:
                self.response(409,{'error':str(error),'code':'changed' if 'changed' in str(error) else 'refused'});return
            self.response(200,result);return
        if path in NAMES_ROUTES:
            # Edit names (Sergei 2026-10-26; Judy 0.22.2 section 1): open (read), Save, Forget. Nothing touches a file.
            self.shape(data,{'library','id','revision'}|({'names'} if path.endswith('/names-save') else {'entry_id'} if path.endswith('/names-forget') else set()),{'fingerprint'} if path.endswith('/names-save') else ())
            library,id,revision=self.candidate_identity(data)
            if path=='/api/candidate/names':
                try:self.response(200,{'editor':self.server.merge.names_editor(id,revision)})
                except ValueError as error:self.response(409,{'error':str(error),'code':'changed' if 'changed' in str(error) else 'refused'})
                return
            queued=self.server.actions.book_action(id) if getattr(self.server,'actions',None) is not None and hasattr(self.server.actions,'book_action') else None
            if queued in NAMES_QUEUED:
                self.response(409,{'error':NAMES_QUEUED[queued],'code':'queued','action':queued});return  # one queued action per row (Judy 1.4)
            seen=self.fingerprint_value(data.get('fingerprint'))  # ruling 76a: the files the row showed
            try:
                if path.endswith('/names-save'):result=self.server.merge.names_save(id,revision,self.names_value(data['names']),**({'fingerprint':seen} if seen is not None else {}))
                else:result=self.server.merge.names_forget(id,revision,self.text_value(data['entry_id'],64))
            except ValueError as error:
                code=getattr(error,'code',None) or ('changed' if 'Candidate changed' in str(error) else 'refused')
                if code=='busy':self.response(409,{'error':str(error),'code':code,'row':None});return
                try:row=reviews.enrich(reviews._row(library,id))
                except ValueError:row=None
                self.response(409,{'error':str(error),'code':code,'row':row});return
            try:result['row']=reviews.enrich(reviews._row(library,id))
            except ValueError:result['row']=None
            self.response(200,result);return
        if path in ('/api/candidate/approve','/api/candidate/approve-preview'):
            # Sergei's Approve and its "Goes to" line (rulings 6a, 6b, 10, 11a; Judy's attention to-do spec, section 5).
            # names (0.22.2, Judy 1.3): the open Edit names editor's series, number, universe and collection.
            self.shape(data,{'library','id','revision'},{'title','author','names'}|({'without_missing','choice','path','fingerprint'} if path.endswith('/approve') else set()))
            library,id,revision=self.candidate_identity(data)
            title=self.text_value(data.get('title'),1000,nullable=True);author=self.text_value(data.get('author'),1000,nullable=True)
            names=self.names_value(data['names'],partial=True) if data.get('names') is not None else None
            if path.endswith('/approve-preview'):
                self.response(200,{'preview':self.server.merge.approval_preview(id,revision,title,author,**({'names':names} if names is not None else {}))});return
            without=data.get('without_missing',False);choice=data.get('choice')
            shown=self.text_value(data.get('path'),1000,nullable=True)  # the "Goes to" line the row showed (Senua's 0.22.0 review, m1)
            if type(without) is not bool: raise ValueError('Convert what\'s there must be an explicit boolean')
            if choice not in (None,'same','different'): raise ValueError('Same author? takes same or different')
            seen=self.fingerprint_value(data.get('fingerprint'))  # ruling 76a: the files the row showed
            try:approved=self.server.merge.approve_book(id,revision,title,author,without_missing=without,choice=choice,path=shown,**({'fingerprint':seen} if seen is not None else {}),**({'names':names} if names is not None else {}))
            except MergeService.SeriesAsked as answer:
                self.response(200,answer.payload());return
            except ApprovalRefused as error:
                self.response(409,{'error':str(error),'code':error.code,'row':None});return
            except ValueError as error:
                text=str(error)
                # Judy 2026-10-24 (0.22.0 review B5.4): a safety gate is named in the row's refusal line.
                code=approve_code(text)
                try:row=reviews.enrich(reviews._row(library,id))
                except ValueError:row=None
                extra={}
                if getattr(error,'admission_error',None):extra['admission_error']=error.admission_error
                if text.startswith('This book is already converting'):
                    code='book_converting';extra['job_origin']=((row or {}).get('creation',{}).get('job') or {}).get('job_origin','unknown')
                self.response(409,{'error':text,'code':code,'row':row,**extra});return
            # 0.22.3 (Judy 2.3): the book's list row now, so the strip can say where it went when it leaves the list.
            self.response(200,{'approved':True,'job_id':approved['job_id'],'row':approved['row'],**({'list_row':approved['list_row']} if approved.get('list_row') else {})});return
        base={'library','id','revision'}
        if path=='/api/candidate/review':
            self.shape(data,base|{'review','approve'},{'manual_note','proposal_id','cover_id','actor','evidence','names_row_only'})
        elif path=='/api/candidate/routing-preview':
            self.shape(data,base|{'review'})
        elif path=='/api/candidate/tracks':
            self.shape(data,base|{'order','included','source_coverage_confirmed','order_confirmed','chapters'},{'actor','evidence_note'})
        else: self.shape(data,base)
        library,id,revision=self.candidate_identity(data)
        if path=='/api/candidate/routing-preview':
            # Senua's 0.22.3 review, m14: a book's preview is planned with its row's names (ruling 40), not the hidden inputs.
            self.response(200,{'preview':self.server.merge.routing_preview(id,revision,data['review'])});return
        if path=='/api/candidate/match':
            self.response(202,{'matching':reviews.match(library,id,revision)});return
        if path=='/api/candidate/covers':
            self.response(200,{'row':reviews.covers(library,id,revision)});return
        if path=='/api/audiobook/create':
            self.response(202,{'job':self.server.merge.create(library,id,revision)});return
        actor=data.get('actor','user')
        if actor not in {'user','assistant'}: raise ValueError('Unknown review actor')
        if path=='/api/candidate/review':
            if type(data['approve']) is not bool: raise ValueError('Approval must be an explicit boolean')
            kwargs={'approve':data['approve'],'manual_note':self.text_value(data.get('manual_note','')),'actor':actor}
            if data.get('names_row_only') is not None:
                if type(data['names_row_only']) is not bool:raise ValueError('names_row_only must be an explicit boolean')
                kwargs['names_row_only']=data['names_row_only']  # ruling 40: a book's names are not this Save's
            for key in ('proposal_id','cover_id'):
                kwargs[key]=None if data.get(key) is None else self.uuid_value(data[key])
            evidence=data.get('evidence')
            if evidence is not None and (not isinstance(evidence,list) or len(evidence)>30 or any(not isinstance(item,dict) for item in evidence)): raise ValueError('Invalid evidence records')
            kwargs['evidence']=evidence
            try:row=reviews.save(library,id,revision,self.review_data(data['review']),**kwargs)
            except ValueError as error:
                if 'Candidate changed' not in str(error):raise
                # A background update moved the book on (2026-10-26, Save preview metadata): typed, with the book as it is
                # now, so the page keeps Sergei's values and saves them again on the new revision (ruling 35).
                try:current=reviews.enrich(reviews._row(library,id))
                except ValueError:current=None
                self.response(409,{'error':str(error),'code':'changed','row':current});return
        else:
            for key in ('order','included'):
                values=data[key]
                if not isinstance(values,list) or len(values)>10000 or any(not isinstance(value,str) or not 1<=len(value)<=128 for value in values) or len(set(values))!=len(values): raise ValueError('Invalid bounded source member list')
            for key in ('source_coverage_confirmed','order_confirmed','chapters'):
                if type(data[key]) is not bool: raise ValueError('Track confirmations must be explicit booleans')
            row=reviews.tracks(library,id,revision,data['order'],data['included'],data['source_coverage_confirmed'],data['order_confirmed'],data['chapters'],actor=actor,evidence_note=self.text_value(data.get('evidence_note','')))
        self.response(200,{'saved':True,'row':row})

    def do_POST(self):
        if not self.trusted(token=True): return
        self.status_control=True # Consumed by response(); see there.
        admitted=False
        try:
            path,query=self.query()
            if query: raise ValueError('Control requests do not accept query parameters')
            data=self.body()
            if path in ('/api/book-decisions','/api/book-decisions/status','/api/book-decisions/book'):
                self.status_control=False
                merge=self.server.merge
                if merge is None or self.server.closing:
                    self.response(503,{'error':'The catalog is not available to record a decision yet','code':'decision_unavailable'});return
                if path.endswith('/status'):
                    self.shape(data,{'request_id'})
                    answer=merge.decisions.store.get(self.uuid_value(data['request_id']),include_payload=True)
                    if answer is None:self.response(404,{'error':'No durable decision with this request ID','code':'decision_not_found'});return
                    self.response(200,{'decision':answer,'application':merge.decisions.status()});return
                if path.endswith('/book'):
                    self.shape(data,{'library','id'});self.library(data['library'])
                    if not isinstance(data['id'],str) or not 1<=len(data['id'])<=200:raise ValueError('Invalid saved-decision book identity')
                    self.response(200,merge.decisions.store.book(data['id'])|{'application':merge.decisions.status()});return
                self.shape(data,{'library','id','revision','fingerprint','action','payload','request_id'},{'predecessor'})
                from decision_contract import validate
                payload=validate(self,data['action'],data['payload'])
                if data['action']=='file_review':
                    library=self.library(data['library']);id=data['id'];revision=data['revision']
                    if not isinstance(id,str) or type(revision) is not int or revision!=0:raise ValueError('Invalid catalog file decision identity')
                else:library,id,revision=self.candidate_identity({key:data[key] for key in ('library','id','revision')})
                seen=self.fingerprint_value(data['fingerprint'])
                if seen is None:raise ValueError('The shown source fingerprint is required')
                predecessor=None if data.get('predecessor') is None else self.uuid_value(data['predecessor'])
                answer=merge.decisions.accept(self.uuid_value(data['request_id']),id,revision,seen,data['action'],payload,predecessor,library=library)
                self.response(202,{'decision':answer,'application':merge.decisions.status()});return
            if path=='/api/queue/approval-reconcile':
                self.status_control=False
                self.shape(data,{'id','action','request_id','request_expires'})
                if data['action'] not in ('approve','convert'):raise ValueError('Invalid approval action')
                answer=self.server.actions.reconcile_approval(self.uuid_value(data['request_id']),self.uuid_value(data['id']),data['action'],data['request_expires'])
                self.response(200,answer);return
            if path=='/api/candidate/approve' and data.get('queue') is True:
                # The queue checks shutdown under its own lock and revalidates before running.
                # Admission does not read the catalog or invalidate its snapshots.
                self.status_control=False
                self.response(202,self.queue_press(path,data,always=True));return
            if path=='/api/automatic/stop':
                # Stop accepts without the control/status locks. Its owned dispatch invalidates status afterward.
                self.status_control=False
                if data:raise ValueError('Automatic controls require an empty object; scope is Audiobooks')
                if self.server.closing:
                    self.response(409,{'error':'The local server is stopping or stopped.','code':'closing'});return
                if still_loading(self.server):
                    self.response(409,{'error':NOT_YET,'code':'loading'});return
                try:value=self.server.merge.automatic.request_stop()
                except ValueError as error:
                    self.response(409,{'error':str(error),'code':'closing'});return
                self.response(202,{'automatic_processing':value});return
            if path in READ_ONLY_POSTS and isinstance(data,dict) and data.get('queue') is not True:self.status_control=False  # ruling 75a: a read keeps it
            if path=='/api/sources/check':
                # Senua S-m3 (0.29.0): probed without a merge admission (sources_check).
                with self.server.control_lock:
                    if self.server.closing:self.fail(409,'Server is shutting down');return
                    if still_loading(self.server):self.response(409,{'error':NOT_YET,'code':'loading'});return
                self.sources_check(data);return
            merge_routes={'/api/sources/rows','/api/sources/dismiss','/api/automatic/start','/api/automatic/draft','/api/inspect','/api/open-folder','/api/candidate/review','/api/candidate/routing-preview','/api/candidate/match','/api/candidate/covers','/api/candidate/tracks','/api/audiobook/create','/api/audiobook/replace','/api/audiobook/queue','/api/audiobook/pause','/api/audiobook/resume','/api/audiobook/cleanup/retry','/api/audiobook/cleanup','/api/audiobook/restore','/api/audiobook/recovery/delete','/api/audiobook/retry','/api/audiobook/repair','/api/audiobook/retry-all','/api/audiobook/keep',
                         '/api/audiobook/startover','/api/audiobook/start-new-conversion','/api/audiobook/release','/api/audiobook/release-selected','/api/automatic/cancel-start',
                         '/api/audiobook/clear-working','/api/audiobook/prepare-recovery','/api/audiobook/confirm-convert','/api/candidate/metadata-choice',
                         '/api/candidate/approve','/api/candidate/approve-preview','/api/candidate/scan-again','/api/candidate/dismiss','/api/candidate/keep-separate',
                         '/api/candidate/destination','/api/candidate/join-preview','/api/candidate/join','/api/audiobook/retry-cancel',
                         '/api/candidate/delete-preview','/api/candidate/delete','/api/author-rules','/api/author-rule/retract','/api/queue/cancel','/api/queue/ack',*NAMES_ROUTES,*SORTING_ROUTES,
                         '/api/audiobook/resume-cancel','/api/audiobook/recovery/cancel',
                         '/api/manual-conversion/inspect','/api/manual-conversion/save','/api/manual-conversion/queue',
                         '/api/manual-conversion/discard','/api/manual-conversion/retry','/api/manual-conversion/reopen'}
            with self.server.control_lock:
                if self.server.closing:
                    self.fail(409,'The local server is stopping or stopped. Start is unavailable.' if path=='/api/automatic/start' else 'Server is shutting down');return
                pressed=data.get('queue') is True and path in QUEUE_PRESSES
                if still_loading(self.server) and not (path=='/api/shutdown' and not data) and not (path in LOOKING and self.loaded('books')):
                    if pressed or data.get('queue') is True and path in ('/api/audiobook/cleanup/retry','/api/audiobook/retry','/api/audiobook/repair','/api/candidate/delete'):
                        # Ruling 35: accepted while loading, his values kept; it runs when loading finishes.
                        self.response(202,self.queue_press(path,data,always=True));return
                    # Looking is free, changing waits (Judy 3.6): refused, never queued, with the page's own sentence.
                    self.response(409,{'error':NOT_YET,'code':'loading'});return
                if pressed and path in ('/api/scan/start','/api/scan/resume'):
                    # Ruling 35: a scan pressed while conversion or automatic processing runs is queued and starts when they end.
                    answer=self.queue_press(path,data)
                    if answer is not None:self.response(202,answer);return
                    data={'library':data['library']}
                if path in {'/api/scan/start','/api/scan/resume','/api/scan/stop'}:
                    if set(data)!={'library'}: raise ValueError('Scan controls require only a library')
                    library=self.library(data['library'])
                    if hasattr(self.server.merge,'automatic') and self.server.merge.automatic.status()['state'] in ('Running','Stopping'):
                        self.fail(409,'Automatic processing owns discovery; use Stop automatic processing');return
                    if path.endswith('/stop'):
                        if self.server.active_library!=library or not self.server.scan_active():
                            self.fail(409,'This library has no active scan to stop');return
                        self.server.inventory.stop()
                    else:
                        if self.server.jobs_active() or self.server.merge_admissions:
                            self.fail(409,'Pause audiobook work before starting a scan');return
                        self.server.inventory.launch(library,resume=path.endswith('/resume'))
                        self.server.active_library=library
                    self.response(200,self.server.state(library));return
                if path=='/api/shutdown':
                    if data:
                        if set(data)!={'restart_instance'} or data['restart_instance']!=self.server.instance:
                            raise ValueError('Restart requires the current owned app instance')
                        if self.server.merge_admissions:
                            self.fail(409,'Books Arranger is working with recovery copies. Wait for it to finish, then choose Restart Books Arranger.' if self.server.recovery_operations else 'Books Arranger could not verify the app to restart. The restart was cancelled.');return
                        from app_launcher import verify_idle
                        try:verify_idle(self.server.state('Audiobooks'))
                        except RuntimeError as error:
                            self.fail(409,str(error));return
                    self.server.closing=True;self.server.inventory.stop()
                    self.response(200,{'stopping':True})
                    threading.Thread(target=self.server.finish_shutdown,daemon=True).start();return
                if path in merge_routes:
                    # Queued Retry, Repair and Delete book (0.22.1, Judy 1.1): a press with queue: true is accepted while a scan
                    # runs and waits for it (action_queue); without it the scan refusals below stand.
                    queued=data.get('queue') is True and path in QUEUED_ROUTES
                    if pressed:
                        answer=self.queue_press(path,data)
                        if answer is not None:self.response(202,answer);return
                        data={key:value for key,value in data.items() if key not in ('queue','label') and not (key=='title' and path!='/api/candidate/approve')}
                    # Ruling 35: historical cleanup, restore and recovery deletion wait for a scan in the engine; the page holds
                    # these presses until a scan ends and presses again on code 'scanning' (a scan that began meanwhile).
                    if path in {'/api/audiobook/create','/api/audiobook/queue','/api/audiobook/resume','/api/candidate/approve','/api/candidate/scan-again','/api/candidate/keep-separate','/api/candidate/join'} and self.server.scan_active():
                        self.response(409,{'error':'A library scan is running. This runs when it ends.','code':'scanning'});return
                    if path in {'/api/candidate/delete-preview','/api/candidate/delete'} and self.server.scan_active() and not queued:
                        # Senua's 0.22.0 final review, N13: Delete waits for a library scan like Keep, Approve and Convert.
                        # Typed (Judy's Delete spec, section 9): the preview opens the dialog in its refusal state, and the
                        # confirm's 409 carries the code, so the page says "Nothing was deleted", never "may not have finished".
                        from book_delete import BUSY,DeleteRefused
                        refusal=DeleteRefused('busy',BUSY)
                        if path.endswith('/delete-preview'):self.response(200,{'files':[],'bytes':0,'folders':[],'stay':{'items':0},'last_copy':None,'sorted':None,'refusal':refusal.payload()})
                        else:self.response(409,{'error':str(refusal),**refusal.payload()})
                        return
                    if path in {'/api/audiobook/retry','/api/audiobook/retry-all','/api/audiobook/repair','/api/audiobook/confirm-convert'} and self.server.scan_active() and not queued:
                        from audio_jobs import RETRY_SCANNING,REPAIR_SCANNING
                        # Typed: the page holds the press until the scan ends and sends it again (ruling 35).
                        self.response(409,{'error':REPAIR_SCANNING if path=='/api/audiobook/repair' else RETRY_SCANNING.replace('Retry','Convert') if path=='/api/audiobook/confirm-convert' else RETRY_SCANNING,'code':'scanning'});return
                    self.server.merge_admissions+=1;admitted=True
                elif path!='/api/review':
                    self.fail(404,'No such Books Arranger control');return
            # Slow source/provider/cover operations never hold the global control lock.
            if path in merge_routes: self.merge_request(path,data)
            else: self.save_review(data)
        except (ValueError,TypeError,UnicodeError,json.JSONDecodeError,RecursionError) as error:
            self.fail(400,str(error))
        except Exception:
            self.fail(500,'Local control failed; inspect saved job and source cleanup status')
        finally:
            if admitted:
                with self.server.control_condition:
                    self.server.merge_admissions-=1
                    self.server.control_condition.notify_all()

    def save_review(self,data):
        if set(data) != {'library','path','size','modified','review'}:
            raise ValueError('Review requires a catalog file and its observed fingerprint')
        library = self.library(data['library'])
        if not isinstance(data['path'],str) or len(data['path'])>32767:
            raise ValueError('Invalid catalog path')
        if type(data['size']) is not int or data['size']<0 or not isinstance(data['modified'],str) or not data['modified'].isascii() or not data['modified'].isdigit() or len(data['modified'])>19 or int(data['modified'])>9223372036854775807:
            raise ValueError('Invalid source fingerprint')
        review = self.review_data(data['review'])
        root = self.server.inventory.roots[library]
        with connect(self.server.inventory.database) as connection:
            source=connection.execute('SELECT * FROM files WHERE root=? AND path=?',(root,data['path'])).fetchone()
        if source is None or source['kind'] not in {'audiobook','ebook'} or source['error'] or source['missing']:
            raise ValueError('Only available audiobook/ebook catalog rows can be reviewed')
        if source['kind']!='audiobook' and (review['anthology'] or review.get('light_novel') or review['canonical_author'] or review['narrator']):
            raise ValueError('Audiobook role and anthology fields do not apply to ebooks')
        self.server.inventory.save_review(root,data['path'],review,data['size'],int(data['modified']))
        self.response(200,{'saved':True,'source_changed':False})

    def review_data(self,review):
        names = {'title','author','original_language','series','number','genre','topic','multi_author'}
        additions = {'anthology','light_novel','canonical_author','narrator','universe'}
        if not isinstance(review,dict) or not names.issubset(review) or set(review)-names-additions:
            raise ValueError('Review fields are incomplete or unknown')
        review = {'anthology':False,'canonical_author':'','narrator':'','universe':''} | review
        if any(not isinstance(review[key],str) or len(review[key])>1000 for key in (names-{'multi_author'}) | {'canonical_author','narrator','universe'}):
            raise ValueError('Review text must be bounded strings')
        if type(review['multi_author']) is not bool or type(review['anthology']) is not bool or review['original_language'] not in {'Unknown','Russian','Other'} or review['genre'] not in {'',*GENRES}:
            raise ValueError('Invalid original language, genre or series flag')
        if 'light_novel' in review:
            # 0.29.0 item 4: Light novel, beside Short-story collection; one or the other. The ebook refusal is save_review's
            # (it reads the catalog row); this check has no row (Senua S-M1: it read an undefined name and answered 500).
            import light_novels
            light_novels.check(review['light_novel'],review['anthology'])
            if not review['light_novel']:review.pop('light_novel')
        return review

def read_instance_record(path):
    """Read exact ordinary ownership bytes, compatible with the live write-denying owner."""
    import ctypes
    from native_io import ordinary, VerifiedFile, FileInfo, kernel
    held=VerifiedFile(ordinary(path))
    # Request READ only; permit the already-existing service's WRITE access.
    held.handle=kernel.CreateFileW(str(held.path),0x81,3,None,3,0x00200000,None)
    if held.handle==ctypes.c_void_p(-1).value:
        held.handle=None;raise RuntimeError('The app ownership record could not be read safely')
    try:
        held.info=FileInfo()
        if not kernel.GetFileInformationByHandle(held.handle,ctypes.byref(held.info)) or held.info.attributes&(0x400|0x10):raise RuntimeError('The app ownership record is not an ordinary file')
        before=held.facts()
        if before['links']!=1 or before['size']>4096:raise RuntimeError('The app ownership record is not a bounded unique file')
        raw=b''.join(held.chunks())
        if not kernel.GetFileInformationByHandle(held.handle,ctypes.byref(held.info)) or held.facts()!=before:raise RuntimeError('The app ownership record changed during reading')
        return raw
    finally:held.__exit__(None,None,None)

@contextlib.contextmanager
def owned_instance_record(path, health):
    """Protect a new record from birth; preserve substitutions at retirement."""
    import ctypes
    from ctypes import wintypes
    from native_io import ordinary, VerifiedFile, FileInfo, kernel
    from source_cleanup import single_stream
    path=ordinary(path);held=VerifiedFile(path,writable=True)
    # CREATE_NEW refuses all existing entries; deny outside WRITE/DELETE from birth.
    held.handle=kernel.CreateFileW(str(path),0xC0000081,1,None,1,0x00200000,None)
    if held.handle==ctypes.c_void_p(-1).value:
        held.handle=None;raise RuntimeError('Books Arranger ownership record already exists or could not be created safely')
    try:
        held.info=FileInfo()
        if not kernel.GetFileInformationByHandle(held.handle,ctypes.byref(held.info)) or held.info.attributes&(0x400|0x10) or held.info.links!=1:raise RuntimeError('Books Arranger ownership record is not an ordinary unique file')
        raw=json.dumps(health,ensure_ascii=False).encode('utf-8')
        if len(raw)>4096:raise RuntimeError('Books Arranger ownership record is too large')
        kernel.WriteFile.argtypes=[wintypes.HANDLE,ctypes.c_void_p,wintypes.DWORD,ctypes.POINTER(wintypes.DWORD),ctypes.c_void_p];kernel.WriteFile.restype=wintypes.BOOL
        buffer=ctypes.create_string_buffer(raw);count=wintypes.DWORD()
        if not kernel.WriteFile(held.handle,buffer,len(raw),ctypes.byref(count),None) or count.value!=len(raw):raise RuntimeError('Books Arranger ownership record could not be saved')
        held.flush()
        yield
    finally:
        # These are proven producer bytes: born CREATE_NEW and continuously write/delete-denied.
        try:
            if not kernel.GetFileInformationByHandle(held.handle,ctypes.byref(held.info)):raise RuntimeError('The owned instance identity could not be checked')
            produced=held.facts();produced_hash=held.sha256()
        finally:held.__exit__(None,None,None)
        with VerifiedFile(path,delete=True) as current:
            now=current.facts()
            if any(now[key]!=produced[key] for key in ('dev','ino','identity_method')) or now['links']!=1 or now['size']!=produced['size'] or current.sha256()!=produced_hash:raise RuntimeError('Changed ownership record retained for recovery')
            single_stream(path)
            current.dispose()

def main(argv=None, *, ready=None, before_start=None, startup_guard=None, create_data=True, admission=None, before_mutation=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--database',default=str(BASE / 'data' / 'inventory.sqlite3'))
    parser.add_argument('--roots-json',help='Optional local fixture roots; not exposed through HTTP')
    parser.add_argument('--audiobook-source',action='append',help='Full ordered audiobook source list; first must preserve the existing root')
    parser.add_argument('--audiobook-output-root',help='Independent audiobook destination; no media is moved by configuration')
    parser.add_argument('--port',type=int,default=PORT,help='Strict loopback port; no fallback when occupied')
    args = parser.parse_args(argv)
    if not 1024<=args.port<=65535:parser.error('Port must be between 1024 and 65535')
    port = args.port
    roots = DEFAULT_ROOTS
    if args.roots_json:
        roots = json.loads(Path(args.roots_json).read_text(encoding='utf-8'))
        if set(roots)!=set(DEFAULT_ROOTS) or any(not isinstance(path,str) or not os.path.isabs(path) for path in roots.values()):
            parser.error('Root configuration must contain exactly the three absolute library paths')
    from source_config import normalize_sources
    source_config=normalize_sources(roots,args.audiobook_source,args.audiobook_output_root)
    guard_roots=dict(roots)
    guard_roots.update({'Audiobooks source '+str(i+1):root for i,root in enumerate(source_config.audiobook_sources)})
    if source_config.audiobook_output_root:guard_roots['Audiobooks output']=source_config.audiobook_output_root
    from scanner import inside
    from native_io import DirectoryBoundary
    from storage_relocation_native import logical_catalog_location
    database_path = Path(logical_catalog_location(args.database)).absolute()
    args.database=str(database_path)
    if any(inside(database_path, root) for root in guard_roots.values()):
        raise ValueError('Keep the inventory database outside source libraries')
    # Existing mode cannot create missing ancestry. Explicit new mode alone may
    # create the selected empty folder; the final guard runs before lock/schema.
    with DirectoryBoundary(database_path.anchor, database_path.parent, create=create_data):
        # New-folder emptiness must precede creating its lock. Existing-folder
        # inspection is WAL-aware and therefore follows relocation admission.
        if create_data and startup_guard is not None:startup_guard(database_path, guard_roots, port)
        with catalog_lock(args.database,guard_roots):
            from storage_relocation_native import require_normal_operation
            require_normal_operation(database_path)
            if not create_data and startup_guard is not None:startup_guard(database_path, guard_roots, port)
            if admission is not None:admission.complete()
            if before_mutation is not None:before_mutation()
            from runtime_disposition_owners import admit_catalog
            admit_catalog(database_path)
            if before_start is not None:before_start(database_path, guard_roots, port)
            return serve_owned(args, roots, port, ready)


def serve_owned(args, roots, port, ready):
    inventory = Inventory(args.database,roots,audiobook_sources=getattr(args,'audiobook_source',None),output_root=getattr(args,'audiobook_output_root',None))
    try:
        # Answers at once; the catalog loads in the background (ruling 28).
        server = BrowserServer(('127.0.0.1',port),inventory,defer=True)
    except OSError as error:
        raise RuntimeError(f'Books Arranger cannot bind its assigned port {port}; stop the existing owner first. No fallback port is used.') from error
    instance_file = Path(args.database).parent / 'web-instance.json'
    try:
        from native_io import DirectoryBoundary
        with DirectoryBoundary(instance_file.anchor,instance_file.parent),owned_instance_record(instance_file,server.health() | {'url':f'http://127.0.0.1:{port}/'}):
            def stop(_signal=None,_frame=None):
                inventory.stop()
                server.closing = True
                threading.Thread(target=server.finish_shutdown,daemon=True).start()
            signal.signal(signal.SIGINT,stop)
            if hasattr(signal,'SIGTERM'):signal.signal(signal.SIGTERM,stop)
            if sys.stdout is not None:
                print(f'Books Arranger {server.loaded_version} — http://127.0.0.1:{port}/ — PID {os.getpid()}',flush=True)
            if ready is not None:ready(server)
            server.start_loading()
            server.serve_forever(poll_interval=.2)
        # A load that failed ends the engine with its message and a failure code: the shell shows Stopped.
        if isinstance(server.loading, Loading) and server.loading.error:
            raise RuntimeError(server.loading.error)
    finally:
        inventory.stop()
        if inventory.worker and inventory.worker.is_alive():inventory.worker.join(timeout=20)
        server.server_close()

if __name__ == '__main__':
    main()
