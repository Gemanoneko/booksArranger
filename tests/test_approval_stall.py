"""Real local HTTP, approval action worker, catalog and conversion worker fixtures."""
import contextlib
import hashlib
import json
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
import uuid
from pathlib import Path
from unittest.mock import patch

import audio_pipeline
from public_research import PublicClient, PublicResearch
from scanner import Inventory
from scan_wait import finish_scan
from web_server import BrowserServer


class QueuedApprovalTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix='books-queued-approval-')
        self.addCleanup(tmp.cleanup)
        base = Path(tmp.name)
        self.source = base/'audio'
        self.sorted = base/'sorted'
        self.source.mkdir()
        self.sorted.mkdir()
        self.titles = ['Count Zero', 'Mona Lisa Overdrive']
        self.paths = {}
        self.destinations = {}
        self.digests = {}
        chapters=base/'chapters.txt'
        chapters.write_text(';FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=500\ntitle=Chapter One\n'
                            '[CHAPTER]\nTIMEBASE=1/1000\nSTART=500\nEND=900\ntitle=Chapter Two\n',encoding='utf-8')
        for title, number in zip(self.titles, (2,3)):
            source = self.source/title/(title+'.m4b')
            source.parent.mkdir(parents=True)
            chapter_input=['-f','ffmetadata','-i',str(chapters),'-map_chapters','1'] if title==self.titles[0] else []
            subprocess.run(
                [shutil.which('ffmpeg'),'-v','error','-nostdin','-f','lavfi','-i','sine=frequency=440:duration=1']
                +chapter_input+['-c:a','aac','-metadata','title='+title,
                 '-metadata','album='+title,'-metadata','artist=William Gibson',str(source)],
                check=True,timeout=15,creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0),
            )
            self.paths[title] = source
            self.digests[title] = hashlib.sha256(source.read_bytes()).hexdigest()
            self.destinations[title] = Path('Gibson William')/'Sprawl Trilogy'/f'Sprawl Trilogy - {number} - {title} - Gibson William.m4b'
        roots = {'Audiobooks':str(self.source),'Podcasts':str(base/'no-podcasts'),'Ebooks':str(base/'no-books')}
        self.inventory = Inventory(base/'catalog.sqlite3', roots, output_root=str(self.sorted))
        self.inventory.launch('Audiobooks')
        finish_scan(self.inventory)
        with patch.object(BrowserServer,'_start_background'):
            self.server = BrowserServer(('127.0.0.1',0), self.inventory)
        self.service = self.server.merge
        def offline(url,*args):
            raise AssertionError('unexpected fixture network access: '+url)
        self.service.automatic.research = PublicResearch(PublicClient(self.inventory.database,fetch=offline),leads=[])
        self.listener = threading.Thread(target=self.server.serve_forever,kwargs={'poll_interval':.02})
        self.listener.start()
        self.addCleanup(self.close)
        self.assertEqual(self.post('/api/audiobook/pause',{})[0],200)
        rows = self.inventory.candidates('Audiobooks')['rows']
        self.payloads = {}
        for title, number in zip(self.titles, ('2','3')):
            row = next(row for row in rows if row['members'][0]['path']==str(self.paths[title]))
            payload = dict(library='Audiobooks',id=row['id'],revision=row['revision'],title=title,
                           author='William Gibson',names={'series':'Sprawl Trilogy','number':number})
            status, data = self.post('/api/candidate/approve-preview', payload)
            self.assertEqual(status, 200, data)
            self.assertEqual(Path(data['preview']['path']), self.destinations[title], data)
            self.assertFalse(data['preview']['taken'])
            self.payloads[title] = dict(payload,path=data['preview']['path'],fingerprint=row['fingerprint'])

    def close(self):
        self.server.shutdown()
        self.listener.join(2)
        self.server.actions.close()
        self.server.server_close()

    def post(self, path, data):
        request = urllib.request.Request(f'http://127.0.0.1:{self.server.server_port}'+path,json.dumps(data).encode(),
            {'Content-Type':'application/json','X-Books-Token':self.server.token})
        try:
            with urllib.request.urlopen(request,timeout=3) as reply:
                return reply.status,json.load(reply)
        except urllib.error.HTTPError as error:
            with error:
                return error.code,json.load(error)

    def wait(self, ready, description, seconds=7):
        until = time.monotonic()+seconds
        while time.monotonic()<until:
            found = ready()
            if found:
                return found
            time.sleep(.025)
        self.fail(description)

    def approve(self,title,**submission):
        status, body = self.post('/api/candidate/approve',dict(self.payloads[title],queue=True,label=title,**submission))
        self.assertEqual(status,202,body)
        return body

    def outcomes(self,count):
        found = self.server.actions.view()['queue_outcomes']
        return found if len(found)==count else None

    def jobs(self):
        return self.service.jobs.status()['jobs']

    def verify_pending_and_start(self,titles):
        jobs = self.jobs()
        self.assertEqual(self.service.jobs_now()['state'],'Paused')
        self.assertEqual([job['state'] for job in jobs],['pending']*len(titles))
        self.assertEqual(len(jobs),len(titles))
        self.assertEqual({job['manifest']['metadata']['title']: Path(job['manifest']['destination'])
                          for job in jobs}, {title:self.sorted/path for title,path in self.destinations.items() if title in titles})
        if self.titles[0] in titles:
            first=next(job for job in jobs if job['manifest']['metadata']['title']==self.titles[0])
            self.assertEqual([chapter['title'] for chapter in first['manifest']['source_chapters']],['Chapter One','Chapter Two'])
        observed=[]
        finished=threading.Event()
        def started(manifest,stop,checkpoint):
            row=next(job for job in self.jobs() if job['job_id']==manifest['job_id'])
            observed.append((manifest['metadata']['title'],row['state'],row['stage'],row['attempt_id']))
            if len(observed)==len(titles):
                finished.set()
            raise ValueError('fixture ended after real worker admission, before publication')
        with patch.object(self.service.jobs,'runner',side_effect=started):
            time.sleep(.15)
            self.assertEqual(observed,[])
            status,data=self.post('/api/audiobook/resume',{})
            self.assertEqual(status,200,data)
            self.assertTrue(finished.wait(10),(observed,self.jobs()))
            self.wait(lambda:all(job['state']=='needs attention' for job in self.jobs()),'synthetic attempts did not exit cleanly')
        self.assertEqual([row[:3] for row in observed],[(title,'running','checking sources') for title in titles])
        self.assertTrue(all(row[3] for row in observed))
        self.assertEqual(len(self.jobs()),len(titles))
        self.assertEqual({title:hashlib.sha256(path.read_bytes()).hexdigest() for title,path in self.paths.items()},self.digests)

    def test_transient_operation_lock_shows_actionable_phase_then_both_approvals_start_only_after_resume(self):
        receipt=dict(request_id=str(uuid.uuid4()),request_expires=int(time.time()*1000)+60000)
        acquired=[]
        original=self.service._answer_english_spelling
        def after_commit(*args):
            def acquire_guards():
                with contextlib.ExitStack() as stack:
                    for lock in (self.service.operation_lock,self.service.reviews.lock,self.inventory.group_lock):
                        if not lock.acquire(blocking=False):
                            return
                        stack.callback(lock.release)
                    acquired.append(True)
            contender=threading.Thread(target=acquire_guards)
            contender.start()
            contender.join(1)
            return original(*args)
        with patch.object(self.service,'_answer_english_spelling',side_effect=after_commit):
            with self.service.operation_lock:
                first=self.approve(self.titles[0],**receipt)
                def entered():
                    running=self.server.actions.view()['queue_running']
                    return running if running and self.service.__dict__.get('_foreground_waiters') and running.get('step')!='saving_queue' else None
                running=self.wait(entered,'head did not enter the action worker')
                self.assertEqual(self.approve(self.titles[0],**receipt)['id'],first['id'])
                self.approve(self.titles[1])
                view=self.server.actions.view()
                self.assertEqual(view['queued_actions'][0]['title'],self.titles[1])
                self.assertEqual(self.jobs(),[])
            outcomes=self.wait(lambda:self.outcomes(2),'both approval actions did not finish')
        self.assertEqual(acquired,[True,True])
        self.assertEqual([(item['title'],item['result']) for item in outcomes],[(title,'done') for title in self.titles])
        self.assertEqual(self.approve(self.titles[0],**receipt)['outcome']['answer']['job_id'],outcomes[0]['answer']['job_id'])
        self.verify_pending_and_start(self.titles)
        self.assertEqual(running.get('step'),'waiting_operation',running)

    def test_still_busy_catalog_refuses_direct_approval_before_mutation(self):
        with self.service.inventory.group_lock,patch('merge_service.APPROVAL_ADMISSION_SECONDS',.25):
            start=time.monotonic()
            status,data=self.post('/api/candidate/approve',self.payloads[self.titles[0]])
            self.assertLess(time.monotonic()-start,1.5)
            self.assertEqual((status,data['code']),(409,'approval_busy'),data)
            self.assertIsNone(data['row'])
            self.assertIn('Try Approve again',data['error'])
            self.assertEqual(self.jobs(),[])
        self.approve(self.titles[0])
        self.wait(lambda:self.outcomes(1),'approval did not proceed after catalog release')
        self.verify_pending_and_start(self.titles[:1])

    def test_head_owned_source_timeout_is_typed_and_the_next_approval_starts_once(self):
        real_probe=audio_pipeline.probe
        reached=threading.Event()
        def probe(path,cache,stop):
            if Path(path)!=self.paths[self.titles[0]]:
                return real_probe(path,cache,stop)
            reached.set()
            return audio_pipeline.run_owned([sys.executable,'-B','-c','import time;time.sleep(30)'],cache,stop,deadline=.75)
        with patch.object(audio_pipeline,'probe',side_effect=probe):
            self.approve(self.titles[0])
            self.assertTrue(reached.wait(5))
            self.approve(self.titles[1])
            outcomes=self.wait(lambda:self.outcomes(2),'isolated owned source timeout did not free the action queue')
        self.assertEqual([(item['title'],item['result']) for item in outcomes],
                         [(self.titles[0],'refused'),(self.titles[1],'done')],outcomes)
        self.verify_pending_and_start(self.titles[1:])
        self.assertEqual(outcomes[0]['code'],'approval_source_timeout')
        self.assertIn('Check',outcomes[0]['error'])


    def test_head_chapter_timeout_rolls_back_approved_checkpoint_before_refusal(self):
        first,following=self.titles
        real_plan=self.service.reviews.source_chapter_plan
        checkpoint_seen=[]
        def plan(row,member,source,stop,*,joined):
            approved=self.service.reviews._context(row).get('metadata_approved')
            if Path(member['path'])!=self.paths[first] or approved is not True:
                return real_plan(row,member,source,stop,joined=joined)
            checkpoint_seen.append(approved)
            return audio_pipeline.run_owned([sys.executable,'-B','-c','import time;time.sleep(30)'],
                                            self.service.reviews.cache,stop,deadline=.5)
        with patch.object(self.service.reviews,'source_chapter_plan',side_effect=plan):
            self.approve(first)
            self.approve(following)
            outcomes=self.wait(lambda:self.outcomes(2),'owned chapter deadline did not free the next approval')
        self.assertEqual(checkpoint_seen,[True])
        self.assertEqual(outcomes[0]['code'],'approval_source_timeout')
        self.assertIn('The chapter check timed out',outcomes[0]['error'])
        self.assertEqual(outcomes[1]['result'],'done')
        candidate=self.service.reviews._row('Audiobooks',self.payloads[first]['id'])
        context=self.service.reviews._context(candidate)
        self.assertFalse(context['metadata_approved'])
        self.assertNotIn('automatic_approval',context)
        self.verify_pending_and_start([following])


if __name__ == '__main__':
    unittest.main(verbosity=2)
