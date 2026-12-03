"""v0.16.12 series backfill: the in-place tag rewrite and its proofs, the rename, a name collision, a failed move,
restarts at every step, and a catalog that still verifies afterwards. Real audiobook files made by ffmpeg
(movie atom last, as most published books are, and first); private catalog tables; no library, no network."""
import hashlib,json,os,shutil,sqlite3,subprocess,tempfile,threading,unittest,uuid
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock,patch

ROOT=Path(__file__).resolve().parents[1]
if not shutil.which('ffmpeg'):os.environ['PATH']=str(ROOT/'build-cache'/'runtime'/'ffmpeg')+os.pathsep+os.environ.get('PATH','')
import series_backfill
from series_backfill import SeriesBackfill,encoded
from quicktime_chapters import retag,media_unchanged,ChapterFormatError,_layout
from encoding_policy import AUTOMATIC_PROFILE
from merge_service import MergeService,file_identity
from metadata import propose
from scanner import connect

AREA=Path(os.environ.get('BOOKS_QA_FIXTURE_ROOT',ROOT/'scratch'))/'series-backfill-tests';AREA.mkdir(parents=True,exist_ok=True)
TITLE,AUTHOR='Призраки белых ночей','Обухова Лена'

# 0.31.0: these cases are about the write itself (the retag, its proofs, the rename, every restart point), on a book whose
# series name stays in its own folder. The guard that holds such a write for Sergei's approval by default
# (series_backfill.WRITE_WITHOUT_APPROVAL) has its own module, test_series_write_guard_031; here it is opened.
def setUpModule():
    global _GUARD
    _GUARD=series_backfill.WRITE_WITHOUT_APPROVAL;series_backfill.WRITE_WITHOUT_APPROVAL='allow'
def tearDownModule():
    series_backfill.WRITE_WITHOUT_APPROVAL=_GUARD

def make_book(path,faststart=False,review=None):
    """A small published-style audiobook: AAC audio, one attached cover, two chapters, title/artist tags."""
    folder=path.parent;cover=folder/'cover.png';chapters=folder/'chapters.txt'
    subprocess.run([shutil.which('ffmpeg'),'-v','error','-nostdin','-y','-f','lavfi','-i','color=c=red:s=32x32:d=1','-frames:v','1',str(cover)],check=True,creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0))
    chapters.write_text(';FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=1000\ntitle=One\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=1000\nEND=2000\ntitle=Two\n',encoding='utf-8')
    tags={'album':series_backfill.album(review),'grouping':review['series'],'track':review['number']} if review is not None else {'album':TITLE}
    subprocess.run([shutil.which('ffmpeg'),'-v','error','-nostdin','-y','-f','lavfi','-i','sine=frequency=440:duration=2','-i',str(cover),'-f','ffmetadata','-i',str(chapters),
        '-map','0:a','-map','1:v','-map_chapters','2','-c:a','aac','-b:a','64k','-c:v','copy','-disposition:v:0','attached_pic',
        '-metadata','title='+TITLE,'-metadata','artist='+AUTHOR,'-metadata','album_artist='+AUTHOR,'-metadata','media_type=2',
        *[part for key,value in tags.items() for part in ('-metadata',f'{key}={value}')],
        *(['-movflags','+faststart'] if faststart else []),'-f','mp4',str(path)],check=True,creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0))
    cover.unlink();chapters.unlink()

def sha(path):return hashlib.sha256(Path(path).read_bytes()).hexdigest()

def create_temp(path, data):
    with path.open('xb') as stream:
        identity = SeriesBackfill._creation_identity(series_backfill.created_facts(path, stream))
        stream.write(data)
    return identity

class Library:
    """One published book in a private library and the catalog rows that describe it."""
    def __init__(self,base,faststart=False,separate_sorted=False,hierarchy=False,entered_series=False):
        """separate_sorted: as installed, the source library and the Sorted output folder are different folders."""
        self.base=base;self.root=base/'library';self.db=base/'catalog.sqlite3';self.stage_root=base/'merge-cache'/'audio-staging';self.stage_root.mkdir(parents=True)
        self.source_root=self.root
        if separate_sorted:self.root=base/'Audiobooks Sorted';self.source_root.mkdir(parents=True)
        self.review={'title':TITLE,'canonical_author':AUTHOR,'author':AUTHOR,'original_language':'Russian','series':'','number':'','genre':'','topic':'','narrator':'','multi_author':False,'anthology':False}
        if hierarchy:self.review['organization_policy']='books-hierarchy-v2'
        facts=None
        if entered_series:
            self.review.update(original_language='Unknown',series='Старая серия',number='2')
            facts={'policy_version':'standing-17-v1','series_state':'verified','series_source':{'provider':'entered'},'entered_names':{'fields':['series','number']}}
        self.path=Path(propose('',str(self.root),'audiobook',{},self.review,automatic_facts=facts)['path']);self.path.parent.mkdir(parents=True)
        make_book(self.path,faststart,self.review if entered_series else None)
        self.job_id=str(uuid.uuid4());self.candidate=str(uuid.uuid4())
        with connect(self.db) as db:
            db.executescript('''CREATE TABLE audio_jobs (job_id TEXT PRIMARY KEY, manifest TEXT NOT NULL, manifest_hash TEXT NOT NULL, state TEXT NOT NULL, stage TEXT NOT NULL, attempt_id TEXT, journal TEXT NOT NULL, output TEXT, reason TEXT NOT NULL, created TEXT NOT NULL, updated TEXT NOT NULL);
                CREATE TABLE owned_artifacts(path TEXT PRIMARY KEY,job_id TEXT,kind TEXT,sha256 TEXT,size INTEGER);
                CREATE TABLE verified_outputs(path TEXT NOT NULL,sha256 TEXT NOT NULL,job_id TEXT NOT NULL,identity TEXT NOT NULL,verified TEXT NOT NULL,PRIMARY KEY(path,sha256));
                CREATE TABLE storage_cleanup_jobs(job_id TEXT PRIMARY KEY,output_hash TEXT,state TEXT,reason TEXT,updated TEXT);
                CREATE TABLE book_groups(id TEXT PRIMARY KEY,revision INTEGER,review TEXT);
                CREATE TABLE candidate_context(id TEXT PRIMARY KEY,revision INTEGER,data TEXT);''')
            from native_io import DirectoryBoundary
            with DirectoryBoundary(self.root,self.path.parent) as boundary:ancestry=[list(i) for i in boundary.identities]
            size=self.path.stat().st_size;digest=sha(self.path)
            manifest={'job_id':self.job_id,'candidate_id':self.candidate,'candidate_revision':2,'root':str(self.source_root),'destination':str(self.path),'metadata':dict(self.review),'sources':[],'cover':{}}
            if separate_sorted:manifest['output_root']=str(self.root)
            if facts is not None:manifest['metadata_facts']=facts
            self.output={'job_id':self.job_id,'root':str(self.root),'final_path':str(self.path),'size':size,'sha256':digest,'parent_identity':ancestry,
                         'validation':{'profile':AUTOMATIC_PROFILE,'duration':2.0,'sha256':digest,'size':size,'tags':{'title':TITLE,'artist':AUTHOR}}}
            text,manifest_hash=encoded(manifest)
            db.execute('INSERT INTO audio_jobs VALUES(?,?,?,?,?,?,?,?,?,?,?)',(self.job_id,text,manifest_hash,'completed','completed',None,'{}',json.dumps(self.output),'','2026-10-18T00:00:00','2026-10-18T00:00:00'))
            db.execute('INSERT INTO owned_artifacts VALUES(?,?,?,?,?)',(str(self.path),self.job_id,'output',digest,size))
            db.execute('INSERT INTO verified_outputs VALUES(?,?,?,?,?)',(os.path.normcase(str(self.path)),digest,self.job_id,json.dumps(file_identity(self.path)),'2026-10-18T00:00:00Z'))
            db.execute("INSERT INTO storage_cleanup_jobs VALUES(?,?,'completed','','')",(self.job_id,digest))
            db.execute('INSERT INTO book_groups VALUES(?,?,?)',(self.candidate,2,json.dumps(self.review,ensure_ascii=False)))
            db.execute('INSERT INTO candidate_context VALUES(?,?,?)',(self.candidate,2,json.dumps({'metadata_facts':{'series_state':'omitted_unknown'},'metadata_evidence':[]})))
        self.original=sha(self.path)
        self.target=Path(propose('',str(self.root),'audiobook',{},dict(self.review,series='Нормальное аномальное',number='10'))['path'])

    def merge(self,policy=None):
        s=MergeService.__new__(MergeService)
        s.inventory=SimpleNamespace(database=str(self.db),worker=None,roots={'Audiobooks':str(self.root)})
        # 0.21.3: the published book's library stands for the sorted output folder (sorted_fixture; rulings 2 and 1a).
        s.output_policy=policy or (lambda:(str(self.root),() if self.source_root==self.root else (str(self.source_root),)))
        s.jobs=SimpleNamespace(_thread=None,status=lambda:{'jobs':[]});s.cleanup=SimpleNamespace(thread=None,current=None)
        s.stage_root=self.stage_root;s._validated_outputs={};s.invalidate_status=Mock()
        return s

    def backfill(self,merge=None,found=('Нормальное аномальное','10')):
        research=SimpleNamespace(_series_goodreads=lambda *a:{'provider':'goodreads','name':found[0],'number':found[1],'source_url':'https://www.goodreads.com/book/show/55108791'} if found else None,
                                 _series_fantlab=lambda *a:None,_series_wikidata=lambda *a:None,_series_publisher=lambda *a:None,_series_litres=lambda *a:None)
        return SeriesBackfill(merge or self.merge(),research=research,stage=self.base/'proof-stage')

    def row(self):
        with connect(self.db) as db:return dict(db.execute('SELECT * FROM audio_jobs WHERE job_id=?',(self.job_id,)).fetchone())
    def state(self,backfill):entry=backfill.entry(self.job_id);return (entry['state'],entry['reason']) if entry else None
    def temps(self):return sorted(p.name for p in self.path.parent.iterdir() if p.name.startswith(series_backfill.TEMP_PREFIX))


class RewriteProofTests(unittest.TestCase):
    def test_both_layouts_keep_every_media_byte_and_only_the_series_tags_change(self):
        for faststart in (False,True):
            with self.subTest(faststart=faststart),tempfile.TemporaryDirectory(dir=AREA) as folder:
                folder=Path(folder);old=folder/'book.m4b';make_book(old,faststart);new=folder/'.retagged.m4b'
                kinds=[k for k,_,_ in _layout(old)[0]];self.assertEqual(kinds.index(b'moov')<kinds.index(b'mdat'),faststart)
                review=dict(title=TITLE,series='Серия',number='3')
                receipt=retag(old,new,threading.Event(),series_backfill.series_tags(review))
                self.assertEqual(receipt['input_sha256'],sha(old));self.assertEqual(receipt['media_moved'],faststart);self.assertGreater(receipt['metadata_growth'],0)
                if faststart:self.assertGreater(receipt['chunk_offsets'],0)
                media_unchanged(old,new,threading.Event())
                # Positive controls: one changed media byte, or one changed sample-table byte, fails the proof.
                top,index,_=_layout(new);mdat=next((at,length) for kind,at,length in top if kind==b'mdat')
                for offset in (mdat[0]+mdat[1]-5,):
                    damaged=folder/'.damaged.m4b';data=bytearray(new.read_bytes());data[offset]^=1;damaged.write_bytes(bytes(data))
                    with self.assertRaises(ChapterFormatError):media_unchanged(old,damaged,threading.Event())
                    damaged.unlink()
                data=bytearray(new.read_bytes());at=data.find(b'stsz');data[at+16]^=1;damaged=folder/'.damaged.m4b';damaged.write_bytes(bytes(data))
                with self.assertRaises(ChapterFormatError):media_unchanged(old,damaged,threading.Event())
                with self.assertRaises(FileExistsError):retag(old,new,threading.Event(),series_backfill.series_tags(review))
                self.assertEqual(sha(old),receipt['input_sha256'],'the published file is only read')

    def test_unsupported_layouts_are_refused(self):
        with tempfile.TemporaryDirectory(dir=AREA) as folder:
            folder=Path(folder);old=folder/'book.m4b';make_book(old)
            raw=old.read_bytes();moov=raw.find(b'moov')-4;size=int.from_bytes(raw[moov:moov+4],'big')
            twice=folder/'twice.m4b';twice.write_bytes(raw+raw[moov:moov+size])  # two movie atoms
            with self.assertRaises(ChapterFormatError):retag(twice,folder/'.x.m4b',threading.Event(),series_backfill.series_tags(dict(title=TITLE,series='S',number='1')))


class BackfillTests(unittest.TestCase):
    def test_stream_capable_empty_proof_folder_does_not_stop_retag(self):
        from native_io import DirectoryDispositionUnsupported,VerifiedDirectory
        lib=self.lib
        backfill=lib.backfill()
        (backfill.stage/lib.job_id).mkdir(parents=True)
        with patch.object(VerifiedDirectory,'dispose_empty',side_effect=DirectoryDispositionUnsupported('private fixture hold')) as held:
            backfill.apply(lib.job_id,{'name':'Нормальное аномальное','number':'10','provider':'goodreads',
                                     'source_url':'https://www.goodreads.com/book/show/55108791'})
        held.assert_called()
        self.assertEqual(lib.state(backfill),('done',''))
        self.assertTrue(lib.target.exists())
        self.assertTrue((backfill.stage/lib.job_id).is_dir())

    def setUp(self):
        self.temp=tempfile.TemporaryDirectory(dir=AREA);self.addCleanup(self.temp.cleanup);self.lib=Library(Path(self.temp.name))

    def assert_unchanged(self,backfill):
        lib=self.lib
        self.assertEqual(sha(lib.path),lib.original,'the published file is untouched');self.assertFalse(lib.target.exists());self.assertEqual(lib.temps(),[])
        self.assertEqual(json.loads(lib.row()['output'])['final_path'],str(lib.path),'the catalog is unchanged')

    def test_series_written_renamed_recorded_and_still_verified(self):
        lib=self.lib;backfill=lib.backfill();backfill.run_pass()
        self.assertEqual(lib.state(backfill),('done',''))
        self.assertFalse(lib.path.exists(),'no copy is kept');self.assertTrue(lib.target.exists());self.assertEqual(lib.temps(),[])
        self.assertEqual(lib.target.name,'Нормальное аномальное - 10 - Призраки белых ночей - Обухова Лена.m4b')
        row=lib.row();output=json.loads(row['output']);manifest=json.loads(row['manifest'])
        self.assertEqual((output['final_path'],output['sha256'],output['size']),(str(lib.target),sha(lib.target),lib.target.stat().st_size))
        self.assertEqual(row['manifest_hash'],hashlib.sha256(row['manifest'].encode()).hexdigest(),'the frozen manifest and its hash agree')
        self.assertEqual((manifest['metadata']['series'],manifest['metadata']['number'],manifest['destination']),('Нормальное аномальное','10',str(lib.target)))
        self.assertEqual(manifest['destination'],propose('',manifest['root'],'audiobook',{},manifest['metadata'])['path'],'named as a newly converted book')
        # The catalog still verifies: the routine identity check and the full byte check both pass, without re-hashing loops.
        merge=lib.merge()
        self.assertTrue(merge._identity_current(output),'routine check: identity recorded for the new file')
        self.assertTrue(merge._output_valid(output),'full check: the recorded bytes')
        with connect(lib.db) as db:
            self.assertEqual([tuple(r) for r in db.execute("SELECT path,sha256,size FROM owned_artifacts WHERE kind='output'")],[(str(lib.target),output['sha256'],output['size'])])
            self.assertEqual(db.execute("SELECT count(*) FROM owned_artifacts WHERE kind='temporary'").fetchone()[0],0)
            review=json.loads(db.execute('SELECT review FROM book_groups').fetchone()[0]);context=json.loads(db.execute('SELECT data FROM candidate_context').fetchone()[0])
        self.assertEqual((review['series'],review['number']),('Нормальное аномальное','10'))
        self.assertEqual(context['metadata_facts']['series_state'],'verified');self.assertEqual(context['metadata_facts']['series_source']['provider'],'goodreads')
        self.assertEqual({e['field'] for e in context['metadata_evidence']},{'series','number'})
        merge.invalidate_status.assert_not_called()  # the backfill's own merge stub is a different object
        # A second pass changes nothing.
        backfill.run_pass();self.assertTrue(lib.target.exists());self.assertEqual(json.loads(lib.row()['output'])['sha256'],output['sha256'])

    def test_an_update_waits_for_the_rename_and_its_record(self):
        # 0.22.1 ruling 27: Restart to update never ends the engine between the rename, its record and the former file's removal.
        import critical_sections
        lib=self.lib;backfill=lib.backfill();seen=[];real=SeriesBackfill.catalog
        def catalog(self,job_id,record):seen.append(critical_sections.open_sections());return real(self,job_id,record)
        with patch.object(SeriesBackfill,'catalog',catalog):backfill.run_pass()
        self.assertEqual(lib.state(backfill),('done',''));self.assertEqual(seen,[['a file rename']]);self.assertEqual(critical_sections.open_sections(),[])

    def operator_fixture(self,entered_series=False):
        lib=Library(self.lib.base/'operator',separate_sorted=True,hierarchy=True,entered_series=entered_series)
        merge=lib.merge()
        merge.inventory.output_root=str(lib.root)
        merge.reviews=SimpleNamespace(_row=Mock(return_value={'id':lib.candidate,'revision':2,'fingerprint':'b'*64}))
        merge._finished=Mock(return_value=({},'base',lib.job_id))
        merge._sorting_move=Mock(return_value={'state':'move_queued'})
        backfill=lib.backfill(merge,found=None)
        args=(lib.candidate,2,'The Finished Title','Chronicles', '2')
        return lib,merge,backfill,args

    def test_operator_approval_binds_preview_and_survives_restart(self):
        lib,merge,backfill,args=self.operator_fixture()
        plan=backfill.operator_preview(*args)
        self.assertEqual(Path(plan['to']).parent,lib.root/AUTHOR/'Chronicles')
        with self.assertRaisesRegex(ValueError,'changed since the preview'):
            backfill.approve_operator(*args,lib.job_id,'9'*64)
        self.assertIsNone(backfill.entry(lib.job_id))
        old=lib.path.read_bytes()
        self.assertEqual(backfill.approve_operator(*args,lib.job_id,plan['digest'])['state'],'pending')
        self.assertEqual(lib.path.read_bytes(),old)
        restarted=lib.backfill(merge,found=None)
        restarted.run_pass()
        result=restarted.approve_operator(*args,lib.job_id,plan['digest'])
        self.assertEqual(result['state'],'done')
        self.assertFalse(lib.path.exists())
        merge._sorting_move.assert_called_once_with(lib.job_id,plan['to'],origin='user')
        final=json.loads(lib.row()['output']);manifest=json.loads(lib.row()['manifest'])
        self.assertEqual([manifest['metadata'][field] for field in ('title','series','number')],list(args[2:]))
        self.assertTrue(merge._output_valid(final))
        self.assertTrue(merge._identity_current(final))
        with connect(lib.db) as db:
            context=json.loads(db.execute('SELECT data FROM candidate_context').fetchone()[0])
        self.assertEqual({(e['field'],e['reviewer_actor']) for e in context['metadata_evidence']},{('series','user'),('number','user'),('title','user')})
        self.assertEqual(context['metadata_facts']['title_source']['approval_digest'],plan['digest'])

    def test_operator_move_dispatch_does_not_replan_its_own_queued_move(self):
        import book_move

        lib,merge,backfill,args=self.operator_fixture()
        merge.series_backfill=backfill
        plan=backfill.operator_preview(*args)
        backfill.approve_operator(*args,lib.job_id,plan['digest'])
        backfill.run_pass()
        record=backfill.entry(lib.job_id)['record']
        # Dispatch the action during the window before the writer records its queue receipt.
        record.pop('follow_up')
        backfill._set(lib.job_id,'done','',record)
        output=json.loads(lib.row()['output'])
        target=Path(plan['to'])

        def queue(place, start, override=None):
            with connect(lib.db) as db:
                return book_move.plan(db,job_id=lib.job_id,kind='base',candidate_id=lib.candidate,start=start,
                                      folder=str(place.parent),root=str(lib.root),name=place.name,origin='user',override_id=override)

        with patch.object(backfill,'_follow_up') as follow:
            exact=queue(target,output)
            merge._follow_up_now(exact['move_id'])
            follow.assert_not_called()
            with connect(lib.db) as db:
                self.assertEqual(book_move.load(db,exact['move_id'])['state'],'queued')
                book_move.cancel(db,exact['move_id'])
            merge._follow_up_now(exact['move_id'])
            follow.assert_called_once_with(lib.job_id)
            for place,start,override in (
                    (target.with_name('Another Book.m4b'),output,None),
                    (target,dict(output,sha256='a'*64),None),
                    (target,output,str(uuid.uuid4()))):
                with self.subTest(place=place,sha256=start['sha256'],override=override):
                    follow.reset_mock()
                    other=queue(place,start,override)
                    merge._follow_up_now(other['move_id'])
                    follow.assert_called_once_with(lib.job_id)

    def test_operator_refuses_destination_taken_after_approval(self):
        lib,_merge,backfill,args=self.operator_fixture()
        plan=backfill.operator_preview(*args)
        backfill.approve_operator(*args,lib.job_id,plan['digest'])
        Path(plan['to']).parent.mkdir(parents=True,exist_ok=True)
        Path(plan['to']).write_bytes(b'other book')
        backfill.run_pass()
        result=backfill.approve_operator(*args,lib.job_id,plan['digest'])
        self.assertEqual(result['state'],'held')
        self.assertIn('destination already exists',result['reason'])
        self.assertEqual(sha(lib.path),lib.original)
        self.assertEqual(Path(plan['to']).read_bytes(),b'other book')

    def test_operator_replaces_entered_series_in_finished_audiobook(self):
        lib,merge,backfill,args=self.operator_fixture(entered_series=True)
        from publication_binding import PublicationBindings
        merge.inventory.roots={'Audiobooks':str(lib.source_root)}
        merge.reviews._row.return_value.update(members=[],metadata={})
        merge.series_backfill=backfill;merge.publication_bindings=PublicationBindings(lib.db)
        merge.operation_lock=threading.RLock();merge.draining=False
        merge.move_same_volume=None;merge.move_fault=None;merge.move_requester=None
        merge._publication_verified=lambda _record:None
        merge._sorting_move=Mock(wraps=MergeService._sorting_move.__get__(merge))
        self.assertEqual(backfill.candidates(),[],'automatic lookup leaves an entered series alone')
        plan=backfill.operator_preview(*args)
        target=Path(plan['to'])
        self.assertEqual(target.parent,lib.root/AUTHOR/'Chronicles')
        self.assertFalse(target.parent.exists())
        proof=lib.base/'original-media.m4b';shutil.copyfile(lib.path,proof)
        self.assertEqual(backfill.approve_operator(*args,lib.job_id,plan['digest'])['state'],'pending')
        # The queued explicit correction must be picked up even though this book already has a series.
        with patch('series_backfill.WRITE_WITHOUT_APPROVAL','hold'):
            backfill.run_pass()
        self.assertEqual(lib.state(backfill),('done',''))
        self.assertFalse(lib.path.exists())
        merge._sorting_move.assert_called_once_with(lib.job_id,plan['to'],origin='user')
        self.assertTrue(target.is_file(),'the normal verified move created the canonical series folder')
        media_unchanged(proof,target,threading.Event())
        row=lib.row();metadata=json.loads(row['manifest'])['metadata'];output=json.loads(row['output'])
        self.assertEqual([metadata[field] for field in ('title','series','number')],list(args[2:]))
        self.assertEqual(metadata['canonical_author'],AUTHOR)
        self.assertEqual(output['validation']['tags']['grouping'],'Chronicles')
        effective,_=merge.publication_bindings.current(output)
        self.assertEqual((effective['final_path'],effective['sha256']),(str(target),sha(target)))

    def test_operator_does_not_replace_a_series_from_research(self):
        lib,_merge,backfill,args=self.operator_fixture(entered_series=True)
        manifest=json.loads(lib.row()['manifest']);manifest['metadata_facts']['series_source']['provider']='fantlab'
        with connect(lib.db) as db:
            db.execute('UPDATE audio_jobs SET manifest=? WHERE job_id=?',(json.dumps(manifest),lib.job_id))
        with self.assertRaisesRegex(ValueError,'verified series'):
            backfill.operator_preview(*args)
        self.assertIsNone(backfill.entry(lib.job_id))
        self.assertEqual(sha(lib.path),lib.original)

    def test_a_book_outside_the_sorted_folder_is_left_as_it_is(self):
        # Audit m4: no temp file, rename or delete inside a source folder: the output folder unset, the book's folder
        # also a source, and the book outside the output folder.
        lib=self.lib
        for policy in (lambda:(None,(str(lib.root),)),lambda:(str(lib.root),(str(lib.root),)),lambda:(str(lib.base/'sorted'),(str(lib.root),))):
            with connect(lib.db) as db:db.execute('DROP TABLE IF EXISTS series_backfill')
            backfill=lib.backfill(lib.merge(policy));backfill.run_pass()
            self.assertEqual(lib.state(backfill),('held','The audiobook is not in the sorted output folder; left as it is'));self.assert_unchanged(backfill)
        with connect(lib.db) as db:db.execute('DROP TABLE IF EXISTS series_backfill')
        backfill=lib.backfill();backfill.run_pass();self.assertEqual(lib.state(backfill),('done',''),'positive control: the book is in the sorted folder')
    def test_a_book_moved_to_a_folder_sergei_chose_is_left_as_it_is(self):
        # Rulings 69 and 71h: a moved book lives where its move says, not at its receipt; the backfill never renames it from
        # a stale path (fail closed). A move that failed or was cancelled moved nothing: the book is named as before.
        import book_move
        lib=self.lib
        with connect(lib.db) as db:
            book_move.setup(db)
            db.execute("INSERT INTO book_moves(move_id,job_id,kind,candidate_id,generation,state,target_folder,target_root,target_path,from_json,created_utc,updated_utc) VALUES('m',?,'base','c',1,'complete','D:\\x','D:\\x','D:\\x\\b.m4b','{}','t','t')",(lib.job_id,))
        backfill=lib.backfill();backfill.run_pass()
        self.assertEqual(lib.state(backfill),('held','The audiobook was moved to a folder you chose; left as it is'));self.assert_unchanged(backfill)
        with connect(lib.db) as db:
            db.execute("DROP TRIGGER IF EXISTS book_move_events_no_update");db.execute("UPDATE book_moves SET state='failed'");db.execute('DROP TABLE IF EXISTS series_backfill')
        backfill=lib.backfill();backfill.run_pass();self.assertEqual(lib.state(backfill),('done',''),'positive control: nothing was moved')
    def test_a_book_in_a_separate_sorted_folder_gets_its_series_name_there(self):
        # Senua 0.21.3 F5 / ruling 17: named relative to the source root, every Sorted book read as misnamed and was held.
        lib=Library(Path(self.temp.name)/'separate',separate_sorted=True)
        backfill=lib.backfill();backfill.run_pass()
        self.assertEqual(lib.state(backfill),('done',''))
        self.assertTrue(lib.target.exists());self.assertFalse(lib.path.exists())
        self.assertTrue(lib.target.is_relative_to(lib.root),'renamed inside Sorted');self.assertFalse(any(lib.source_root.rglob('*')),'nothing written in the source folder')
        self.assertEqual(json.loads(lib.row()['output'])['final_path'],str(lib.target))
    def test_own_temporary_file_is_removed_through_a_held_handle_only(self):
        lib=self.lib;temp=lib.path.parent/(series_backfill.TEMP_PREFIX+lib.job_id+'.m4b');identity=create_temp(temp,b'unproven partial')
        with patch.object(series_backfill.os,'unlink',side_effect=AssertionError('no pathname delete')):
            series_backfill.SeriesBackfill._dispose_temporary(temp,identity)
        self.assertFalse(temp.exists())
        other=lib.path.parent/'not-ours.m4b';other.write_bytes(b'user file')
        with self.assertRaisesRegex(series_backfill.BoundaryError,'Not an update temporary file'):series_backfill.SeriesBackfill._dispose_temporary(other,identity)
        self.assertEqual(other.read_bytes(),b'user file')
    def test_a_name_collision_leaves_the_book_as_it_is(self):
        lib=self.lib;lib.target.write_bytes(b'someone else');backfill=lib.backfill();backfill.run_pass()
        state,reason=lib.state(backfill);self.assertEqual(state,'held');self.assertIn('already exists',reason)
        self.assertEqual(lib.target.read_bytes(),b'someone else');self.assertEqual(sha(lib.path),lib.original);self.assertEqual(lib.temps(),[])
        self.assertEqual(json.loads(lib.row()['output'])['final_path'],str(lib.path))

    def test_a_failed_move_leaves_the_book_as_it_is(self):
        lib=self.lib;backfill=lib.backfill()
        with patch.object(series_backfill,'publish_no_replace',side_effect=PermissionError(13,'Access is denied')):backfill.run_pass()
        state,reason=lib.state(backfill);self.assertEqual(state,'held');self.assertIn('could not be renamed',reason)
        self.assert_unchanged(backfill)

    def test_a_failed_proof_or_a_changed_file_leaves_the_book_as_it_is(self):
        lib=self.lib;backfill=lib.backfill()
        with patch.object(series_backfill.SeriesBackfill,'check_tags',side_effect=series_backfill.Held('Series tags did not read back: album')):backfill.run_pass()
        self.assertEqual(lib.state(backfill),('held','Series tags did not read back: album'));self.assert_unchanged(backfill)
        lib2=Library(Path(self.temp.name)/'second');data=bytearray(lib2.path.read_bytes());data[-1]^=1;lib2.path.write_bytes(bytes(data))  # not what was verified
        backfill=lib2.backfill();backfill.run_pass()
        state,reason=lib2.state(backfill);self.assertEqual(state,'held');self.assertIn('changed since it was verified',reason);self.assertEqual(lib2.temps(),[])

    def test_no_series_and_not_now(self):
        lib=self.lib
        backfill=lib.backfill(found=None);backfill.run_pass();self.assertEqual(lib.state(backfill)[0],'none');self.assert_unchanged(backfill)
        lib2=Library(Path(self.temp.name)/'second');merge=lib2.merge();merge.jobs._thread=SimpleNamespace(is_alive=lambda:True)
        backfill=lib2.backfill(merge);backfill.run_pass()
        self.assertEqual(lib2.state(backfill)[0],'deferred','the wait and verified lookup are durable');self.assertEqual(sha(lib2.path),lib2.original);self.assertEqual(lib2.temps(),[])
        entry=backfill.entry(lib2.job_id);self.assertEqual(entry['record']['found']['number'],'10')
        merge.jobs._thread=None;backfill.clock=lambda:entry['record']['next_attempt']+1
        backfill.run_pass();self.assertEqual(lib2.state(backfill)[0],'done','and run once the queue is idle')

    def test_restarts_at_every_step_finish_or_leave_it_unchanged(self):
        lib=self.lib
        # Stopped while writing: the unproven file goes, the book is tried again.
        backfill=lib.backfill()
        def stop_writing(source,destination,stop,tags,*,on_created):
            with destination.open('xb') as stream:
                on_created(stream);stream.write(b'partial')
            raise InterruptedError('closing')
        with patch('quicktime_chapters.retag',stop_writing):backfill.run_pass()
        self.assertEqual(lib.state(backfill)[0],'pending');self.assert_unchanged(backfill)
        # Stopped after the proof (the new file written and proven, not yet renamed): a new run finishes it.
        backfill=lib.backfill()
        with patch.object(series_backfill.SeriesBackfill,'resume',lambda self,job_id:None):backfill.run_pass()
        self.assertEqual(lib.state(backfill)[0],'written');self.assertEqual(len(lib.temps()),1);self.assertEqual(sha(lib.path),lib.original)
        restarted=lib.backfill();restarted.run_pass()
        self.assertEqual(lib.state(restarted)[0],'done');self.assertTrue(lib.target.exists());self.assertFalse(lib.path.exists());self.assertEqual(lib.temps(),[])

    def test_restart_after_the_rename_records_it_and_removes_the_former_file(self):
        lib=self.lib;backfill=lib.backfill()
        with patch.object(series_backfill.SeriesBackfill,'catalog',side_effect=sqlite3.OperationalError('database is locked')):backfill.run_pass()
        self.assertEqual(lib.state(backfill)[0],'renamed','a busy catalog waits: the book keeps its renamed state')
        self.assertTrue(lib.target.exists() and lib.path.exists());self.assertEqual(json.loads(lib.row()['output'])['final_path'],str(lib.path),'still the former record, still valid')
        self.assertTrue(lib.merge()._output_valid(json.loads(lib.row()['output'])))
        restarted=lib.backfill();restarted.clock=lambda:backfill.entry(lib.job_id)['record']['next_attempt']+1;restarted.run_pass()
        self.assertEqual(lib.state(restarted)[0],'done');self.assertFalse(lib.path.exists())
        self.assertTrue(lib.merge()._output_valid(json.loads(lib.row()['output'])))
        # A catalog refusal preserves both full copies for inspection; deleting a
        # replacement here could lose the only playable file if the old changed.
        lib2=Library(Path(self.temp.name)/'second');backfill=lib2.backfill()
        with patch.object(series_backfill.SeriesBackfill,'catalog',side_effect=series_backfill.Held('The book changed meanwhile')):backfill.run_pass()
        state,reason=lib2.state(backfill);self.assertEqual(state,'held');self.assertIn('The book changed meanwhile',reason)
        self.assertEqual(sha(lib2.path),lib2.original);self.assertTrue(lib2.target.exists());self.assertEqual(lib2.temps(),[])

    def park(self,state):
        """Leave a real proven two-second audiobook at a chosen crash checkpoint."""
        lib=self.lib;backfill=lib.backfill()
        if state=='renamed':
            with patch.object(SeriesBackfill,'catalog',side_effect=sqlite3.OperationalError('busy')):backfill.run_pass()
        else:
            real=SeriesBackfill.catalog
            def committed(self,job_id,record):
                real(self,job_id,record)
                raise sqlite3.OperationalError('crash after catalog commit')
            with patch.object(SeriesBackfill,'catalog',committed):backfill.run_pass()
        self.assertEqual(lib.state(backfill)[0],state)
        self.assertTrue(lib.path.exists() and lib.target.exists())
        return backfill

    def test_recovery_missing_replacement_preserves_original_at_both_checkpoints(self):
        for state in ('renamed','cataloged'):
            with self.subTest(state=state):
                # Each subcase has its own catalog and real audiobook.
                self.lib=Library(Path(self.temp.name)/state)
                lib=self.lib;backfill=self.park(state);lib.target.unlink()
                lib.backfill().resume(lib.job_id)
                self.assertEqual(lib.state(backfill)[0],'held');self.assertEqual(sha(lib.path),lib.original)

    def test_recovery_same_size_corrupt_replacement_with_restored_time_preserves_original(self):
        for state in ('renamed','cataloged'):
            with self.subTest(state=state):
                self.lib=Library(Path(self.temp.name)/state)
                lib=self.lib;backfill=self.park(state);stat=lib.target.stat()
                data=bytearray(lib.target.read_bytes());data[-20]^=1;lib.target.write_bytes(data)
                os.utime(lib.target,ns=(stat.st_atime_ns,stat.st_mtime_ns))
                lib.backfill().resume(lib.job_id)
                self.assertEqual(lib.state(backfill)[0],'held');self.assertEqual(sha(lib.path),lib.original)
                self.assertTrue(lib.target.exists(),'uncertain changed replacement is retained')

    def test_same_size_changed_old_is_never_deleted(self):
        lib=self.lib;backfill=self.park('cataloged')
        data=bytearray(lib.path.read_bytes());data[-20]^=1;lib.path.write_bytes(data);changed=sha(lib.path)
        lib.backfill().resume(lib.job_id)
        self.assertEqual(lib.state(backfill)[0],'held');self.assertEqual(sha(lib.path),changed)
        self.assertTrue(lib.merge()._output_valid(json.loads(lib.row()['output'])))

    def test_identical_bytes_at_replaced_old_identity_are_kept(self):
        lib=self.lib;backfill=self.park('cataloged');data=lib.path.read_bytes()
        # Keep the former identity alive so the filesystem cannot recycle it.
        lib.path.rename(lib.path.with_suffix('.saved'));lib.path.write_bytes(data)
        lib.backfill().resume(lib.job_id)
        self.assertEqual(lib.state(backfill)[0],'held');self.assertEqual(sha(lib.path),lib.original)
        self.assertTrue(lib.target.exists())

    def test_cataloged_recovery_finishes_with_proven_replacement(self):
        lib=self.lib;backfill=self.park('cataloged');digest=sha(lib.target)
        lib.backfill().resume(lib.job_id)
        self.assertEqual(lib.state(backfill),('done',''));self.assertFalse(lib.path.exists())
        self.assertEqual(sha(lib.target),digest)

    def test_disposition_crash_recovery_keeps_proven_replacement(self):
        lib=self.lib;backfill=self.park('cataloged');real=backfill._set
        def crash(job_id,state,*args,**kwargs):
            if state=='done':raise RuntimeError('crash after exact disposal')
            return real(job_id,state,*args,**kwargs)
        with patch.object(backfill,'_set',crash),self.assertRaises(RuntimeError):backfill.resume(lib.job_id)
        self.assertFalse(lib.path.exists());self.assertTrue(lib.target.exists())
        lib.backfill().resume(lib.job_id);self.assertEqual(lib.state(backfill),('done',''))

    def test_replacement_and_ancestry_remain_protected_during_old_disposal(self):
        lib=self.lib;backfill=self.park('cataloged');real=series_backfill.VerifiedFile.dispose;blocked=[]
        def dispose(handle,**kwargs):  # 0.31.3: the late writes pass remote_legacy (the NAS method)
            for action in (lambda:lib.target.unlink(),lambda:lib.target.write_bytes(b'changed'),
                           lambda:lib.path.rename(lib.path.with_suffix('.swapped')),
                           lambda:lib.path.parent.rename(lib.path.parent.with_name('swapped-parent'))):
                try:action()
                except OSError:blocked.append(True)
                else:self.fail('A held replacement/original/ancestor was mutable during disposition')
            return real(handle,**kwargs)
        with patch.object(series_backfill.VerifiedFile,'dispose',dispose):backfill.resume(lib.job_id)
        self.assertEqual(blocked,[True]*4);self.assertEqual(lib.state(backfill),('done',''))
        self.assertTrue(lib.merge()._output_valid(json.loads(lib.row()['output'])))

    def assert_unchanged_lib(self,lib):
        self.assertEqual(sha(lib.path),lib.original);self.assertFalse(lib.target.exists());self.assertEqual(lib.temps(),[])

    def test_a_scan_never_catalogs_the_new_file_while_it_is_written(self):
        from scanner import Inventory
        from test_name_write_031 import Book
        book=Book(self);book.approve()
        for lib,writer in ((self.lib,self.lib.backfill()),(book.lib,book.writer)):
            with self.subTest(writer=writer.LEDGER):
                with connect(lib.db) as db:
                    db.execute('ALTER TABLE book_groups ADD COLUMN root TEXT')
                    db.execute('ALTER TABLE book_groups ADD COLUMN evidence TEXT')
                # Use a source containing the published book, as in legacy layouts.
                root=str(lib.root)
                inventory=Inventory(lib.db,{'Audiobooks':root},reader=lambda *args:{'title':'fixture'})
                seen=[]
                own=writer._own_temporary
                def scan(path):
                    with connect(lib.db) as db:
                        db.execute("INSERT OR IGNORE INTO jobs(root,label,generation,state) VALUES(?,'Audiobooks',1,'scanning')",(root,))
                        db.execute("INSERT OR REPLACE INTO queue VALUES(?,1,?,0,'running')",(root,str(path)))
                    with connect(lib.db) as db:inventory._file(db,'Audiobooks',root,1,str(path))
                    with connect(lib.db) as db:return bool(db.execute('SELECT 1 FROM files WHERE path=?',(str(path),)).fetchone())
                def watch(job_id,temp,record,stream):
                    with connect(lib.db) as db:
                        self.assertIsNone(db.execute('SELECT 1 FROM owned_artifacts WHERE path=?',(str(temp),)).fetchone())
                    peer=lib.root/'other'/temp.name;peer.parent.mkdir();peer.write_bytes(b'unrelated')
                    seen.append((scan(temp),scan(peer)))  # exclusively created, still unclaimed
                    own(job_id,temp,record,stream)
                    seen.append((scan(temp),peer.read_bytes()))
                with patch.object(writer,'_own_temporary',watch):writer.run_pass()
                self.assertEqual(seen,[(False,True),(False,b'unrelated')])
                later=lib.path.parent/(writer.TEMP_PREFIX+lib.job_id+'.m4b')
                with later.open('xb') as stream:stream.write(b'later occupant')
                self.assertTrue(scan(later),'a completed ledger cannot reserve a later arrival')

    def test_progress_row_values(self):
        lib=self.lib;backfill=lib.backfill();seen=[]
        real=series_backfill.SeriesBackfill.apply
        def watch(self,job_id,found):seen.append(self.status());return real(self,job_id,found)
        with patch.object(series_backfill.SeriesBackfill,'apply',watch):backfill.run_pass()
        # 0.31.0 step 4b: done and total are the whole look-up's (one book, not settled yet); the pass's own and the pacing
        # flag are new keys beside them.
        self.assertEqual(seen,[{'title':TITLE,'done':0,'total':1,'step':'updating','pass_done':0,'pass_total':1,'pacing':False}]);self.assertIsNone(backfill.status())
        from web_server import activities
        rows=activities({'series_update':{'title':TITLE,'done':3,'total':38,'step':'updating'}},None,None,None,{},now_ms=1)
        self.assertEqual([(r['kind'],r['subject'],r['done'],r['total'],r['unit']) for r in rows],[('series',TITLE,3,38,'books')])

class SchedulingTests(unittest.TestCase):
    def test_negative_research_retries_once_after_policy_or_local_generation_changes(self):
        generation=[None];self.backfill.research=SimpleNamespace(local_generation=lambda:generation[0])
        self.backfill.lookup=Mock(return_value=None)
        self.backfill._set('0','none',record={})
        self.backfill.run_pass();self.assertEqual(self.backfill.lookup.call_count,2,'legacy negatives get the new sources once')
        self.backfill.run_pass();self.assertEqual(self.backfill.lookup.call_count,2,'pending local index is not a hot retry')
        generation[0]='a'*64;self.backfill.run_pass();self.assertEqual(self.backfill.lookup.call_count,4,'activation reopens each previously pending negative once')
        self.backfill.run_pass();self.assertEqual(self.backfill.lookup.call_count,4)
        generation[0]=None;self.backfill.run_pass();self.assertEqual(self.backfill.lookup.call_count,4,'temporarily unavailable registry does not masquerade as new data')
        generation[0]='b'*64;self.backfill.run_pass();self.assertEqual(self.backfill.lookup.call_count,6,'new corrected/expanded coverage gets one fair pass')
        for state in ('done','held','skipped'):
            self.backfill._set('0',state,record={});self.assertNotIn('0',[row['job_id'] for row in self.backfill.candidates()])
    """Actual SQLite scheduler with private no-media jobs; no network or library paths."""
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory(dir=AREA);self.addCleanup(self.temp.cleanup)
        self.base=Path(self.temp.name);self.db=self.base/'catalog.sqlite3';self.now=[1000.0]
        with connect(self.db) as db:
            db.execute('CREATE TABLE audio_jobs(job_id TEXT,manifest TEXT,output TEXT,state TEXT,created TEXT,updated TEXT)')
            for index,title in enumerate(('Old standalone','Later matching book')):
                manifest={'candidate_id':str(index),'metadata':{'title':title,'canonical_author':'Exact Author','series':''}}
                db.execute('INSERT INTO audio_jobs VALUES(?,?,?,?,?,?)',(str(index),json.dumps(manifest),'{}','completed',str(index),str(index)))
        merge=SimpleNamespace(inventory=SimpleNamespace(database=self.db),stage_root=self.base/'stage')
        self.backfill=SeriesBackfill(merge,research=SimpleNamespace(),clock=lambda:self.now[0]);self.backfill.unsafe=lambda *_:''

    def test_fantlab_wait_does_not_block_later_goodreads_and_due_time_survives_restart(self):
        from public_research import ResearchWait
        calls=[]
        def goodreads(title,*args):
            calls.append(('goodreads',title))
            return {'provider':'goodreads','name':'Verified series','number':'10','source_url':'https://www.goodreads.com/series/1'} if title.startswith('Later') else None
        def fantlab(title,*args):
            calls.append(('fantlab',title));raise ResearchWait('api.fantlab.ru','Hourly allowance reached',1600,'app_limit','host')
        self.backfill.research=SimpleNamespace(_series_goodreads=goodreads,_series_fantlab=fantlab,_series_wikidata=lambda *a:None,_series_publisher=lambda *a:None,_series_litres=lambda *a:None)
        applied=[]
        self.backfill.apply=lambda job,found:(applied.append((job,found)),self.backfill._set(job,'done'))
        self.backfill.run_pass()
        self.assertEqual([job for job,_ in applied],['1']);self.assertEqual(calls,[('goodreads','Old standalone'),('fantlab','Old standalone'),('goodreads','Later matching book')])
        entry=self.backfill.entry('0');self.assertEqual(entry['state'],'deferred');self.assertEqual(entry['record']['next_attempt'],1600)
        self.assertEqual(entry['record']['waits'][0]['source'],'api.fantlab.ru');self.assertIn('Hourly allowance',entry['reason'])
        restarted=SeriesBackfill(self.backfill.merge,research=self.backfill.research,clock=lambda:self.now[0])
        self.assertEqual(restarted.candidates(),[],'future deferred book stays asleep after process restart')
        self.now[0]=1601;self.assertEqual([row['job_id'] for row in restarted.candidates()],['0'])
        self.assertEqual(self.backfill._next_wait(),30,'minimum wait prevents a hot loop')

    def test_idle_wait_keeps_found_receipts_without_researching_the_same_book_again(self):
        # lookup()'s answer: a series the one rule judged certain (number_from); one kept without it is looked up again (Senua's 0.31.0 M3).
        found={'provider':'goodreads','name':'S','number':'10','number_from':'source','source_url':'https://www.goodreads.com/series/1','receipts':[{'sha256':'a'*64,'retrieved_utc':'1970-01-01T00:16:40Z'}]}
        self.backfill.lookup=Mock(return_value=found)
        def busy(*_):raise series_backfill.Later('Conversion is running',1060)
        self.backfill.apply=busy;self.backfill.run_pass()
        self.assertEqual(self.backfill.lookup.call_count,2)
        self.assertEqual(self.backfill.entry('0')['record']['found']['receipts'],found['receipts'])
        self.backfill.run_pass();self.assertEqual(self.backfill.lookup.call_count,2,'no repeated lookups before due')
        self.now[0]=1061;self.backfill.apply=lambda job,value:self.backfill._set(job,'done',record={'used':value})
        self.backfill.run_pass();self.assertEqual(self.backfill.lookup.call_count,2,'ready findings are reused after the idle wait')
        self.assertEqual(self.backfill.entry('1')['state'],'done')

    def test_repeated_busy_deferrals_do_not_renew_evidence_freshness(self):
        # lookup()'s answer: a series the one rule judged certain (number_from); one kept without it is looked up again (Senua's 0.31.0 M3).
        found={'provider':'goodreads','name':'S','number':'10','number_from':'source','source_url':'https://www.goodreads.com/series/1','receipts':[{'sha256':'a'*64,'retrieved_utc':'1970-01-01T00:16:40Z'}]}
        self.backfill.lookup=Mock(return_value=found)
        def busy(*_):raise series_backfill.Later('Conversion is running',self.now[0]+60)
        self.backfill.apply=busy;self.backfill.run_pass();original_at=self.backfill.entry('0')['record']['found_at']
        for day in range(1,8):
            self.now[0]=1000+day*86400;self.backfill.run_pass()
            self.assertEqual(self.backfill.entry('0')['record']['found_at'],original_at)
            self.assertEqual(self.backfill.lookup.call_count,2,'idle postponement must reuse, not redate, the bounded finding')
        self.now[0]=1000+8*86400;self.backfill.run_pass()
        self.assertEqual(self.backfill.lookup.call_count,4,'evidence older than seven days requires fresh provider lookup for both books')

    def test_old_cached_or_malformed_receipt_does_not_gain_a_fresh_seven_days(self):
        # lookup()'s answer: a series the one rule judged certain (number_from); one kept without it is looked up again (Senua's 0.31.0 M3).
        found={'provider':'goodreads','name':'S','number':'10','number_from':'source','source_url':'https://www.goodreads.com/series/1','receipts':[{'sha256':'a'*64,'retrieved_utc':'1970-01-01T00:16:40Z'}]}
        self.now[0]=1000+6*86400;self.backfill.lookup=Mock(return_value=found)
        def busy(*_):raise series_backfill.Later('Conversion is running',self.now[0]+60)
        self.backfill.apply=busy;self.backfill.run_pass()
        self.assertEqual(self.backfill.entry('0')['record']['found_at'],1000,'age is tied to cached provider retrieval')
        self.now[0]=1000+7*86400+1;self.backfill.run_pass()
        self.assertEqual(self.backfill.lookup.call_count,4,'cache nearing expiry was not granted a new seven-day window')
        self.assertEqual(self.backfill._finding_time({'receipts':[{'retrieved_utc':'broken'}]},self.now[0]),0)
        self.assertEqual(self.backfill._finding_time({'receipts':[{}]},self.now[0]),0)
        self.assertEqual(self.backfill._finding_time({'receipts':[{'sha256':'bad','retrieved_utc':'1970-01-01T00:16:40Z'}]},self.now[0]),0)

    def test_exhausted_first_candidate_budget_does_not_block_independent_cached_book(self):
        from public_research import ResearchWait
        budgets=[]
        def goodreads(title,author,stop,budget,result):
            budgets.append(budget)
            if title.startswith('Old'):
                budget['remaining']=0
                raise ResearchWait('www.goodreads.com','Candidate request bound reached',1600,'app_limit','candidate')
            # A cached response spends no reservation and remains usable while
            # another candidate exhausted its own six-request allowance.
            return {'provider':'goodreads','name':'Cached original sequence','number':'10','source_url':'https://www.goodreads.com/series/1'}
        def fantlab(title,author,partial,stop,budget,result):
            self.assertEqual(budget['remaining'],0)
            raise ResearchWait('api.fantlab.ru','Candidate request bound reached',1600,'app_limit','candidate')
        self.backfill.research=SimpleNamespace(_series_goodreads=goodreads,_series_fantlab=fantlab,_series_wikidata=lambda *a:None,_series_publisher=lambda *a:None,_series_litres=lambda *a:None)
        self.backfill.apply=lambda job,value:self.backfill._set(job,'done',record={'found':value})
        self.backfill.run_pass()
        self.assertEqual(self.backfill.entry('0')['state'],'deferred');self.assertEqual(self.backfill.entry('1')['state'],'done')
        self.assertIsNot(budgets[0],budgets[1]);self.assertEqual(budgets[1]['remaining'],6)

    def test_verified_no_series_is_final_but_changed_binding_cannot_reuse_an_idle_finding(self):
        self.backfill.lookup=Mock(return_value=None);self.backfill.run_pass();self.assertEqual(self.backfill.lookup.call_count,2)
        self.backfill.run_pass();self.assertEqual(self.backfill.lookup.call_count,2,'verified no-series answers are not hot-researched')
        for job in ('0','1'):self.assertEqual(self.backfill.entry(job)['state'],'none')
        manifest=json.loads(self.backfill._rows('SELECT manifest FROM audio_jobs WHERE job_id=?',('0',))[0]['manifest'])
        found={'provider':'goodreads','name':'Old finding','number':'10','source_url':'https://www.goodreads.com/series/1'}
        self.backfill._defer('0',series_backfill.Later('idle',1060),found,manifest=manifest)
        manifest['metadata']['title']='Changed title'
        with connect(self.db) as db:db.execute('UPDATE audio_jobs SET manifest=? WHERE job_id=?',(json.dumps(manifest),'0'))
        self.now[0]=1061;self.backfill.run_pass()
        self.assertEqual(self.backfill.lookup.call_count,3,'changed manifest must be researched again')
        self.assertEqual(self.backfill.lookup.call_args[0][0]['metadata']['title'],'Changed title')

    def test_aged_preferred_sequence_is_not_overwritten_by_conflicting_fallback(self):
        manifest=json.loads(self.backfill._rows('SELECT manifest FROM audio_jobs WHERE job_id=?',('0',))[0]['manifest'])
        preferred={'provider':'goodreads','name':'Original sequence','number':'10','source_url':'https://www.goodreads.com/series/1','receipts':[{'sha256':'a'*64,'retrieved_utc':'1970-01-01T00:16:40Z'}]}
        self.backfill._defer('0',series_backfill.Later('idle',1060),preferred,manifest=manifest)
        self.now[0]=1000+8*86400
        self.backfill.lookup=Mock(return_value={'provider':'fantlab','name':'Reissue sequence','number':'9','source_url':'https://fantlab.ru/work1'})
        self.backfill.apply=Mock();self.backfill.run_pass()
        entry=self.backfill.entry('0');self.assertEqual(entry['state'],'held');self.assertIn('conflicts',entry['reason'])
        self.assertEqual(entry['record']['found'],preferred,'preferred proof is retained for review')
        self.assertNotIn('0',[call.args[0] for call in self.backfill.apply.call_args_list])

    def test_deferral_preserves_recovery_checkpoint_and_unrelated_job_rows(self):
        record={'root':str(self.base),'old_identity':[1,2,3],'new_identity':[1,2,4],
                'old_sha256':'a'*64,'new_sha256':'b'*64,'parent_identity':[['parent',1,2,3]],'removal_intended':True}
        self.backfill._set('0','cataloged',record=record)
        before=self.backfill._rows('SELECT * FROM audio_jobs')
        self.backfill._defer('0',series_backfill.Later('Catalog busy',1060))
        entry=self.backfill.entry('0');self.assertEqual(entry['state'],'cataloged')
        for key,value in record.items():self.assertEqual(entry['record'][key],value)
        self.assertEqual(self.backfill._rows('SELECT * FROM audio_jobs'),before)

if __name__=='__main__':unittest.main()
