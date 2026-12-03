"""Tiny exact native recovery fixtures; controlled clocks, no production paths."""
import contextlib,json,sqlite3,sys,threading,time,unittest
from datetime import timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock,patch
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import test_storage_cleanup as fixture
from recovery_retention import RecoveryRetention,moment
from scanner import connect
from native_io import BoundaryError,VerifiedFile
from merge_service import MergeService

class RecoveryTests(unittest.TestCase):
    setUp=fixture.RetentionTests.setUp
    tearDown=fixture.RetentionTests.tearDown
    retire=fixture.RetentionTests.retire
    def ready(self):
        self.retire();self.storage.run(self.job_id)
        self.retention=RecoveryRetention(self.storage)
        self.initial=self.retention.status(self.job_id)
        self.now=moment(self.initial['completed_at']);self.retention.clock=lambda:self.now
        return self.initial
    def test_no_24h_window_purge_at_once_and_rerun_is_a_no_op(self):
        # v0.16.8 (Sergei, 2026-10-18): due as soon as the output is verified; the purge verifies it in full.
        first=self.ready();self.assertEqual(first['count'],2);self.assertEqual(first['bytes'],4096)
        self.assertEqual(self.storage.status()[0]['state'],'completed');self.assertEqual(list(self.stage.iterdir()),[])
        self.assertEqual(first['expires_at'],first['completed_at']);self.assertEqual(self.retention.due(),[self.job_id])
        done=self.retention.purge(self.job_id);self.assertEqual(done['state'],'deleted');self.assertEqual(done['bytes'],0);self.assertEqual(done['actor'],'automatic')
        self.assertFalse((self.source.root/self.cleanup_id).exists(),'the emptied set folder is removed')
        with patch.object(self.storage,'protected_output',side_effect=AssertionError('a closed set is never re-verified')):
            again=RecoveryRetention(self.storage,clock=lambda:self.now);self.assertEqual(again.purge(self.job_id)['state'],'deleted')
        self.assertEqual(again.due(),[],'nothing left to purge');self.assertTrue(Path(self.output['final_path']).exists())
    def test_legacy_24h_deadline_is_purged_too(self):
        self.ready()
        with connect(self.db) as db:
            completed=db.execute('SELECT completed_at FROM recovery_retention WHERE job_id=?',(self.job_id,)).fetchone()[0]
            db.execute('UPDATE recovery_retention SET expires_at=? WHERE job_id=?',((moment(completed)+timedelta(hours=24)).isoformat(),self.job_id))
        self.assertEqual(self.retention.due(),[self.job_id],'a set still inside its old 24 h window is due')
        self.assertEqual(self.retention.purge(self.job_id)['state'],'deleted')
    def test_manual_scope_and_foreign_identity_are_preserved(self):
        first=self.ready();scope={k:first[k] for k in ('token','count','bytes')}
        with self.assertRaisesRegex(ValueError,'changed'):self.retention.purge(self.job_id,'manual',dict(scope,bytes=0))
        backup=next((self.source.root/self.cleanup_id).iterdir());raw=backup.read_bytes();backup.unlink();backup.write_bytes(raw)
        with self.assertRaises(BoundaryError):self.retention.purge(self.job_id,'manual')
        self.assertEqual(backup.read_bytes(),raw)
    def test_unknown_content_and_changed_output_block_before_deletion(self):
        first=self.ready();extra=self.source.root/self.cleanup_id/'foreign.txt';extra.write_text('preserve')
        with self.assertRaisesRegex(BoundaryError,'Unknown recovery'):self.retention.purge(self.job_id,'manual')
        self.assertEqual(self.retention.status(self.job_id)['count'],2);self.assertTrue(extra.exists())
    def test_changed_output_and_incomplete_retirement_preserve(self):
        self.ready();Path(self.output['final_path']).write_bytes(b'changed')
        with self.assertRaisesRegex(BoundaryError,'output bytes'):self.retention.purge(self.job_id,'manual')
        self.assertEqual(self.retention.status(self.job_id)['count'],2)
    def test_crash_reconciles_exact_intent_and_unknown_absence_does_not(self):
        self.ready();real=self.storage._file_state;hit=[]
        class Crash(BaseException):pass
        def crash(path,state):
            if state=='disposition_set' and not hit:hit.append(path);raise Crash()
            real(path,state)
        with patch.object(self.storage,'_file_state',side_effect=crash):
            with self.assertRaises(Crash):self.retention.purge(self.job_id,'manual')
        self.assertEqual(self.retention.due(),[self.job_id]);done=self.retention.purge(self.job_id)
        self.assertEqual(done['state'],'deleted');self.assertEqual(done['actor'],'manual')
        with connect(self.db) as db:self.assertEqual(db.execute('SELECT state FROM storage_cleanup_files WHERE path=?',(str(hit[0]),)).fetchone()[0],'absent_after_intent')
    def test_cooperative_shutdown_resumes_partial_exact_purge(self):
        self.ready();calls=[];copies=list((self.source.root/self.cleanup_id).iterdir());self.assertEqual(len(copies),2)
        def stop():
            # Closing arrives between the two deletions (the purge checks the guard before each file).
            if not calls and sum(path.exists() for path in copies)==1:calls.append(1);raise InterruptedError('closing')
        self.retention.guard=stop
        with self.assertRaises(InterruptedError):self.retention.purge(self.job_id,'manual')
        self.assertEqual(calls,[1],'positive control: the purge stopped mid-set');self.assertEqual(self.retention.due(),[self.job_id]);self.assertEqual(self.retention.status(self.job_id)['count'],1)
        self.retention.guard=lambda:None
        self.assertEqual(self.retention.purge(self.job_id)['state'],'deleted')
    def test_already_missing_copy_is_recorded_not_an_error(self):
        self.ready();path=next((self.source.root/self.cleanup_id).iterdir());path.unlink()
        done=self.retention.purge(self.job_id)
        self.assertEqual((done['state'],done['reason'],done['removed'],done['total']),('deleted','',2,2))
        with connect(self.db) as db:
            receipt=db.execute('SELECT state FROM storage_cleanup_files WHERE path=?',(str(path),)).fetchone()[0]
            states=[r[0] for r in db.execute("SELECT state FROM recovery_retention")]
        self.assertEqual(receipt,'absent_after_intent');self.assertEqual(states,['deleted'],'no held or attention row')
        self.assertEqual(self.retention.purge(self.job_id)['state'],'deleted','a rerun never errors on the missing file')
    def test_uncertain_legacy_age_preserve(self):
        self.ready()
        with connect(self.db) as db:
            db.execute('DELETE FROM recovery_retention');db.execute('DELETE FROM recovery_completion')
        legacy=RecoveryRetention(self.storage);self.assertEqual(legacy.due(),[]);self.assertFalse(legacy.status(self.job_id)['eligible'])
    def test_incomplete_source_retirement_blocks_all_copies(self):
        self.ready()
        with connect(self.db) as db:db.execute("UPDATE cleanup_members SET state='removal_intended' WHERE cleanup_id=?",(self.cleanup_id,))
        with self.assertRaisesRegex(BoundaryError,'correspondence'):self.retention.purge(self.job_id,'manual')
        self.assertEqual(self.retention.status(self.job_id)['count'],2)
    def test_mutable_completion_status_cannot_reset_deadline(self):
        first=self.ready()
        with connect(self.db) as db:db.execute("UPDATE source_cleanup SET updated='2099-01-01T00:00:00+00:00' WHERE id=?",(self.cleanup_id,))
        again=RecoveryRetention(self.storage);self.assertEqual(again.status(self.job_id)['expires_at'],first['expires_at'])
    def test_manual_success_before_expiry(self):
        first=self.ready();done=self.retention.purge(self.job_id,'manual',{k:first[k] for k in ('token','count','bytes')})
        self.assertEqual(done['state'],'deleted');self.assertEqual(done['actor'],'manual')

class KeptFilesTests(unittest.TestCase):
    """Senua v0.16.8 F1 and F2 on real fixtures: a purge that keeps a set because the audiobook is missing or not
    verified shows as "Audiobook problem", and Keep files is permanent: no later automatic purge deletes the set,
    even once the audiobook verifies again. Only Sergei's own Delete recovery copies removes it."""
    setUp=fixture.RetentionTests.setUp
    tearDown=fixture.RetentionTests.tearDown
    retire=fixture.RetentionTests.retire
    ready=RecoveryTests.ready
    def merge(self):
        s=MergeService.__new__(MergeService);s.recovery=self.retention;s._post_current=None;s.jobs=self.queue
        s.inventory=SimpleNamespace(worker=None,database=self.db);s.invalidate_status=Mock()
        s._retention_stop=threading.Event();s._retention_thread=None
        return s
    def held(self,damage):
        self.ready();s=self.merge();final=Path(self.output['final_path']);raw=final.read_bytes();damage(final)
        s._purge_recovery_now(self.job_id)
        return s,final,raw
    def test_missing_audiobook_shows_as_audiobook_problem(self):
        s,final,raw=self.held(lambda final:final.unlink())
        row=self.retention._rows('SELECT state,reason FROM recovery_retention WHERE job_id=?',(self.job_id,))[0]
        self.assertEqual(row['state'],'needs_attention');self.assertTrue(row['reason'].startswith('Audiobook missing: '),row['reason'])
        kept=s.kept_files()[self.job_id];self.assertEqual((kept['group'],kept['cause']),('audiobook','missing'))
        self.assertEqual(kept['keep'],{'allowed':True,'reason':''});self.assertEqual(self.retention.status(self.job_id)['count'],2,'nothing deleted')
    def test_unverified_audiobook_shows_as_audiobook_problem(self):
        s,final,raw=self.held(lambda final:final.write_bytes(b'changed'))
        kept=s.kept_files()[self.job_id];self.assertEqual((kept['group'],kept['cause']),('audiobook','unverified'))
        self.assertEqual(self.retention.status(self.job_id)['count'],2)
    def test_keep_files_no_longer_keeps_recovery_copies_0_31_1(self):
        # Sergei 2026-11-24: once a book is delivered and approved the app keeps no recovery copies; that overrides the
        # 2026-10-18 "Keep files is permanent". A kept book's copies go through the same verified purge as any other's.
        s,final,raw=self.held(lambda final:final.rename(final.with_suffix('.away')))
        self.assertEqual(s.keep_files('Audiobooks',self.candidate,1,self.job_id),{'job_id':self.job_id,'kept':True})
        self.assertEqual(self.retention.status(self.job_id)['count'],2,'positive control: two copies held')
        with self.assertRaises(Exception):self.retention.purge(self.job_id,'automatic')
        self.assertEqual(self.retention.status(self.job_id)['count'],2,'while the audiobook does not verify, nothing goes')
        final.with_suffix('.away').rename(final);self.assertEqual(final.read_bytes(),raw,'the audiobook is back and verifies again')
        self.assertEqual(self.retention.due(),[self.job_id],'a kept book is due')
        self.assertEqual(self.retention.purge(self.job_id,'automatic')['state'],'deleted')
        self.assertFalse((self.source.root/self.cleanup_id).exists())
        self.assertTrue(self.retention.kept(self.job_id),'the Keep files record itself stays (it still keeps originals)')

class TemporaryCleanupTests(unittest.TestCase):
    """v0.16.11 "Storm of the Century": a finished book whose temporary-file cleanup has no record (it read
    "pending" with no reason, and nothing tried again while the queue ran) is finished by the retention
    sweep, once per run; a failure shows its reason. Real fixtures: ledger, source cleanup, staging files."""
    setUp=fixture.RetentionTests.setUp
    tearDown=fixture.RetentionTests.tearDown
    retire=fixture.RetentionTests.retire
    def merge(self):
        s=MergeService.__new__(MergeService);s.storage_cleanup=self.storage;s.cleanup=self.source;s.jobs=self.queue
        s.recovery=RecoveryRetention(self.storage);s.inventory=SimpleNamespace(worker=None,database=self.db)
        s.operation_lock=threading.RLock();s._purge_tried=set();s._retention_stop=threading.Event();s._post_current=None
        s.working=SimpleNamespace(schedule_published=lambda job_id:None,discharge_published=lambda *a,**k:None)
        return s
    def temporary(self):status=self.source.status(self.job_id);return status['temporary_cleanup'],status['reason']
    interrupted_reason='Temporary cleanup interrupted; remaining copies retained'
    def interrupt_temporary_cleanup(self, *, after_removal=True):
        self.retire()
        recovery=RecoveryRetention(self.storage).purge(self.job_id)
        self.assertEqual(recovery['state'],'deleted')
        write=self.storage._set
        def stop_before_completion(job_id,output_hash,state,reason=''):
            if state=='completed':raise InterruptedError(self.interrupted_reason)
            return write(job_id,output_hash,state,reason)
        hook=(patch.object(self.storage,'_set',side_effect=stop_before_completion) if after_removal else
              patch.object(self.storage,'_dispose',side_effect=InterruptedError(self.interrupted_reason)))
        with hook,self.assertRaisesRegex(InterruptedError,self.interrupted_reason):
            self.storage.run(self.job_id)
        self.assertEqual(self.temporary(),('needs_attention',self.interrupted_reason))
        self.assertEqual(self.storage.status()[0]['output_hash'],self.output['sha256'])

    def test_interruption_after_last_removal_is_reconciled_by_next_sweep(self):
        self.interrupt_temporary_cleanup()
        with connect(self.db) as db:
            receipts=db.execute("SELECT path,state FROM storage_cleanup_files WHERE job_id=? AND kind='staging'",(self.job_id,)).fetchall()
        self.assertEqual(len(receipts),len(self.output['validation']['staging_artifacts']['files']))
        self.assertTrue(all(row['state']=='removed' and not Path(row['path']).exists() for row in receipts))
        with self.assertRaisesRegex(BoundaryError,'temporary-copy cleanup must complete'):
            self.storage.run_folders(self.job_id)
        self.merge()._finish_temporary_cleanups()
        self.assertEqual(self.temporary(),('completed',''))
        self.assertEqual(self.storage.folder_status(self.job_id)['state'],'completed')

    def test_unverifiable_remaining_file_is_preserved_with_specific_reason(self):
        self.interrupt_temporary_cleanup()
        path=self.stage/'checked.m4b'
        path.write_bytes(b'unverifiable replacement')
        service=self.merge()
        service._finish_temporary_cleanups()
        service._finish_temporary_cleanups()
        self.assertEqual(path.read_bytes(),b'unverifiable replacement')
        state,reason=self.temporary()
        self.assertEqual(state,'needs_attention')
        self.assertIn('replacement',reason.lower())
        self.assertIsNone(self.storage.folder_status(self.job_id))

    def test_verified_remaining_files_are_preserved_on_repeated_sweeps(self):
        self.interrupt_temporary_cleanup(after_removal=False)
        remaining={path:path.read_bytes() for path in self.stage.iterdir()}
        self.assertTrue(remaining)
        for _ in range(2):self.merge()._finish_temporary_cleanups()
        self.assertEqual({path:path.read_bytes() for path in self.stage.iterdir()},remaining)
        state,reason=self.temporary()
        self.assertEqual(state,'needs_attention')
        self.assertIn('still present',reason)

    def test_interrupted_cleanup_records_failed_output_verification(self):
        self.interrupt_temporary_cleanup()
        Path(self.output['final_path']).write_bytes(b'changed')
        self.merge()._finish_temporary_cleanups()
        state,reason=self.temporary()
        self.assertEqual(state,'needs_attention')
        self.assertIn('output bytes changed',reason)
        self.assertEqual(self.storage.status()[0]['output_hash'],self.output['sha256'])
        self.assertIsNone(self.storage.folder_status(self.job_id))

    def test_absent_staging_file_with_wrong_receipt_keeps_attention(self):
        self.interrupt_temporary_cleanup()
        path=self.stage/'checked.m4b'
        self.assertFalse(path.exists())
        with connect(self.db) as db:
            db.execute('UPDATE storage_cleanup_files SET size=size+1 WHERE path=?',(str(path),))
        self.merge()._finish_temporary_cleanups()
        state,reason=self.temporary()
        self.assertEqual(state,'needs_attention')
        self.assertIn('receipt differs from approved bytes',reason)
        self.assertIsNone(self.storage.folder_status(self.job_id))

    def test_absent_staging_directory_is_checked_against_removal_receipts(self):
        self.interrupt_temporary_cleanup()
        self.stage.rmdir()
        (self.job/'ownership.json').unlink()
        self.job.rmdir()
        self.stage_root.rmdir()
        self.merge()._finish_temporary_cleanups()
        self.assertEqual(self.temporary(),('completed',''))

    def test_a_cleanup_without_a_record_is_finished_by_the_sweep_once(self):
        self.retire();s=self.merge()
        self.assertEqual((self.temporary(),self.storage.status()),(('pending',''),[]),'the live shape');self.assertTrue(any(self.stage.iterdir()))
        s._post_jobs={self.job_id};s._finish_temporary_cleanups()
        self.assertEqual(self.temporary(),('pending',''),'never while the worker is still finishing that book')
        s._post_jobs=set();s._finish_temporary_cleanups()
        self.assertEqual(self.temporary()[0],'completed');self.assertEqual(list(self.stage.iterdir()),[]);self.assertTrue(Path(self.output['final_path']).exists())
        with patch.object(MergeService,'_prune_completed',side_effect=AssertionError('a finished cleanup is never run again')):
            s._finish_temporary_cleanups();self.merge()._finish_temporary_cleanups()
    def test_a_failure_shows_its_reason_and_the_next_run_finishes_it(self):
        self.retire();s=self.merge()
        with patch.object(MergeService,'_prune_completed',side_effect=ValueError('Catalog read failed')):
            s._finish_temporary_cleanups();s._finish_temporary_cleanups()
        self.assertEqual(self.temporary(),('needs_attention','Catalog read failed'))
        self.assertIn('Catalog read failed',self.source.status(self.job_id)['status'])
        self.merge()._finish_temporary_cleanups()  # the next app run tries once more
        self.assertEqual(self.temporary()[0],'completed')
    def test_an_error_after_a_book_is_recorded_not_lost(self):
        self.retire();s=self.merge();s._prune_working=lambda job_id:None
        s.jobs=SimpleNamespace(status=lambda:{'jobs':[{'job_id':self.job_id,'manifest':{'cleanup_policy':{'enabled':False}}}]})
        with patch.object(MergeService,'_prune_completed',side_effect=sqlite3.OperationalError('database is locked')):s._after_completed(self.job_id)
        self.assertEqual(self.temporary(),('needs_attention','database is locked'));self.assertEqual(s._post_jobs,set())
        s.jobs=self.queue;s._finish_temporary_cleanups()  # a busy catalog is tried again by the sweep
        self.assertEqual(self.temporary()[0],'completed')

class AdmissionTests(unittest.TestCase):
    def setUp(self):
        self.service=MergeService.__new__(MergeService);s=self.service
        s.operation_lock=threading.RLock();s.inventory=SimpleNamespace(worker=None);s._retention_stop=threading.Event();s._retention_wake=threading.Event();s._manual_recovery=None;s._post_current=None
        s.jobs=SimpleNamespace(_thread=None,status=lambda:{'jobs':[]},start_published_check=Mock());s.cleanup=SimpleNamespace(thread=None,current=None,_rows=lambda *a:[]);s.working=SimpleNamespace(reconcile=lambda **kwargs:None,schedule_published=lambda job_id:None);s.storage_cleanup=None
        s.recovery=SimpleNamespace(status=lambda id:{'eligible':True,'token':'a'*64,'count':2,'bytes':4096,'reason':''})
    def test_manual_duplicate_stale_and_busy_no_action(self):
        s=self.service
        with self.assertRaisesRegex(ValueError,'changed'):s.delete_recovery('job','b'*64,2,4096)
        s.jobs.status=lambda:{'jobs':[{'state':'pending'}]}
        self.assertEqual(s.delete_recovery('job','a'*64,2,4096),{'started':True,'job_id':'job'})  # v0.16.8: queued books no longer hold it
        # Ruling 35 (the rest of it, ruling 37): pressed again it answers its place, never a second deletion or a refusal.
        self.assertEqual(s.delete_recovery('job','a'*64,2,4096),{'started':False,'queued':True,'job_id':'job','waits':'start'})
        self.assertEqual(s.cancel_recovery('job'),{'cancelled':True});self.assertIsNone(s.cancel_recovery('job'))
        # A source cleanup removing originals: queued behind it ("Wait for source cleanup to finish" was the refusal).
        s.cleanup.current='busy-cleanup'
        self.assertEqual(s.delete_recovery('job','a'*64,2,4096),{'started':False,'queued':True,'job_id':'job','waits':'cleanup'})
        status=s.recovery_status('job');self.assertEqual((status['eligible'],status['queued'],status['waits']),(True,True,'cleanup'))
        # Another book's deletion waits behind it; a scan is the same as a cleanup.
        s.cleanup.current=None;s.inventory.worker=SimpleNamespace(is_alive=lambda:True)
        self.assertEqual(s.delete_recovery('other','a'*64,2,4096),{'started':False,'queued':True,'job_id':'other','waits':'scan'})
        s.inventory.worker=None
        self.assertEqual(s.recovery_status('other')['waits'],'deletion')
        self.assertEqual([item[0] for item in s._manual_queue()],['job','other'])
        # The real refusals stay: closing and an update; nothing is queued then.
        s._retention_stop.set()
        with self.assertRaisesRegex(ValueError,'closing'):s.delete_recovery('third','a'*64,2,4096)
        s._idle_cache=None;self.assertEqual(s.recovery_status('third')['eligible'],False)  # the shown answer is kept 1 s
        self.assertEqual(len(s._manual_queue()),2)

    def test_the_worker_makes_the_queued_deletions_in_order_and_a_cancelled_one_never(self):
        s=self.service;purged=[];s._retention_thread=None;s.jobs.close=Mock();s.cleanup.close=Mock()
        s.recovery.due=lambda:[];s.recovery.purge=lambda id,actor,confirmation:purged.append((id,actor));s.recovery._set=Mock()
        s.inventory.worker=SimpleNamespace(is_alive=lambda:True)  # a scan runs: both are queued
        for job in ('first','second','third'):s.delete_recovery(job,'a'*64,2,4096)
        s.cancel_recovery('second')
        @contextlib.contextmanager
        def admission():
            if s.inventory.worker is not None:raise ValueError('busy')  # the server's admission refuses during a scan
            yield
        s.start_retention(admission)
        time.sleep(.3);self.assertEqual(purged,[],'nothing is deleted while the scan runs')
        s.inventory.worker=None;s._retention_wake.set()
        deadline=time.monotonic()+10
        while len(purged)<2 and time.monotonic()<deadline:time.sleep(.05)
        s.close()
        self.assertEqual(purged,[('first','manual'),('third','manual')])
        self.assertEqual(s._manual_queue(),[])

    def test_idle_startup_worker_and_shutdown_and_scan_admission(self):
        s=self.service;called=threading.Event();s._retention_thread=None;s.jobs.close=Mock();s.cleanup.close=Mock()
        s.recovery.due=lambda:['owned'];s.recovery.purge=lambda *a:called.set();s.recovery._set=Mock()
        entries=[]
        @contextlib.contextmanager
        def admission():
            entries.append('admitted');yield
        s.start_retention(admission);self.assertTrue(called.wait(2));s.close();self.assertFalse(s._retention_thread.is_alive());self.assertEqual(entries,['admitted'])
        from web_server import BrowserServer
        server=BrowserServer.__new__(BrowserServer);server.control_condition=threading.Condition();server.closing=False;server.merge_admissions=0;server.recovery_operations=0;server.scan_active=lambda:False
        with server.recovery_admission():self.assertEqual(server.merge_admissions,1)
        self.assertEqual(server.merge_admissions,0);server.scan_active=lambda:True
        with self.assertRaises(ValueError):
            with server.recovery_admission():self.fail('Busy scan admitted')


class PublishedBooksKeepNoCopiesTests(unittest.TestCase):
    """0.31.1 (Sergei 2026-11-24): once a book is delivered to Sorted and approved, the app keeps no recovery copies of it.
    A published book's copies go once its output is confirmed (the existing purge, which verifies it in full first); a
    finished book removed from the records because it is gone (finished_removal) has no output to confirm, and its copies
    go on every other proof of the purge. Nothing goes for a book whose output does not answer, or whose originals are not
    retired. The sweep takes a few sets per pass, never a whole backlog at once after loading."""
    setUp=fixture.RetentionTests.setUp
    tearDown=fixture.RetentionTests.tearDown
    retire=fixture.RetentionTests.retire
    ready=RecoveryTests.ready
    def copies(self):
        folder=self.source.root/self.cleanup_id
        return sorted(path.name for path in folder.iterdir()) if folder.exists() else []
    def remove(self):
        import finished_removal
        with connect(self.db) as db:
            db.execute('BEGIN IMMEDIATE')
            output=json.loads(db.execute('SELECT output FROM audio_jobs WHERE job_id=?',(self.job_id,)).fetchone()[0])
            self.assertTrue(finished_removal.remove(db,self.job_id,output,self.output['final_path'],{'missing':True}))
    def test_a_published_book_with_copies_has_them_released_once_its_output_is_confirmed(self):
        self.ready();self.assertEqual(len(self.copies()),2,'positive control: two copies held')
        self.assertEqual(self.retention.purge(self.job_id)['state'],'deleted');self.assertEqual(self.copies(),[])
        self.assertTrue(Path(self.output['final_path']).exists(),'the delivered book is never touched')
    def test_an_output_that_does_not_answer_releases_nothing(self):
        self.ready();final=Path(self.output['final_path']);away=final.with_suffix('.offline');final.rename(away)
        with self.assertRaises(Exception):self.retention.purge(self.job_id)
        self.assertEqual(len(self.copies()),2,'kept: the output could not be confirmed')
    def test_a_book_whose_originals_are_not_retired_keeps_its_copies(self):
        self.ready()
        with connect(self.db) as db:db.execute("UPDATE source_cleanup SET state='removing' WHERE id=?",(self.cleanup_id,))
        with self.assertRaises(Exception):self.retention.purge(self.job_id)
        self.assertEqual(len(self.copies()),2)
    def test_a_removed_books_copies_are_released_without_its_output(self):
        self.ready();Path(self.output['final_path']).unlink()  # Sergei deleted the book
        with self.assertRaises(Exception):self.retention.purge(self.job_id)
        self.assertEqual(len(self.copies()),2,'positive control: not removed, nothing goes')
        self.remove()
        self.assertEqual(self.retention.purge(self.job_id)['state'],'deleted');self.assertEqual(self.copies(),[])
    def test_a_removed_book_keeps_every_other_proof_of_the_purge(self):
        self.ready();Path(self.output['final_path']).unlink();self.remove()
        extra=self.source.root/self.cleanup_id/'foreign.txt';extra.write_text('preserve')
        with self.assertRaisesRegex(BoundaryError,'Unknown recovery'):self.retention.purge(self.job_id)
        self.assertTrue(extra.exists());self.assertEqual(len(self.copies()),3)
        extra.unlink();backup=next(p for p in (self.source.root/self.cleanup_id).iterdir());raw=backup.read_bytes();backup.write_bytes(b'x'*len(raw))
        with self.assertRaises(Exception):self.retention.purge(self.job_id)
        self.assertEqual(backup.read_bytes(),b'x'*len(raw),"a copy that is not the original's content is kept")
    def unfinished(self):
        """The source cleanup stopped before it finished: held, one original still in place (its copy only verified)."""
        self.ready()
        members=self.retention._rows('SELECT * FROM cleanup_members WHERE cleanup_id=?',(self.cleanup_id,))
        first=members[0];backup=Path(first['backup']);original=Path(first['path'])
        original.write_bytes(backup.read_bytes())  # as if never removed
        with connect(self.db) as db:
            db.execute("UPDATE source_cleanup SET state='needs_attention',reason='Held before it finished' WHERE id=?",(self.cleanup_id,))
            db.execute("UPDATE cleanup_members SET state='backup_verified' WHERE cleanup_id=? AND path=?",(self.cleanup_id,first['path']))
            db.execute("DELETE FROM recovery_retention WHERE job_id=?",(self.job_id,))
        return original,original.read_bytes()
    def test_a_removed_books_copies_go_even_when_its_source_cleanup_never_finished(self):
        original,raw=self.unfinished()
        with self.assertRaisesRegex(BoundaryError,'Only a removed finished book'):self.retention.release_unfinished(self.job_id)
        self.assertEqual(len(self.copies()),2,'positive control: not removed, nothing goes')
        Path(self.output['final_path']).unlink();self.remove()
        self.assertEqual(self.retention.release_unfinished(self.job_id),2)
        self.assertEqual(self.copies(),[]);self.assertFalse((self.source.root/self.cleanup_id).exists())
        self.assertEqual(original.read_bytes(),raw,'an original still in the library stays where it is')
    def test_an_unfinished_cleanup_with_an_intent_or_unknown_content_keeps_its_copies(self):
        original,raw=self.unfinished();Path(self.output['final_path']).unlink();self.remove()
        extra=self.source.root/self.cleanup_id/'foreign.txt';extra.write_text('preserve')
        with self.assertRaisesRegex(BoundaryError,'Unknown recovery'):self.retention.release_unfinished(self.job_id)
        extra.unlink()
        with connect(self.db) as db:db.execute("UPDATE cleanup_members SET state='removal_intended' WHERE cleanup_id=? AND path=?",(self.cleanup_id,str(original)))
        with self.assertRaisesRegex(BoundaryError,'in progress'):self.retention.release_unfinished(self.job_id)
        self.assertEqual(len(self.copies()),2);self.assertEqual(original.read_bytes(),raw)
    def test_the_sweep_releases_a_removed_books_leftovers_once(self):
        import merge_service,threading as threads
        s=MergeService.__new__(MergeService);calls=[]
        s.inventory=SimpleNamespace(database=self.db);s.operation_lock=threads.RLock();s.storage_cleanup='storage'
        s.working=SimpleNamespace(discharge_removed=lambda job_id,storage:calls.append(('working',job_id)) or 1)
        s.recovery=SimpleNamespace(release_unfinished=lambda job_id:calls.append(('recovery',job_id)) or 2)
        with patch('sys.stderr'):
            s._release_removed_leftovers()
            self.assertEqual(calls,[],'nothing is removed: nothing to release')
            self.ready()
            with connect(self.db) as db:db.execute("UPDATE source_cleanup SET state='needs_attention' WHERE id=?",(self.cleanup_id,))
            Path(self.output['final_path']).unlink();self.remove()
            s._release_removed_leftovers();s._release_removed_leftovers()
        self.assertEqual(calls,[('recovery',self.job_id)],'its unfinished cleanup\'s copies, once per run')
    def test_the_sweep_leaves_a_retained_runs_removed_book_alone(self):
        # Senua m4 (the Brief's 0.30.0 item A): a retained run's job keeps its leftovers; the sweep never asks.
        import threading as threads
        s=MergeService.__new__(MergeService);calls=[]
        s.inventory=SimpleNamespace(database=self.db);s.operation_lock=threads.RLock();s.storage_cleanup='storage'
        s.working=SimpleNamespace(discharge_removed=lambda job_id,storage:calls.append(('working',job_id)) or 1)
        s.recovery=SimpleNamespace(release_unfinished=lambda job_id:calls.append(('recovery',job_id)) or 2)
        s._retained_cleanup_job=lambda job_id:job_id==self.job_id
        self.ready()
        with connect(self.db) as db:db.execute("UPDATE source_cleanup SET state='needs_attention' WHERE id=?",(self.cleanup_id,))
        Path(self.output['final_path']).unlink();self.remove()
        with patch('sys.stderr'):s._release_removed_leftovers()
        self.assertEqual(calls,[])
        s._retained_cleanup_job=lambda job_id:False
        with patch('sys.stderr'):s._release_removed_leftovers()
        self.assertEqual(calls,[('recovery',self.job_id)],'positive control: released once not retained')
    def test_the_sweep_leaves_a_retained_runs_changed_original_copies_alone(self):
        import threading as threads
        s=MergeService.__new__(MergeService);calls=[]
        s.inventory=SimpleNamespace(database=self.db);s.operation_lock=threads.RLock()
        s.recovery=SimpleNamespace(storage=self.storage,release_changed=lambda job_id:calls.append(job_id) or 2)
        s._retained_cleanup_job=lambda job_id:True
        self.changed()
        with patch('sys.stderr'):s._release_changed_copies()
        self.assertEqual(calls,[])
        s._retained_cleanup_job=lambda job_id:False
        with patch('sys.stderr'):s._release_changed_copies()
        self.assertEqual(calls,[self.job_id],'positive control')
    def changed(self,kept=False):
        """A published book's source cleanup held because an original changed since it was checked: one original back in
        place with other bytes (its copy only verified), the other already removed (its copy the only one)."""
        self.ready()
        members=self.retention._rows('SELECT * FROM cleanup_members WHERE cleanup_id=? ORDER BY path',(self.cleanup_id,))
        first=members[0];original=Path(first['path']);original.write_bytes(b'changed by Sergei'+Path(first['backup']).read_bytes()[17:])
        from recovery_retention import RecoveryRetention
        with connect(self.db) as db:
            db.execute("UPDATE source_cleanup SET state='needs_attention',reason=? WHERE id=?",(RecoveryRetention.CHANGED_HOLD,self.cleanup_id))
            db.execute("UPDATE cleanup_members SET state='backup_verified' WHERE cleanup_id=? AND path=?",(self.cleanup_id,first['path']))
            db.execute('DELETE FROM recovery_retention WHERE job_id=?',(self.job_id,))  # a held cleanup has no retention set
            if kept:
                db.execute('CREATE TABLE IF NOT EXISTS kept_files(job_id TEXT PRIMARY KEY,kept_at TEXT NOT NULL)')
                db.execute('INSERT INTO kept_files VALUES(?,?)',(self.job_id,'2026-10-18T00:00:00+00:00'))
        return original,original.read_bytes()
    def test_a_changed_original_cleanup_releases_its_copies_once_the_audiobook_verifies(self):
        # Sergei 2026-11-24: no recovery copies for a published book, also under "Original changed since checked", also a
        # copy that is the only one of an original the cleanup already removed (he accepted that). Keep files does not stop it.
        original,raw=self.changed(kept=True)
        self.assertEqual(len(self.copies()),2,'positive control: two copies held')
        self.assertEqual(self.retention.release_changed(self.job_id),2)
        self.assertEqual(self.copies(),[]);self.assertEqual(original.read_bytes(),raw,'the changed original is Sergei\'s and stays')
        self.assertTrue(Path(self.output['final_path']).exists(),'the delivered book is never touched')
        row=self.retention._rows('SELECT state,reason FROM source_cleanup WHERE id=?',(self.cleanup_id,))[0]
        self.assertEqual((row['state'],row['reason']),('needs_attention','Original bytes differ from reviewed sources'),'the hold, and its Needs attention entry, stay')
    def test_a_changed_original_cleanup_keeps_its_copies_while_the_audiobook_does_not_verify(self):
        original,raw=self.changed();final=Path(self.output['final_path']);final.rename(final.with_suffix('.offline'))
        with self.assertRaises(Exception):self.retention.release_changed(self.job_id)
        self.assertEqual(len(self.copies()),2)
    def test_a_changed_original_cleanup_keeps_its_copies_on_unknown_content_or_another_hold(self):
        original,raw=self.changed()
        extra=self.source.root/self.cleanup_id/'foreign.txt';extra.write_text('preserve')
        with self.assertRaisesRegex(BoundaryError,'Unknown recovery'):self.retention.release_changed(self.job_id)
        extra.unlink()
        with connect(self.db) as db:db.execute("UPDATE source_cleanup SET reason='Download marker native identity differs' WHERE id=?",(self.cleanup_id,))
        with self.assertRaisesRegex(BoundaryError,'Only a cleanup held because an original changed'):self.retention.release_changed(self.job_id)
        self.assertEqual(len(self.copies()),2);self.assertEqual(original.read_bytes(),raw)
    def test_after_the_release_the_panel_says_deleted_automatically_and_the_entry_leaves_by_itself(self):
        # Judy's stuck-load spec, 9.3; Sergei 2026-11-24 (9.4: yes): the Recovery copies panel says "deleted automatically",
        # and the row leaves Needs attention by itself, exactly as if kept.
        self.changed();s=KeptFilesTests.merge(self)
        self.assertEqual(s.kept_files()[self.job_id]['group'],'changed','positive control: listed while its copies exist')
        self.retention.release_changed(self.job_id)
        status=self.retention.status(self.job_id)
        self.assertEqual((status['state'],status['actor'],status['count']),('deleted','automatic',0))
        self.assertNotIn(self.job_id,s.kept_files(),'leaves by itself, as if kept')
    def test_the_sweep_releases_changed_original_copies_once_per_run(self):
        import threading as threads
        s=MergeService.__new__(MergeService);calls=[]
        s.inventory=SimpleNamespace(database=self.db);s.operation_lock=threads.RLock()
        s.recovery=SimpleNamespace(storage=self.storage,release_changed=lambda job_id:calls.append(job_id) or 2)
        with patch('sys.stderr'):
            s._release_changed_copies();self.assertEqual(calls,[],'nothing held: nothing to release')
            self.changed()
            s._release_changed_copies();s._release_changed_copies()
        self.assertEqual(calls,[self.job_id])
    def test_the_sweep_takes_a_few_sets_per_pass(self):
        import merge_service
        s=MergeService.__new__(MergeService);due=['job-%d'%n for n in range(7)]
        s.recovery=SimpleNamespace(due=lambda:list(due));s._retained_cleanup_job=lambda job_id:False
        selected,backlog=s._recovery_batch(None)
        self.assertEqual((selected,backlog),(due[:merge_service.RECOVERY_BATCH],True))
        self.assertEqual(s._recovery_batch(('manual-job','scope')),(['manual-job'],False),'a press of Delete recovery copies goes alone')
        due[:]=due[:2];self.assertEqual(s._recovery_batch(None),(due,False))


# 0.21.3: this module's fixtures publish inside their own library; see sorted_fixture (Sergei's deletion rule).
def setUpModule():
    global _sorted_fixture
    from scratch_area import module_disposition_owner
    from sorted_fixture import patch_merge_service
    unittest.addModuleCleanup(module_disposition_owner().close)
    _sorted_fixture = patch_merge_service()


def tearDownModule():
    _sorted_fixture.stop()

if __name__=='__main__':unittest.main()
