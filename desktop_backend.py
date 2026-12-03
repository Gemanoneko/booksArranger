"""Books Arranger desktop sidecar: the browser backend run by the Electron shell.

The shell starts this with the bundled Windows embeddable Python. It adds a small
desktop-only control surface (status, finish-then-quit, immediate safe stop) that
is authenticated by a per-launch secret the shell passes in the environment, and
it stops safely if the shell disappears (standard input closes).
"""
import json
import os
from pathlib import Path
import secrets
import sys
import threading
import time
from urllib.parse import urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parent))

TOKEN_VARIABLE = 'BOOKS_ARRANGER_DESKTOP_TOKEN'


class UpdateStarted(RuntimeError):
    """Cancel arrived after the engine began ending for the update: too late to cancel."""


class DesktopControl:
    """Quit drain: the book in progress finishes, nothing new starts, then the process exits."""

    # After a successful shutdown (every worker reached its checkpoint and the server closed) the process
    # must end. A thread left behind kept it alive, so its native host never exited and the shell waited
    # forever with no window (v0.16.8 item 2). The desktop main arms this; tests leave it off.
    EXIT_AFTER = 20.0

    def __init__(self, server, exit_bound=None, exit_process=None):
        self.server = server
        self.lock = threading.Lock()
        self.phase = 'running'
        self.requested_at = None
        self.error = ''
        self.thread = None
        self.exit_bound = exit_bound
        self.exit_process = exit_process or os._exit
        self.quitting = False   # a Quit or a safe stop has begun (its status answers at once, with waiting_for)
        self.shutting = False   # its shutdown has begun: a safe stop then starts no second one

    def _bound_exit(self):
        """Shutdown succeeded: if this process is still alive after exit_bound, report what kept it and end it."""
        if self.exit_bound is None:
            return None
        def watchdog():
            time.sleep(self.exit_bound)
            lingering = [thread.name for thread in threading.enumerate() if not thread.daemon and thread is not threading.main_thread()]
            try:
                print('Books Arranger engine exit forced after a completed shutdown; still running: ' + (', '.join(lingering) or 'main thread'), file=sys.stderr, flush=True)
            except Exception:
                pass
            self.exit_process(0)
        thread = threading.Thread(target=watchdog, name='books-exit-bound', daemon=True)
        thread.start()
        return thread

    def _automatic(self):
        return getattr(self.server.merge, 'automatic', None)

    STATUS_ANSWER = 4.0  # seconds; the shell gives each desktop status request 5 s, Quit included

    def _bounded_state(self):
        """Desktop status answers within STATUS_ANSWER whatever the engine is doing.

        A slow state computation keeps running in its helper thread (and is shared by the next poll
        through the status snapshot); this request reports "unavailable" instead of making the shell's
        Quit time out.
        """
        from merge_service import StatusUnavailable
        box = {}

        def compute():
            try:
                box['value'] = self.server.state('Audiobooks', cached=True)
            except BaseException as error:
                box['error'] = error
        worker = threading.Thread(target=compute, name='books-desktop-status', daemon=True)
        worker.start()
        worker.join(self.STATUS_ANSWER)
        if worker.is_alive():
            raise StatusUnavailable('Status computation is still running')
        if 'error' in box:
            raise box['error']
        return box['value']

    def busy(self, snapshot=None):
        """Derive busy facts from the caller's state snapshot; compute one only when none is supplied."""
        if snapshot is not None and isinstance(snapshot.get('audiobook_jobs'), dict):
            jobs = snapshot['audiobook_jobs']
            automatic_state = (snapshot.get('automatic_processing') or {}).get('state', 'Idle')
        else:
            merge = self.server.merge
            jobs = merge.status_snapshot() if hasattr(merge, 'status_snapshot') else merge.state()
            automatic = self._automatic()
            automatic_state = automatic.status()['state'] if automatic is not None else 'Idle'
        return {'converting': jobs['state'] in ('Running', 'Pausing'),
                'current_title': jobs.get('current_title', ''),
                'stage': jobs.get('stage', ''),
                'queued': jobs.get('queued', 0),
                'automatic': automatic_state,
                'scanning': self.server.scan_active(),
                # Judy 0.22.2 6.3: the update's confirm names the approvals in flight (they stop and are not approved).
                'approvals': len(getattr(self.server.merge, '__dict__', {}).get('_approve_stops') or ())}

    def _loading(self):
        """The catalog is still loading (web_server.Loading): nothing runs but the loader."""
        loading = getattr(self.server, 'loading', None)
        return loading is not None and not loading.finished

    QUIT_PHASES = ('finishing', 'parking', 'blocked', 'stopping', 'exiting')

    def status(self):
        with self.lock:
            value = {'phase': self.phase, 'error': self.error, 'requested_at': self.requested_at}
            if self.update is not None:
                value.update(self._update_answer())
            if self.phase in self.UPDATE_PHASES:
                # Stopping for an update: answer at once from what the update tracks; no state computation.
                value['busy'] = None
                value['idle'] = False
                return value
            quitting = self.quitting and self.phase in self.QUIT_PHASES
        if quitting:
            # 0.30.0 item F: Quit and a safe stop answer at once with what close still waits for (waiting_for: [{kind, title}]),
            # never with a state computation. The shell's Quit watch polls every second; each poll started a full status
            # computation (minutes on Sergei's catalog under load), and close then waited for it.
            value.update(busy=None, idle=False, waiting_for=self._close_waiting())
            return value
        if self._loading():
            # Startup (ruling 28): the shell's tray and Quit read the load at once; there is no state to compute yet.
            value.update(loading=self.server.loading.view(), busy=None, idle=False)
            return value
        # One shared state computation per poll feeds both busy and idle (was two full computations).
        from merge_service import StatusUnavailable
        unavailable = False
        try:
            snapshot = self._bounded_state()
        except StatusUnavailable:
            # A slow computation is still running: answer "unknown" now rather than wait again.
            # Phase stays readable, so Quit and its watch keep working.
            snapshot, unavailable = None, True
            value['status'] = 'unavailable'
        except Exception:
            snapshot = None
        if self.phase in ('running', 'finishing', 'parking'):
            try:
                value['busy'] = None if unavailable else self.busy(snapshot)
            except Exception:
                value['busy'] = None
        try:
            from app_launcher import verify_idle
            if snapshot is None:raise RuntimeError('Status unavailable')
            verify_idle(snapshot)
            value['idle']=not self.server.closing and not self.server.merge_admissions
        except Exception:value['idle']=False
        # Queued Retry, Repair and Delete book (0.22.1): Restart to update drops them, so its confirm names them (Judy 2.4)
        # and the app is not idle while any waits.
        actions = getattr(self.server, 'actions', None)
        value['queued_actions'] = actions.count() if actions is not None else 0
        if value['queued_actions']:
            value['idle'] = False
        loading = getattr(self.server, 'loading', None)
        if loading is not None:
            value['loading'] = loading.view()  # loaded: took_ms, which the shell keeps as "last load took"
        return value

    def quit(self):
        with self.lock:
            if self.phase not in ('running', 'blocked') or (self.thread and self.thread.is_alive()):
                return {'phase': self.phase}
        if self._loading():
            return self.stop_now('quit')  # nothing runs but loading: Quit closes at once (Judy 3.2)
        with self.lock:
            if self.phase not in ('running', 'blocked') or (self.thread and self.thread.is_alive()):
                return {'phase': self.phase}
            self.error = ''
            self.phase = 'finishing'
            self.requested_at = time.time()
            self.quitting = True
            self.shutting = False
        # New controls are refused from here on; reads and polling keep working.
        self._set_closing()
        # 0.22.3 (Quit under load, seen on 0.22.1: "Quit could not be confirmed ... Request timed out"): the stops below
        # wait for locks and catalog writes (automatic processing records "Stopping"), which took longer than the shell's
        # request under load, so the accepted Quit looked refused. They run on the quit thread; the request answers now.
        self.thread = threading.Thread(target=self._park, name='books-desktop-quit', daemon=True)
        self.thread.start()
        return {'phase': 'finishing'}

    CLOSING_LOCK = 1.0  # seconds Quit, a safe stop or an update waits for the control lock before it sets closing anyway

    def _set_closing(self):
        """server.closing = True: every later press is refused. The control lock is taken when it comes free within
        CLOSING_LOCK; a press that holds it longer (a scan control answers with a full status computation under it, minutes
        under load) no longer holds Quit back (0.30.0 item F): the flag is set anyway, one attribute write, and a press
        admitted meanwhile holds an admission, which close waits for like any other (merge_admissions)."""
        condition = self.server.control_condition
        if condition.acquire(True, self.CLOSING_LOCK):
            try:
                self.server.closing = True
            finally:
                condition.release()
        else:
            self.server.closing = True

    def _stop_work(self):
        """Quit's stops, in their order: the queued presses, new conversions, the scan, the background work close would
        stop (told now, never waited for: MergeService.stop_background), automatic processing."""
        self._drop_queue()
        self.server.merge.drain()
        self.server.inventory.stop()
        background = getattr(self.server.merge, 'stop_background', None)
        if callable(background):
            try:
                background()
            except Exception as error:  # an early signal only: close() stops the same work again, so it never blocks Quit
                print('Books Arranger could not stop background work early: ' + (str(error) or type(error).__name__), file=sys.stderr, flush=True)
        automatic = self._automatic()
        if automatic is not None:
            getattr(automatic,'stop_work',automatic.stop)(origin='closing')

    def _drop_queue(self):
        """Quit and Restart to update stop the queued presses (nothing runs while the app closes). 0.30.0 (Sergei, Q4:
        remember): they are kept for the next start (ActionQueue.drop); only a queued move is taken back, as before."""
        actions = getattr(self.server, 'actions', None)
        if actions is not None:
            actions.drop()

    QUIT_POLL = 0.25

    def _close_waiting(self):
        """[{kind, title}] of the work Quit still waits for, read now from the workers (attribute reads; the converting book's
        title is read from the catalog once). Only work that changes files or the catalog: the book converting (Quit after
        this book), a cleanup at its file checkpoint (source or recovery copies), the library scan, automatic processing or
        research saving its checkpoint, an approval or another press, saved decisions being applied, a file change open
        (critical_sections). Read-only work never holds Quit (status computations, lookups: 0.30.0 item F)."""
        merge = self.server.merge
        title = self.__dict__.get('_close_title')
        jobs_thread = getattr(getattr(merge, 'jobs', None), '_thread', None)
        if title is None and jobs_thread is not None and jobs_thread.is_alive():
            title = self._close_title = self._read_running_title() or ''
        waiting = self._work_waiting(title or '', lookups=False)
        found = {item['kind'] for item in waiting}
        named = getattr(merge, '__dict__', {})
        retention = named.get('_retention_thread')
        if 'cleanup' not in found and retention is not None and retention.is_alive():
            waiting.append({'kind': 'cleanup', 'title': ''})  # the recovery-copy sweep, told to stop, ends its step first
        decisions = getattr(named.get('decisions'), 'thread', None)
        if decisions is not None and decisions.is_alive():
            waiting.append({'kind': 'decisions', 'title': ''})
        retry = named.get('_retry_all_thread')
        if 'press' not in found and retry is not None and retry.is_alive():
            waiting.append({'kind': 'press', 'title': ''})  # Retry all, stopped, ends at its next book
        return waiting

    def _park(self):
        """Quit: stop everything at its safe point, wait while real work finishes (waiting_for says what), then shut down.
        Nothing here waits for a read: the waits are the workers in _close_waiting, and a safe stop (stop_now: the shell's
        stop-now) takes over at any moment."""
        try:
            self._stop_work()
            while True:
                with self.lock:
                    if self.phase not in ('finishing', 'parking'):
                        return  # a safe stop took over; it shuts down
                waiting = self._close_waiting()
                with self.lock:
                    if self.phase not in ('finishing', 'parking'):
                        return
                    if not any(item['kind'] == 'conversion' for item in waiting):
                        self.phase = 'parking'
                    if not waiting:
                        self.shutting = True
                        break
                time.sleep(self.QUIT_POLL)
        except Exception as error:
            with self.lock:
                self.phase = 'blocked'
                self.error = str(error)[:512] or type(error).__name__
            return  # Keep server, native catalog lease and ownership record alive.
        self._close_until_done('quit')

    RETRY_AFTER = 2.0  # seconds after a failed close before it is tried again by itself; doubled after each failed try,
    RETRY_MAX = 60.0   # up to this (a close that keeps failing for another reason is not tried in a tight loop)

    def _close_until_done(self, trigger):
        """The close, tried again by itself until it succeeds (0.30.0, Futaba's slice A delta, Sergei's "I can't exit").

        A close fails ('blocked': finish_shutdown's bound) while a press is still running, and the engine then stayed
        blocked, closing and half closed, until someone pressed Quit again: 420 s and more after a safe stop during a 160 s
        Approve, with no shell left to do it after a sign-out or a closed pipe. Now, once the presses and file changes that
        held it have ended (merge_admissions, critical_sections), the close runs again; each try waits for them with its own
        bounds. Quit again, a safe stop or an update meanwhile take over (they set shutting or change the phase)."""
        import critical_sections
        tries = 0
        while not self._shutdown(trigger):
            failed, pause = time.monotonic(), min(self.RETRY_MAX, self.RETRY_AFTER * 2 ** tries)
            tries += 1
            while True:
                time.sleep(self.QUIT_POLL)
                with self.lock:
                    if self.phase != 'blocked' or self.shutting:
                        return False  # taken over
                    ready = (not getattr(self.server, 'merge_admissions', 0) and not critical_sections.open_sections()
                             and time.monotonic() - failed >= pause)
                    if ready:
                        self.phase = 'parking' if trigger == 'quit' else 'stopping'
                        self.shutting = True
                        break
        return True

    def _stop_for_safe_stop(self):
        """A safe stop's own stops, before its close (never waits; a part that fails is skipped: close stops it again). Futaba's
        0.30.0 slice A delta: a safe stop during a 160 s Approve went 'blocked' at 30 s because nothing told the approval to
        stop until merge.close(), which comes only after the presses ended; and the background sweeps it never stopped kept
        'cleanup' and 'decisions' in waiting_for for good. Now, as Quit does: presses that can stop are told to
        (MergeService.stop_presses: an approval still checking its files, Retry all) and the background work close would
        stop is told now (MergeService.stop_background)."""
        merge = getattr(self.server, 'merge', None)
        for name in ('stop_presses', 'stop_background'):
            step = getattr(merge, name, None)
            if callable(step):
                try:
                    step()
                except Exception as error:
                    print('Books Arranger could not stop work early for a safe stop: ' + (str(error) or type(error).__name__), file=sys.stderr, flush=True)

    def _safe_stop(self, trigger):
        self._stop_for_safe_stop()
        self._close_until_done(trigger)

    def _shutdown(self, trigger='quit'):
        database=getattr(self.server.inventory,'database',None)
        if database is not None and self.server.merge is not None:
            try:
                import sqlite3
                from contextlib import closing
                from pause_state import record_shutdown
                with closing(sqlite3.connect(database,timeout=1)) as db, db:
                    record_shutdown(db,trigger)
            except sqlite3.Error as error:
                print(f'Cannot record shutdown trigger: {error}',file=sys.stderr)
        try:
            self.server.finish_shutdown()
        except Exception as error:
            with self.lock:
                self.phase = 'blocked'
                self.error = str(error)[:512] or type(error).__name__
                self.shutting = False  # Quit again, or the shell's safe stop, tries the close again
            return False  # A failed close is not authority to release ownership.
        with self.lock:
            self.phase = 'exiting'
        self._bound_exit()
        return True

    # ------------------------------------------------------------------ Restart to update (ruling 27, 0.22.1)
    # Sergei 2026-10-25: "There should be steps to make update fail-less." 0.21.1's Restart to update computed a fresh,
    # unbounded state inside the request (the full-idle fence) while the shell gave it 5 s; the shell gave up, the engine
    # finished the fence anyway and shut down, and the app closed without installing. Nothing ever undid the fence.
    # Now the request answers at once; the work stops at its next safe point (bounded), the engine exits only when
    # nothing is left running and no file change is half done (critical_sections), and Cancel, or the bound, undoes
    # every step: the app runs on as before.
    UPDATE_SAFE = 90.0    # T_safe: seconds for the running work to reach its next safe point
    UPDATE_FORCE = 60.0   # T_force: then presses in flight are stopped too; a file change still finishes by itself
    UPDATE_POLL = 0.25
    UPDATE_PHASES = ('pausing', 'forcing', 'updating')

    def prepare_update(self):
        """POST /api/desktop/update: starts stopping for the update and answers at once (no state computation here).
        A repeated request answers the update in progress. Raises RuntimeError while a Quit is under way."""
        with self.lock:
            if self.phase in self.UPDATE_PHASES or self.phase == 'exiting' and self.update is not None:
                return self._update_answer()
            if self.phase not in ('running', 'blocked') or (self.thread and self.thread.is_alive()):
                raise RuntimeError('Books Arranger is closing; the update can start once it has closed')
            loading = self._loading()
            self.update = {'requested_at': time.time(), 'started': time.monotonic(), 'before': {} if loading else self._update_before(),
                           'cancel': threading.Event(), 'waiting': [], 'critical': [], 'forced': False, 'outcome': None}
            # While loading (a Stuck load, Judy 3.6) nothing runs to stop: the loader ends at its checkpoint and the
            # engine exits for the update at once; too late to cancel from here.
            self.phase = 'updating' if loading else 'pausing'
            self.error = ''
            self.quitting = False
        if loading:
            self.server.inventory.stop()
            self._set_closing()
            self.thread = threading.Thread(target=self._shutdown, args=('update',), name='books-desktop-update', daemon=True)
            self.thread.start()
            return self._update_answer()
        # New controls are refused from here on; reads and polling keep working.
        self._set_closing()
        self._drop_queue()
        self.thread = threading.Thread(target=self._update_park, name='books-desktop-update', daemon=True)
        self.thread.start()
        return self._update_answer()

    update = None

    def _update_before(self):
        """What runs now, read cheaply (no state computation): Cancel and the bound start it again."""
        merge = self.server.merge
        automatic = self._automatic()
        jobs_thread = getattr(getattr(merge, 'jobs', None), '_thread', None)
        cleanup = getattr(merge, 'cleanup', None)
        user_stop = getattr(automatic, 'user_stop_in_progress', None)
        return {'automatic': bool(automatic is not None and getattr(automatic, 'thread', None) and automatic.thread.is_alive()),
                'automatic_user_stop': callable(user_stop) and user_stop() is True,
                'converting': bool(jobs_thread and jobs_thread.is_alive()), 'title': '',
                'cleanup': bool(cleanup is not None and (getattr(cleanup, 'current', None) or getattr(cleanup, 'thread', None) and cleanup.thread.is_alive())),
                'scanning': bool(self.server.scan_active()), 'library': getattr(self.server, 'active_library', None)}

    def _read_running_title(self):
        """The title of the book converting now, from the catalog (one short read), or None when it cannot be read."""
        from contextlib import closing
        import sqlite3
        try:
            with closing(sqlite3.connect(self.server.inventory.database,timeout=1)) as db:
                row=db.execute("SELECT manifest FROM audio_jobs WHERE state='running' LIMIT 1").fetchone()
            title=(json.loads(row[0]).get('metadata') or {}).get('title','') if row else ''
        except (AttributeError,sqlite3.Error,ValueError,TypeError):
            return None
        return str(title)[:200]

    def _read_update_title(self, update):
        # This optional label is read by the worker, never before the request acknowledgement.
        title=self._read_running_title()
        if title is None:
            return
        with self.lock:update['before']['title']=title

    def _update_answer(self):
        """The update part of desktop status (also the POST answers)."""
        update = self.update or {}
        elapsed = max(0.0, time.monotonic() - update['started']) if update.get('started') else 0.0
        return {'phase': self.phase, 'update': {'phase': self.phase if self.phase in self.UPDATE_PHASES + ('exiting', 'blocked') else 'running',
                'waiting': [dict(item) for item in update.get('waiting') or []], 'critical': list(update.get('critical') or []),
                'elapsed': round(elapsed, 1), 'safe_seconds': self.UPDATE_SAFE, 'force_seconds': self.UPDATE_FORCE,
                'outcome': dict(update['outcome']) if update.get('outcome') else None, 'stopped': self._stopped_kinds(update.get('before')),
                # Judy 0.22.2 6.2: Cancel was pressed and the work is starting again; what is still to resume.
                'cancelling': bool(update.get('cancel') is not None and update['cancel'].is_set() and not update.get('outcome')),
                'resuming': [dict(item) for item in update.get('resuming') or []],
                'resume_seconds': self.UPDATE_RESUME}}

    @staticmethod
    def _stopped_kinds(before):
        """What the update stops that a new engine does not start by itself (Judy 12.4, offer 2): automatic processing (a
        new engine marks the run Paused after server restart), the audiobook jobs (the queue waits for Resume audiobook
        jobs; the interrupted book is pending again) and the library scan (stopped until Resume scanning). The lookups
        start with every engine, so they are never listed. The shell names these when the engine has ended and the update
        did not install (installer_blocked, engine_exit, engine_stuck, engine_restart)."""
        before = before or {}
        kinds = []
        if before.get('automatic'):
            kinds.append('automatic')
        elif before.get('converting') or before.get('cleanup'):
            kinds.append('conversion')
        if before.get('scanning') and not before.get('automatic'):
            kinds.append('scan')
        return kinds

    def _update_waiting(self):
        """[{kind, title}] of what the update still waits for: the conversion of a book, its cleanup, the library scan,
        research or automatic processing, an approval or another press, series or optional-field lookups, and any open
        file change (critical_sections)."""
        return self._work_waiting((self.update or {}).get('before', {}).get('title', ''), lookups=True)

    def _work_waiting(self, title, lookups):
        """The update's and Quit's waiting list (attribute reads only). title: the converting book's. lookups: whether series
        and optional-field lookups are waited for (the update starts them again on Cancel; Quit never waits for a read)."""
        import critical_sections
        merge = self.server.merge
        waiting = []
        jobs_thread = getattr(getattr(merge, 'jobs', None), '_thread', None)
        if jobs_thread and jobs_thread.is_alive():
            waiting.append({'kind': 'conversion', 'title': title})
        cleanup = getattr(merge, 'cleanup', None)
        if cleanup is not None and (getattr(cleanup, 'current', None) or getattr(cleanup, 'thread', None) and cleanup.thread.is_alive()) \
                or getattr(merge, '_post_current', None):
            waiting.append({'kind': 'cleanup', 'title': ''})
        if self.server.scan_active():
            waiting.append({'kind': 'scan', 'title': ''})
        automatic = self._automatic()
        stop_dispatch = getattr(automatic, '_stop_thread', None)
        if automatic is not None and getattr(automatic, 'thread', None) and automatic.thread.is_alive():
            waiting.append({'kind': 'research' if (getattr(automatic, 'current', None) or {}).get('stage', '').startswith('Research') else 'automatic', 'title': ''})
        elif stop_dispatch is not None and stop_dispatch.is_alive():
            waiting.append({'kind': 'automatic', 'title': ''})
        if getattr(self.server, 'merge_admissions', 0):
            waiting.append({'kind': 'approval' if getattr(merge, '__dict__', {}).get('_approve_stops') else 'press', 'title': ''})
        for name in ('series_backfill', 'gap_fill') if lookups else ():
            worker = getattr(getattr(merge, '__dict__', {}).get(name), 'thread', None)
            if worker is not None and worker.is_alive():
                waiting.append({'kind': 'lookups', 'title': ''})
                break
        for name in critical_sections.open_sections():
            waiting.append({'kind': 'critical', 'title': name})
        return waiting

    def _update_park(self):
        """Stop the work at its safe points, wait (bounded), then end the engine; Cancel or the bound undo it all."""
        import critical_sections
        update = self.update
        merge = self.server.merge
        try:
            hold = getattr(merge, '_update_hold', None)
            if hold is not None:hold.set()  # stop admitting background recovery before requesting the drain
            automatic = self._automatic()
            if automatic is not None:
                getattr(automatic,'stop_work',automatic.stop)(origin='update')
            self.server.inventory.stop()  # the scan stops at its checkpoint (Resume scanning continues it)
            # Futaba's 0.22.1 QA, m-1 (Judy 0.22.2 6.3): an approval checking its files holds the review and group locks
            # for the whole check, and the conversion's revision guard waits behind them, so a conversion beside an
            # approval reached its safe point only when the approval was stopped at T_safe (99.1 s). The approval in
            # flight now stops at once, as for Quit: the book is not approved and Sergei presses Approve again.
            for press in list(getattr(merge, '__dict__', {}).get('_approve_stops', ())):
                press.set()
            getattr(merge,'pause_work',merge.pause)(origin='update')  # stop at the next safe checkpoint
            for name in ('series_backfill', 'name_write', 'gap_fill'):
                background = getattr(merge, '__dict__', {}).get(name)
                if background is not None:
                    background.stop.set(); background.wake.set()
            if update['before'].get('converting'):self._read_update_title(update)
            safe = update['started'] + self.UPDATE_SAFE
            last = safe + self.UPDATE_FORCE
            while True:
                if update['cancel'].is_set():
                    return self._resume_after_update('cancelled')
                waiting = self._update_waiting()
                with self.lock:
                    update['waiting'] = waiting
                    update['critical'] = critical_sections.open_sections()
                if not waiting:
                    break
                now = time.monotonic()
                if now >= last:
                    return self._resume_after_update('bound')
                if now >= safe and not update['forced']:
                    with self.lock:
                        self.phase = 'forcing'
                        update['forced'] = True
                    self._force_update_stops()
                time.sleep(self.UPDATE_POLL)
            # Nothing runs and no file change is open: closing refuses new presses and every worker has stopped, so
            # none can open one now. Cancel still wins until this point.
            with self.lock:
                cancelled = update['cancel'].is_set()
                if not cancelled:
                    self.phase = 'updating'
            if cancelled:
                return self._resume_after_update('cancelled')
            if not self._shutdown('update'):
                # A close that failed before the engine ended undoes the update too (proposal 5B6): the app runs on.
                return self._resume_after_update('blocked', self.error)
        except Exception as error:
            with self.lock:
                self.phase = 'blocked'
                self.error = str(error)[:512] or type(error).__name__
                update['outcome'] = {'result': 'error', 'reason': self.error}

    def _force_update_stops(self):
        """After T_safe: presses still running (an approval checking files) are stopped too. A file change that has
        started is never stopped; the update waits for it."""
        merge = self.server.merge
        for press in list(getattr(merge, '__dict__', {}).get('_approve_stops', ())):
            press.set()
        pending = getattr(merge, '__dict__', {}).get('_retry_all_stop')
        if pending:
            pending.set()
        automatic = self._automatic()
        worker = getattr(automatic,'thread',None)
        if worker is not None and worker.is_alive():
            try:
                getattr(automatic,'stop_work',automatic.stop)(force=True,origin='update')
            except Exception:
                pass

    UPDATE_RESUME = 25.0  # Cancel, the bound or a failed close: seconds the stopped work gets to end before it starts again

    def _resume_after_update(self, result, reason=''):
        """Cancel, the bound or a failed close: undo the update's stops and start again what was running.

        Senua's 0.22.1 review, W3: every worker the update stopped is, by definition, still stopping when this runs (the
        update waits because it is). A restart while the old thread lives is refused (the queue: "still pausing"; a scan:
        "already running") or skipped without a word (automatic processing and the background lookups return at once), so
        the work stayed stopped behind "running as before". Now each is started again once the threads it needs have
        ended, waited for with one bound for all (UPDATE_RESUME, inside the shell's 30 s margin and Cancel's 30 s wait);
        presses work again at once. What did not start again is in resume_problems ({kind, cause, reason}; cause
        'still_stopping' or 'refused'), which the Install line names. Only the threads the update stopped are waited
        for: work a press starts meanwhile is running, not stopping."""
        update = self.update
        before = update.get('before') or {}
        with self.server.control_condition:
            self.server.closing = False
            self.server.control_condition.notify_all()
        merge = self.server.merge
        hold = getattr(merge, '__dict__', {}).get('_update_hold')
        if hold is not None:
            hold.clear()  # m-3: the recovery pass goes on
            wake = getattr(merge, '__dict__', {}).get('_retention_wake')
            if wake is not None:
                wake.set()
        automatic = self._automatic()
        inventory = self.server.inventory
        live = lambda *threads: [t for t in threads if t is not None and t is not threading.current_thread() and t.is_alive()]
        jobs, cleanup = getattr(merge, 'jobs', None), getattr(merge, 'cleanup', None)
        queue = live(getattr(jobs, '_thread', None), getattr(cleanup, 'thread', None))
        scan = live(getattr(inventory, 'worker', None))
        plan = []
        if before.get('automatic') and automatic is not None:
            # Continues the saved run, which starts the queue again; its start needs no scan and no pausing queue.
            if not before.get('automatic_user_stop'):
                plan.append(('automatic', live(getattr(automatic, 'thread', None)) + queue + scan, automatic.start))
        elif before.get('converting') or before.get('cleanup'):
            plan.append(('conversion', queue + scan, self._resume_queue))
        if before.get('scanning') and not before.get('automatic') and before.get('library'):
            plan.append(('scan', scan, lambda: self._resume_scan(before['library'])))
        for name in ('series_backfill', 'name_write', 'gap_fill'):
            background = getattr(merge, '__dict__', {}).get(name)
            if background is not None:
                plan.append(('lookups', live(getattr(background, 'thread', None)), background.start))
        deadline = time.monotonic() + self.UPDATE_RESUME
        problems = []
        title = before.get('title', '')
        # Judy 0.22.2 6.2: while Cancel waits for the work to start again, the page names what is still to resume.
        with self.lock:
            update['resuming'] = [{'kind': kind, 'title': title if kind == 'conversion' else ''} for kind, _, _ in plan]
        for kind, threads, start in plan:
            if not self._ended(threads, deadline):
                problems.append({'kind': kind, 'cause': 'still_stopping', 'reason': 'it had not stopped after %g s' % self.UPDATE_RESUME})
            else:
                try:
                    start()
                except Exception as error:
                    problems.append({'kind': kind, 'cause': 'refused', 'reason': str(error)[:300] or type(error).__name__})
            with self.lock:
                update['resuming'] = update['resuming'][1:]
        with self.lock:
            update['resuming'] = []
        if problems:
            try:
                print('Books Arranger update %s: not started again: %s' % (result, json.dumps(problems, ensure_ascii=False)), file=sys.stderr, flush=True)
            except Exception:
                pass
        with self.lock:
            self.phase = 'running'
            self.error = ''
            update['outcome'] = {'result': result, 'waiting': [dict(item) for item in update.get('waiting') or []], 'at': time.time(),
                                 'reason': reason, 'resume_problems': problems}
        return update['outcome']

    def _ended(self, threads, deadline):
        """True once every thread has ended; False when the deadline passes first."""
        for thread in threads:
            while thread.is_alive():
                left = deadline - time.monotonic()
                if left <= 0:
                    return False
                thread.join(min(left, self.UPDATE_POLL))
        return True

    def _resume_queue(self):
        resume = self.server.merge.resume
        try:
            resume(recheck=False)
        except TypeError:
            resume()

    def _resume_scan(self, library):
        worker = getattr(self.server.inventory, 'worker', None)
        if worker is not None and worker.is_alive():
            return  # a press started a scan meanwhile: it runs
        self.server.inventory.launch(library, resume=True)
        self.server.active_library = library

    def cancel_update(self):
        """POST /api/desktop/update-cancel: the update stops; everything it stopped starts again. Raises UpdateStarted
        once the engine is ending (too late to cancel)."""
        with self.lock:
            if self.phase in ('pausing', 'forcing') and self.update is not None:
                self.update['cancel'].set()
                thread = self.thread
            elif self.phase in ('updating', 'exiting', 'stopping'):
                raise UpdateStarted('The update has started; Books Arranger is closing to install it')
            else:
                return self._update_answer()
        if thread is not None and thread is not threading.current_thread():
            thread.join(30)
        with self.lock:
            return self._update_answer()

    def stop_now(self, trigger='session_end'):
        """Immediate safe stop (Windows sign-out, shell loss, the shell's stop-now): the book in progress restarts later.
        During a Quit it takes over at once (the Quit's wait ends), unless the Quit's own shutdown has already begun."""
        with self.lock:
            if self.phase in ('stopping', 'exiting') or self.shutting:
                return {'phase': self.phase}
            self.phase = 'stopping'
            self.quitting = True
            self.shutting = True
            if self.requested_at is None:
                self.requested_at = time.time()
        self.server.inventory.stop()
        self._set_closing()
        threading.Thread(target=self._safe_stop, args=(trigger,), name='books-desktop-stop', daemon=True).start()
        return {'phase': 'stopping'}


def handler_class(base, token):
    class DesktopHandler(base):
        def desktop_trusted(self):
            if not self.trusted():
                return False
            if not secrets.compare_digest(self.headers.get('X-Books-Desktop', '').encode('utf-8'), token.encode('ascii')):
                self.fail(403, 'Missing or invalid desktop control token')
                return False
            return True

        def do_GET(self):
            if urlsplit(self.path).path != '/api/desktop/status':
                return super().do_GET()
            if not self.desktop_trusted():
                return
            if urlsplit(self.path).query:
                return self.fail(400, 'Desktop status takes no query parameters')
            self.response(200, self.server.desktop.status())

        def do_POST(self):
            path = urlsplit(self.path).path
            if path not in ('/api/desktop/quit', '/api/desktop/stop-now', '/api/desktop/update', '/api/desktop/update-cancel'):
                return super().do_POST()
            if not self.desktop_trusted():
                return
            self.status_control = True  # Desktop controls also drop the shared status answer (Handler.response).
            try:
                if urlsplit(self.path).query or self.body():
                    raise ValueError('Desktop controls take an empty JSON object')
            except (ValueError, TypeError, UnicodeError, json.JSONDecodeError) as error:
                return self.fail(400, str(error))
            control = self.server.desktop
            if path.endswith('/update-cancel'):
                try:
                    return self.response(200, control.cancel_update())
                except UpdateStarted as error:
                    return self.response(409, {'error': str(error), 'code': 'started'})
            try:
                result=control.prepare_update() if path.endswith('/update') else control.quit() if path.endswith('/quit') else control.stop_now()
            except RuntimeError as error:return self.fail(409,str(error))
            self.response(202,result)

    return DesktopHandler


def watch_shell(control):
    """The shell keeps our standard input open; end of input means it is gone."""
    # Raw descriptor reads: a daemon thread parked inside the buffered stdin reader
    # holds its lock and crashes interpreter shutdown.
    try:
        descriptor = sys.stdin.fileno()
    except (AttributeError, OSError, ValueError):
        return
    try:
        while os.read(descriptor, 4096):
            pass
    except OSError:
        pass
    if control.phase in ('running', 'finishing', 'parking', 'pausing', 'forcing'):
        control.stop_now('shell_pipe_closed')


class ShellLifetime:
    """One pipe reader from bootstrap onward; EOF cannot be missed before ready."""
    def __init__(self):
        self.lost=threading.Event()
        self.lock=threading.Lock()
        self.control=None

    def start(self):
        descriptor=sys.stdin.fileno()  # Missing owned pipe is a bootstrap refusal.
        def read():
            try:
                while os.read(descriptor,4096):pass
            except OSError:pass
            self.lost.set()
            with self.lock:control=self.control
            if control is not None:control.stop_now('shell_pipe_closed')
        threading.Thread(target=read,name='books-desktop-shell',daemon=True).start()

    def attach(self,control):
        with self.lock:
            self.control=control
            closed=self.lost.is_set()
        if closed:control.stop_now('shell_pipe_closed')

    def check(self):
        if self.lost.is_set():raise RuntimeError('The app closed before the data folder check finished.')


def _process_running(pid):
    import ctypes
    from ctypes import wintypes
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel.OpenProcess.restype = wintypes.HANDLE
    kernel.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    kernel.WaitForSingleObject.restype = wintypes.DWORD
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    handle = kernel.OpenProcess(0x00100000 | 0x1000, False, pid)  # SYNCHRONIZE | QUERY_LIMITED_INFORMATION
    if not handle:
        return ctypes.get_last_error() != 87  # only "invalid parameter" proves no such process
    try:
        status=kernel.WaitForSingleObject(handle,0)
        if status==0:return False  # WAIT_OBJECT_0: exact retained process has exited.
        if status==0x102:return True  # WAIT_TIMEOUT: still running.
        raise RuntimeError('Previous app lifetime cannot be verified; ownership record preserved')
    finally:
        kernel.CloseHandle(handle)


def retire_stale_record(database, roots, port, found=None):
    """Preserve one exact, valid dead-owner record under catalog/data ownership.

    Called only by web_server's guarded startup after source exclusion and the
    catalog lease. Unknown records are never adopted, renamed or deleted.
    found (a dict): filled with the retired record's instance and version, the last owner that did not close cleanly
    (Senua's 0.30.0 review, m6: the saved action queue is stale when that was another version's session).
    """
    import hashlib, uuid
    from catalog_owner import ACTIVE_CATALOG
    if ACTIVE_CATALOG.get() != str(Path(database).absolute()):
        raise RuntimeError('Stale owner retirement requires the retained catalog lease')
    from scanner import inside
    from native_io import DirectoryBoundary, VerifiedFile, publish_no_replace
    from source_cleanup import single_stream
    database = Path(database).absolute()
    if any(inside(database, root) for root in roots.values()):
        raise ValueError('Keep the inventory database outside source libraries')
    record = database.parent / 'web-instance.json'
    with DirectoryBoundary(record.anchor, record.parent) as boundary:
        if not record.exists():
            return None
        with VerifiedFile(record, delete=True) as held:
            facts = held.facts()
            if facts['links'] != 1 or facts['size'] > 4096:
                raise RuntimeError('Previous ownership record is not a bounded unique file')
            single_stream(record)
            raw = b''.join(held.chunks())
            try:
                value = json.loads(raw.decode('utf-8'))
            except (ValueError, UnicodeError):
                raise RuntimeError('Unknown ownership record was preserved')
            if (not isinstance(value, dict) or value.get('application') != 'Books Arranger' or
                    type(value.get('pid')) is not int or value['pid'] <= 0 or
                    not isinstance(value.get('instance'), str) or len(value['instance']) != 32 or
                    any(c not in '0123456789abcdef' for c in value['instance']) or
                    not isinstance(value.get('version'), str) or
                    value.get('url') != f'http://127.0.0.1:{port}/'):
                raise RuntimeError('Unknown ownership record was preserved')
            pid = value['pid']
            if pid == os.getpid() or _process_running(pid):
                return None
            identity = [held.info.volume, held.info.index_high, held.info.index_low]
            digest = hashlib.sha256(raw).hexdigest()
        aside = record.with_name('web-instance.stale-' + uuid.uuid4().hex + '.json')
        def exact_generation(observed):
            if observed['identity'] != identity or _process_running(pid):
                raise RuntimeError('Changed or live ownership record was preserved')
            single_stream(record)
        publish_no_replace(record, aside, boundary, expected_sha256=digest,
                           expected_size=len(raw), before_rename=exact_generation)
        print('Previous dead Books Arranger ownership record retained as ' + aside.name, flush=True)
        if found is not None:
            found.update(instance=value['instance'], version=value['version'])
        return aside


def database_argument(argv):
    for index, value in enumerate(argv):
        if value == '--database' and index + 1 < len(argv):
            return argv[index + 1]
        if value.startswith('--database='):
            return value.split('=', 1)[1]
    return None


def main(argv=None):
    argv = sys.argv[1:] if argv is None else list(argv)
    mode=None
    for value in list(argv):
        if value.startswith('--catalog-mode='):
            if mode is not None:raise SystemExit('Duplicate catalog selection mode')
            mode=value.split('=',1)[1];argv.remove(value)
    if mode not in ('existing','new'):raise SystemExit('Desktop catalog requires explicit Existing or New selection')
    token = os.environ.pop(TOKEN_VARIABLE, '')
    if len(token) < 32 or not token.isascii():
        raise SystemExit('Books Arranger desktop backend must be started by the Books Arranger app.')
    # The shell reads our output as UTF-8 whatever the Windows code page is.
    for stream in (sys.stdout, sys.stderr):
        if stream is not None and hasattr(stream, 'reconfigure'):
            stream.reconfigure(encoding='utf-8', errors='backslashreplace')
    database = database_argument(argv)
    if not database:
        raise SystemExit('Books Arranger desktop backend needs --database.')
    lifetime=ShellLifetime()
    lifetime.start()
    from storage_relocation_native import configure_from_environment,configure_work_temp
    configure_work_temp()
    configure_from_environment()
    import web_server

    previous = {}

    def before_start(database, roots, port):
        return retire_stale_record(database, roots, port, found=previous)

    def ready(server):
        server.RequestHandlerClass = handler_class(web_server.Handler, token)
        server.desktop = DesktopControl(server, exit_bound=DesktopControl.EXIT_AFTER)
        # m6: the last owner that did not close cleanly, for the saved queue's stale check (ActionQueue.restore).
        server.previous_owner = dict(previous) if previous else None
        lifetime.attach(server.desktop)

    def startup_guard(database, roots, port):
        from desktop_catalog import inspect_folder
        inspect_folder(Path(database).parent,mode,roots,(Path(__file__).resolve().parent,))
    from storage_relocation_native import current
    from storage_admission_progress import Admission
    from contextlib import nullcontext
    def progress(value):
        print('BOOKS_STORAGE_ADMISSION '+json.dumps(value,separators=(',',':')),flush=True)
    # This same owned engine keeps the admitted native handles through normal
    # operation. No preliminary process repeats the full fence/member scan.
    with Admission(progress,cancelled=lifetime.lost.is_set) if current() is not None else nullcontext() as admission:
        web_server.main(argv, ready=ready, before_start=before_start,
                        startup_guard=startup_guard,create_data=mode=='new',admission=admission,before_mutation=lifetime.check)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
