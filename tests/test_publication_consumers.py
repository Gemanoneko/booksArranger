"""Native private cleanup fixtures using a separately bound output location.

The structural migration proof is synthetic setup, not migration-worker/media QA.
"""
import copy
import contextlib
import json
import threading
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
import publication_locations as p
from merge_service import MergeService
from publication_binding import PublicationBindings
from native_io import DirectoryBoundary,VerifiedFile,BoundaryError
from scanner import connect
import test_storage_cleanup as storage_fixture
import test_publication_locations as ledger_fixture

class RelocatedCleanupFixture:
    legacy_folders=False

    def setUp(self):
        self.f=storage_fixture.RetentionTests();self.f.setUp();self.addCleanup(self.f.tearDown)
        f=self.f;f.output['root']=str(f.library)
        if self.legacy_folders:
            self.legacy=f.library/'Historical Author'
            self.current=f.library/'Another Author'/'Book'
            for source,directory in zip(f.sources,(self.legacy/'Book',self.current)):
                directory.mkdir(parents=True)
                old=Path(source['path']);new=directory/old.name;old.rename(new);source['path']=str(new)
        cover=f.base/'cover.jpg';cover.write_bytes(Path(f.output['final_path']).read_bytes());f.manifest['cover']['path']=str(cover)
        f.manifest['metadata_facts']={'source_fingerprint':'fixture-fingerprint'}
        with connect(f.db) as db:
            db.execute('UPDATE audio_jobs SET manifest=?,manifest_hash=?,output=?,journal=? WHERE job_id=?',
              (p._packed(f.manifest),p._digest(f.manifest),p._packed(f.output),p._packed({'publication_intent':f.output}),f.job_id))
            p.initialize(db)
        self.bindings=PublicationBindings(f.db)
        f.storage.output_location=self.bindings.current;f.storage.output_location_guard=self.bindings.guard
        f.source.output_location=self.bindings.current;f.source.output_location_guard=self.bindings.guard
        self.old=Path(f.output['final_path']);self.target=f.base/'sorted';self.target.mkdir();self.final=self.target/'book.m4b'
        f.source.output_policy=lambda:(str(self.target),(str(f.library),))  # relocated into the sorted folder, outside the source (rulings 2 and 1a)
        self.final.write_bytes(self.old.read_bytes())
        helper=ledger_fixture.PublicationLocationsTests();helper.original=json.loads(p._packed(f.output))
        with DirectoryBoundary(self.target,self.final.parent) as b,VerifiedFile(self.final) as file:
            helper.target_identity=file.facts()['identity'];helper.target_parents=json.loads(p._packed(b.identities))
        with connect(f.db) as db:
            helper.db=db;helper.target=str(self.target);helper.destination=str(self.final)
            job=dict(db.execute('SELECT * FROM audio_jobs WHERE job_id=?',(f.job_id,)).fetchone())
            row=p.plan(db,job,'base',f.output,str(self.target),str(self.final),{'routing_policy_version':'fixture','source_fingerprint':'fixture-fingerprint'})
            for stage in ('copy_intent','copied','temporary_verified','final_publish_intent','final_published','location_committed'):row=helper.next(row,stage)
        self.old.unlink() # Synthetic post-relocation state; never production media.
        # Private ownership marker remains bound to the exact updated manifest.
        (f.job/'ownership.json').write_text(p._packed({'job_id':f.job_id,'manifest':f.manifest}),encoding='utf-8')


class RelocatedCleanupTests(RelocatedCleanupFixture,unittest.TestCase):
    def test_storage_uses_effective_file_but_keeps_original_receipt(self):
        frozen=copy.deepcopy(self.f.output)
        self.f.storage.run(self.f.job_id)
        self.assertEqual(list(self.f.stage.iterdir()),[])
        self.assertTrue(self.final.exists());self.assertFalse(self.old.exists())
        self.assertEqual(self.f.output,frozen)
        self.assertTrue(all(Path(s['path']).exists() for s in self.f.sources))
    def test_source_retirement_resolves_output_and_keeps_source_root(self):
        f=self.f;f.full.update(manifest=f.manifest,output=f.output)
        f.retire()
        self.assertTrue(self.final.exists());self.assertTrue(all(not Path(s['path']).exists() for s in f.sources))
        with connect(f.db) as db:
            intent=json.loads(db.execute('SELECT intent FROM source_cleanup WHERE job_id=?',(f.job_id,)).fetchone()[0])
        self.assertEqual(intent['output'],json.loads(p._packed(f.output)))
        self.assertEqual(intent['manifest']['root'],str(f.library))
    def test_generation_change_refuses_before_any_staging_disposition(self):
        with patch.object(self.f.storage,'output_location_guard',return_value=False):
            with self.assertRaisesRegex(BoundaryError,'publication changed'):self.f.storage.run(self.f.job_id)
        self.assertTrue((self.f.stage/'checked.m4b').exists());self.assertTrue(self.final.exists())

    def test_same_bytes_replacement_of_destination_is_not_adopted(self):
        replacement=self.target/'unowned-replacement.m4b';replacement.write_bytes(self.final.read_bytes());replacement.replace(self.final)
        with self.assertRaisesRegex(BoundaryError,'native identity'):self.f.storage.run(self.f.job_id)
        self.assertTrue((self.f.stage/'checked.m4b').exists())
        self.assertTrue(all(Path(s['path']).exists() for s in self.f.sources))


class LegacyFolderReceiptTests(RelocatedCleanupFixture,unittest.TestCase):
    legacy_folders=True
    stale_reason='Source-folder receipt escaped approved source provenance'

    def prepare_hold(self, *, keep_legacy=False, keep_current=False, extra=None):
        f=self.f;f.retire();f.storage.run(f.job_id,include_recovery=True)
        f.storage._capture_folder(f.job_id,f.library,self.legacy)
        f.storage._folder_state(f.job_id,self.legacy,'retained_nonempty','Historical fixture receipt')
        f.storage._capture_folder(f.job_id,f.library,self.current)
        if extra is not None:
            extra.mkdir()
            f.storage._capture_folder(f.job_id,f.library,extra)
            extra.rmdir()
        (self.legacy/'Book').rmdir()
        if not keep_legacy:self.legacy.rmdir()
        if not keep_current:self.current.rmdir()
        self.assertFalse(self.old.exists())
        self.assertTrue(self.final.exists())
        self.assertTrue(all(not Path(source['path']).exists() for source in f.sources))
        with self.assertRaisesRegex(BoundaryError,self.stale_reason):
            f.storage.run_folders(f.job_id)
        self.assertEqual(f.storage.folder_status(f.job_id)['reason'],self.stale_reason)

    def background(self):
        f=self.f;s=MergeService.__new__(MergeService)
        s.storage_cleanup=f.storage;s.cleanup=f.source;s.jobs=f.queue
        s.inventory=SimpleNamespace(worker=None,database=f.db)
        s.operation_lock=threading.RLock();s._retention_stop=threading.Event();s._post_current=None
        return s

    @contextlib.contextmanager
    def no_dispositions(self):
        with patch.object(self.f.storage,'_remove_folder',side_effect=AssertionError('Folder removal was entered')), \
             patch.object(self.f.storage,'_reconcile_removed_files',side_effect=AssertionError('Prior file removal was entered')), \
             patch.object(VerifiedFile,'dispose',side_effect=AssertionError('File disposition was called')), \
             patch('os.rmdir',side_effect=AssertionError('Directory removal was called')), \
             patch('os.unlink',side_effect=AssertionError('File removal was called')):
            yield

    def test_background_settles_absent_legacy_receipts_with_relocated_publication(self):
        self.prepare_hold()
        f=self.f;service=self.background()
        prior=f.storage._folder_known(f.job_id,self.legacy)
        with self.no_dispositions():
            service._settle_folder_jobs()
            status=f.storage.folder_status(f.job_id)
            self.assertEqual(status['state'],'completed');self.assertEqual(status['retained_details'],[])
            self.assertNotIn(f.job_id,f.storage.old_folder_jobs())
            service._settle_folder_jobs()
            f.storage.run_folders(f.job_id,rerun=True)
        self.assertEqual(f.storage._folder_known(f.job_id,self.legacy),prior)
        self.assertEqual(self.final.read_bytes(),b'validated fixture output')

    def test_present_legacy_folder_is_held_and_preserved(self):
        self.prepare_hold(keep_legacy=True)
        path=self.legacy/'notes.txt';path.write_bytes(b'keep this')
        with self.no_dispositions():
            self.background()._settle_folder_jobs()
            with self.assertRaisesRegex(BoundaryError,'still present'):
                self.f.storage.run_folders(self.f.job_id,rerun=True)
        row=self.f.storage.folder_status(self.f.job_id)
        self.assertEqual(row['state'],'needs_attention');self.assertIn('still present',row['reason'])
        self.assertEqual(path.read_bytes(),b'keep this')

    def test_present_current_candidate_is_held_and_preserved(self):
        self.prepare_hold(keep_current=True)
        path=self.current/'cover.jpg';path.write_bytes(b'keep this too')
        with self.no_dispositions():self.background()._settle_folder_jobs()
        row=self.f.storage.folder_status(self.f.job_id)
        self.assertEqual(row['state'],'needs_attention');self.assertIn(str(self.current),row['reason'])
        self.assertEqual(path.read_bytes(),b'keep this too')

    def test_unrelated_absent_receipt_is_not_adopted(self):
        f=self.f;extra=f.library/'Unrelated';self.prepare_hold(extra=extra)
        with self.no_dispositions():self.background()._settle_folder_jobs()
        row=f.storage.folder_status(f.job_id)
        self.assertEqual(row['state'],'needs_attention');self.assertIn(str(extra),row['reason'])

    def test_invalid_relocated_publication_keeps_hold(self):
        self.prepare_hold()
        self.final.write_bytes(b'changed output')
        with self.no_dispositions():self.background()._settle_folder_jobs()
        row=self.f.storage.folder_status(self.f.job_id)
        self.assertEqual(row['state'],'needs_attention');self.assertIn('output bytes changed',row['reason'])
        self.assertEqual(self.final.read_bytes(),b'changed output')

    def test_changed_publication_binding_keeps_hold_despite_matching_bytes(self):
        self.prepare_hold();f=self.f
        with connect(f.db) as db:
            db.execute('UPDATE output_relocations SET original_manifest_hash=? WHERE job_id=?',('0'*64,f.job_id))
        with self.no_dispositions():self.background()._settle_folder_jobs()
        row=f.storage.folder_status(f.job_id)
        self.assertEqual(row['state'],'needs_attention');self.assertIn('Frozen publication provenance changed',row['reason'])
        self.assertEqual(self.final.read_bytes(),b'validated fixture output')

    def test_replaced_source_root_does_not_prove_absence(self):
        self.prepare_hold();f=self.f
        previous=f.base/'held original root';f.library.rename(previous);f.library.mkdir()
        with self.no_dispositions():self.background()._settle_folder_jobs()
        row=f.storage.folder_status(f.job_id)
        self.assertEqual(row['state'],'needs_attention');self.assertIn('ancestry differs',row['reason'])
        self.assertTrue(previous.is_dir());self.assertTrue(f.library.is_dir())

# 0.21.3: this module's fixtures publish inside their own library; see sorted_fixture (Sergei's deletion rule).
def setUpModule():
    global _sorted_fixture
    from scratch_area import module_disposition_owner
    from sorted_fixture import patch_merge_service
    unittest.addModuleCleanup(module_disposition_owner().close)
    _sorted_fixture = patch_merge_service()


def tearDownModule():
    _sorted_fixture.stop()

