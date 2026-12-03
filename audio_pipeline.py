"""Owned immutable-source M4B staging and strict validation; no source rewrites."""
import hashlib,json,math,os,re,shutil,subprocess,time,uuid,threading,contextlib,struct,errno,sys
from pathlib import Path
from fractions import Fraction
from native_io import DirectoryBoundary,publish_no_replace,BoundaryError,ordinary,ProtectedFiles,OwnedProcessJob,VerifiedFile
from storage_relocation_native import managed_read_path

from encoding_policy import PROFILE, LEGACY_PROFILE, freeze_policy, choose_encoding, AUTOMATIC_PROFILE, freeze_automatic_policy, choose_automatic_encoding
from quicktime_chapters import normalize
from metadata import audiobook_sort_title
import m4b_preservation
import m4b_repair
import mp3_tag_repair
import source_proofs
MAX_IMAGE=8*1024*1024
PRESERVATION_CANDIDATE_NAME='checked.m4b'
INPUT_FORMATS={'.mp3':'mp3','.m4a':'mov','.m4b':'mov','.aac':'aac','.flac':'flac','.ogg':'ogg','.opus':'ogg','.wav':'wav','.wma':'asf','.png':'image2','.jpg':'image2','.jpeg':'image2'}

class Paused(InterruptedError):pass
class ValidationError(ValueError):pass
class SourceDecodeError(ValidationError):
    """A native strict-decode failure bound to one original included source.

    Staging aliases never identify a source to the user. The plain diagnostic can be
    journaled without reconstructing an exception; consumers bind it to the manifest.
    """
    def __init__(self,source_path,source_index,source_count,error):
        self.code='source_decode_failed';self.source_path=source_path
        self.source_index=source_index;self.source_count=source_count;self.detail=str(error)[-2000:]
        self.media_decode_failed=True
        if getattr(error,'tag_repair_checked',False) is True:self.tag_repair_checked=True
        self.source_diagnostic=self.to_dict()
        super().__init__(f'Source {source_index+1} of {source_count} failed full audio decoding: {source_path}: {self.detail}')
    def to_dict(self):
        return {'schema':'source-decode-failed-v1','code':self.code,'source_path':self.source_path,
            'source_index':self.source_index,'source_count':self.source_count,'detail':self.detail}
class ChapterValidationError(ValidationError):
    """Actionable chapter failure; structured fields survive the row's UI boundary."""
    def __init__(self,diagnostic):
        self.chapter_diagnostic=diagnostic
        title=diagnostic.get('chapter_title')
        chapter=f'chapter “{title}”' if title else f"chapter {diagnostic.get('chapter_id',diagnostic.get('chapter_index'))}"
        reason={'unreadable_time':'has an unreadable time','start_before_audio':'starts before the audio',
          'end_not_after_start':'has an end at or before its start','overlap':'overlaps the previous chapter',
          'start_beyond_audio':'starts beyond the audio','end_exceeds_audio':'ends beyond the audio',
          'invalid_title':'has an invalid title','complete_audio_unverified':'complete audio could not be verified',
          'source_changed':'source changed during chapter verification'}.get(diagnostic['predicate'],diagnostic['predicate'])
        detail=f"{diagnostic['file']}, {chapter}: {reason}"
        if diagnostic['predicate']=='overlap' and diagnostic.get('previous_chapter_title'):
            detail+=f" “{diagnostic['previous_chapter_title']}”"
        detail+=f" (start {diagnostic.get('start')} s, end {diagnostic.get('end')} s, audio {diagnostic.get('duration')} s)"
        if diagnostic.get('reason'):detail+=': '+diagnostic['reason']
        super().__init__(detail)
class MediaTimeout(TimeoutError):
    """A media operation (probe, hash, decode, encode) ran past its deadline: a busy machine or a slow library drive, so
    transient (0.22.2). Automatic processing tries the book again by itself; every TimeoutError handler still catches it."""

def digest(path,stop=None,on_bytes=None):
    value=hashlib.sha256()
    with open(path,'rb') as stream:
        while block:=stream.read(1024*1024):
            if stop is not None and stop.is_set():raise Paused('Operation paused; this book will restart')
            value.update(block)
            if on_bytes is not None:on_bytes(len(block))
    return value.hexdigest()


class StepProgress:
    """Measured progress of one pipeline step, sent as {'progress': ...} through the attempt's progress callback.

    Reports are throttled (at most two a second, plus forced boundaries) and only describe work;
    they never decide anything. unit is bytes, seconds (of audio) or files; item/items name the track.
    """
    def __init__(self,report,phase,total,unit,items=None,clock=time.monotonic):
        self.report=report;self.phase=phase;self.total=float(total or 0);self.unit=unit;self.items=items;self.clock=clock;self.sent=None
    def update(self,completed,item=None,force=False):
        if self.report is None or not math.isfinite(self.total) or self.total<=0:return
        now=self.clock()
        if not force and self.sent is not None and now-self.sent<.5:return
        self.sent=now
        completed=min(self.total,max(0.0,float(completed)))
        value={'phase':self.phase,'completed':completed,'total':self.total,'unit':self.unit}
        if self.unit=='files':
            # Whole files only ("2 of 17 files"); the bar still moves within a track by the fraction.
            value.update(completed=float(math.floor(completed)),fraction=completed/self.total)
        if self.items:value.update(item=max(1,min(self.items,int(item or 1))),items=self.items)
        try:self.report(value)
        except Exception:pass  # Progress display only: a failed report never fails the step.


class PcmSeconds:
    """Decoded PCM telemetry counted as audio seconds (bytes / (rate x channels x sample width))."""
    def __init__(self,inner,rate,channels,width,on_seconds):
        self.inner=inner;self.per_second=rate*channels*width;self.on_seconds=on_seconds;self.bytes=0
    def feed(self,raw):
        self.inner.feed(raw);self.bytes+=len(raw)  # The proof itself still raises.
        if self.on_seconds is not None and self.per_second>0:
            try:self.on_seconds(self.bytes/self.per_second)
            except Exception:pass  # Progress display only.

def fingerprint(path):
    with open(path,'rb') as stream:item=os.fstat(stream.fileno())
    return {'size':item.st_size,'modified':str(item.st_mtime_ns)}

def same_source(item,stop,on_bytes=None):
    # A later check in the same attempt skips the re-read only on an identical size/ns mtime/volume/file ID (source_proofs).
    before=source_proofs.stat_of(item['path'])
    if {'size':before.st_size,'modified':str(before.st_mtime_ns)}!={'size':item['size'],'modified':str(item['modified'])}:
        raise ValidationError('Source changed — review required: '+item['path'])
    if source_proofs.unchanged(item['path'],item['sha256'],before):
        if on_bytes is not None:on_bytes(int(item['size']))  # the measured step is satisfied without re-reading
        return
    if digest(item['path'],stop,on_bytes)!=item['sha256']:
        raise ValidationError('Source changed — review required: '+item['path'])
    source_proofs.remember(item['path'],item['sha256'],before,source_proofs.stat_of(item['path']))

def copy_owned(source,destination,expected,stop,on_bytes=None):
    destination=Path(destination)
    plan_generated(destination)
    value=hashlib.sha256()
    with open(source,'rb') as incoming,open(destination,'xb') as outgoing:
        while block:=incoming.read(1024*1024):
            if stop.is_set():raise Paused('Operation paused; this book will restart')
            outgoing.write(block);value.update(block)
            if on_bytes is not None:on_bytes(len(block))
        outgoing.flush();os.fsync(outgoing.fileno())
    if value.hexdigest()!=expected:raise ValidationError('Copied bytes do not match the approved source/output hash')


_ARTIFACTS=threading.local()
@contextlib.contextmanager
def generated_artifacts(stage, observer=None, attempt_context=None):
    if attempt_context is not None:attempt_context['entered']=True
    previous=getattr(_ARTIFACTS,'current',None)
    receipts={};closure={'safe':True}
    # [4]: working repairs of this attempt by (source path, sha256); [5]: the damaged-part repair plan (0.30.0, _plan_part_repairs).
    _ARTIFACTS.current=(Path(stage),receipts,observer,closure,{},{})
    try:yield receipts
    finally:
        error=sys.exc_info()[1]
        _ARTIFACTS.current=previous
        if observer is not None:
            try:
                captured=observer.closed(Path(stage),producer_closed=closure['safe'])
                if captured:receipts.update(captured)
            except Exception:
                if error is None:raise  # Never replace the original conversion failure.


def plan_generated(path):
    current=getattr(_ARTIFACTS,'current',None)
    if current and current[2] is not None and Path(path).parent==current[0]:
        current[2].planned(current[0],Path(path))


def uncertain_producer():
    current=getattr(_ARTIFACTS,'current',None)
    if current:current[3]['safe']=False


@contextlib.contextmanager
def closed_media_job(process):
    owner=OwnedProcessJob(process)
    try:owner.__enter__()
    except BaseException:
        uncertain_producer();raise
    try:yield owner
    finally:
        try:owner.__exit__(*sys.exc_info())
        except BaseException:
            uncertain_producer();raise


def remember_generated(path,sha256,size):
    current=getattr(_ARTIFACTS,'current',None)
    if current and Path(path).parent==current[0]:
        current[1][Path(path).name]={'sha256':sha256,'size':size}

def producer_bytes(stream,path):
    # Read the generator's CREATE_NEW descriptor, never reopen a possibly replaced name.
    stream.flush();os.fsync(stream.fileno());before=os.fstat(stream.fileno());stream.seek(0);raw=stream.read()
    after=os.fstat(stream.fileno());named=Path(path).stat()
    key=lambda s:(s.st_dev,s.st_ino,s.st_size,s.st_mtime_ns)
    if key(before)!=key(after) or key(after)!=key(named):raise ValidationError('Generated artifact identity changed')
    remember_generated(path,hashlib.sha256(raw).hexdigest(),len(raw))
    return raw

def write_generated(path,text):
    plan_generated(path)
    raw=text.encode('utf-8')
    with open(path,'xb') as stream:
        stream.write(raw);stream.flush();os.fsync(stream.fileno())
        remember_generated(path,hashlib.sha256(raw).hexdigest(),len(raw))

class EncodingProgress:
    """Bounded FFmpeg machine telemetry; measurements describe encoding only."""
    def __init__(self,total,callback):
        self.total=total if isinstance(total,(int,float)) and math.isfinite(total) and total>0 else None
        self.callback=callback;self.pending=b'';self.last=0.0
    def feed(self,raw):
        self.pending=(self.pending+raw)[-65536:]
        lines=self.pending.split(b'\n');self.pending=lines.pop()
        for line in lines:
            if not line.startswith(b'out_time_us=') or self.total is None:continue
            try:seconds=int(line.split(b'=',1)[1])/1000000
            except (ValueError,OverflowError):continue
            if seconds<0:continue
            seconds=min(self.total,max(self.last,seconds));self.last=seconds
            try:self.callback({'phase':'encoding','completed':seconds,'total':self.total})
            except Exception:pass  # Progress display only: it never fails the media operation.

def run_owned(arguments,directory,stop,deadline=300,max_output=8*1024*1024,telemetry=None,diagnostic=None):
    """Owned child cancellation; bounded diagnostics and transient encoding pipe."""
    directory=Path(directory);token=uuid.uuid4().hex
    stdout=directory/(token+'.stdout');stderr=directory/(token+'.stderr')
    plan_generated(stdout);plan_generated(stderr)
    with open(stdout,'x+b') as out,open(stderr,'x+b') as err:
        process=subprocess.Popen(arguments,stdin=subprocess.DEVNULL,stdout=subprocess.PIPE if telemetry else out,stderr=err,
            shell=False,creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0)|getattr(subprocess,'BELOW_NORMAL_PRIORITY_CLASS',0)|4)
        process._books_suspended=True
        started=time.monotonic();drain=None;failure=[]
        def consume():
            try:
                while block:=process.stdout.read1(65536):telemetry.feed(block)
            except Exception as error:failure.append(error)
        try:
            with closed_media_job(process):
                if telemetry:
                    drain=threading.Thread(target=consume,name='BooksArrangerEncodingProgress',daemon=True);drain.start()
                while process.poll() is None:
                    if stop.is_set():raise Paused('Audiobook operation paused; interrupted book restarts')
                    if time.monotonic()-started>deadline:raise MediaTimeout('Owned media operation exceeded its deadline')
                    if stdout.stat().st_size>max_output or stderr.stat().st_size>1024*1024:raise ValidationError('Media diagnostic output exceeded its limit')
                    if failure:raise ValidationError('Encoding progress stream failed') from failure[0]
                    time.sleep(.1)
        finally:
            try:
                if process.poll() is None:
                    process.terminate()
                    try:process.wait(timeout=3)
                    except subprocess.TimeoutExpired:process.kill();process.wait(timeout=3)
                if drain:
                    drain.join(3)
                    process.stdout.close()
                    if drain.is_alive():raise ValidationError('Owned encoding progress has not finished draining')
            except BaseException:
                uncertain_producer();raise
        if failure:raise ValidationError('Encoding progress stream failed') from failure[0]
        raw=producer_bytes(out,stdout);error=producer_bytes(err,stderr)
    if len(raw)>max_output or len(error)>1024*1024:raise ValidationError('Media diagnostic output exceeded its limit')
    # This point is reached only after normal owned-context exit and successful drain,
    # file closure and bounds. A media nonzero is distinct from ownership/I/O failure.
    if diagnostic is not None:diagnostic(mp3_tag_repair.completed_diagnostic(arguments,process.returncode,raw,error),raw,error)
    if process.returncode:raise ValidationError(error.decode('utf-8','replace')[-2000:] or 'Media operation failed')
    return raw

@contextlib.contextmanager
def owned_stream(arguments,directory,stop,deadline,write=False,read=False):
    """One owned media process streamed by the caller's own thread: its stdin is fed and/or its stdout read here.

    There is no drain thread and no join timeout. A watchdog ends the process on Pause/Stop, the
    deadline or runaway diagnostics, which also releases a blocked read or write, and that cause is
    raised. After the body the input is closed and the exit status checked; a failed cleanup marks
    the producer uncertain, exactly like run_owned.
    """
    directory=Path(directory);token=uuid.uuid4().hex
    stdout=directory/(token+'.stdout');stderr=directory/(token+'.stderr');plan_generated(stderr)
    if not read:plan_generated(stdout)
    with open(stderr,'x+b') as err,(contextlib.nullcontext() if read else open(stdout,'x+b')) as out:
        process=subprocess.Popen(arguments,stdin=subprocess.PIPE if write else subprocess.DEVNULL,stdout=subprocess.PIPE if read else out,stderr=err,
            shell=False,creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0)|getattr(subprocess,'BELOW_NORMAL_PRIORITY_CLASS',0)|4)
        process._books_suspended=True
        cause=[];finished=threading.Event();started=time.monotonic();failed=None
        def watch():
            while not finished.wait(.1):
                if stop.is_set():cause.append(Paused('Audiobook operation paused; interrupted book restarts'))
                elif time.monotonic()-started>deadline:cause.append(MediaTimeout('Owned media operation exceeded its deadline'))
                elif stderr.stat().st_size>1024*1024 or not read and stdout.stat().st_size>8*1024*1024:cause.append(ValidationError('Media diagnostic output exceeded its limit'))
                else:continue
                with contextlib.suppress(OSError):process.terminate()
                return
        with closed_media_job(process):
            watchdog=threading.Thread(target=watch,name='BooksArrangerMediaWatch',daemon=True);watchdog.start()
            try:
                yield process
                if write:process.stdin.close()
                while process.poll() is None:time.sleep(.05)  # the watchdog still enforces stop and deadline
            except BaseException as error:failed=error
            finally:
                finished.set()
                try:
                    if process.poll() is None:
                        process.terminate()
                        try:process.wait(timeout=3)
                        except subprocess.TimeoutExpired:process.kill();process.wait(timeout=3)
                    for pipe in (process.stdin,process.stdout):
                        if pipe is not None:
                            with contextlib.suppress(OSError):pipe.close()
                    watchdog.join(1)
                except BaseException:
                    uncertain_producer();raise
        detail=producer_bytes(err,stderr)
        if cause:raise cause[0] from failed
        if isinstance(failed,OSError) and process.returncode:
            # A closed pipe is the encoder's own failure, never a transient I/O error.
            raise ValidationError(detail.decode('utf-8','replace')[-2000:] or 'Media operation failed') from failed
        if failed is not None:raise failed
    if len(detail)>1024*1024:raise ValidationError('Media diagnostic output exceeded its limit')
    if process.returncode:raise ValidationError(detail.decode('utf-8','replace')[-2000:] or 'Media operation failed')


def probe(path,stage,stop):
    executable=shutil.which('ffprobe')
    if not executable:raise ValidationError('Installed ffprobe is required for output checks')
    format=INPUT_FORMATS.get(Path(path).suffix.lower())
    if not format:raise ValidationError('Unsupported media input format')
    raw=run_owned([executable,'-v','error','-protocol_whitelist','file','-f',format,'-show_format','-show_streams','-show_chapters','-of','json',str(path)],stage,stop,30)
    return json.loads(raw)

def audio_info(raw):
    audio=[stream for stream in raw.get('streams',[]) if stream.get('codec_type')=='audio']
    if len(audio)!=1:raise ValidationError('Exactly one readable source audio stream is required')
    stream=audio[0]
    try:duration=float(raw.get('format',{}).get('duration'))
    except (ValueError,TypeError):raise ValidationError('Source duration is unknown')
    if not math.isfinite(duration) or duration<=0:raise ValidationError('Source duration is invalid')
    return duration,(stream.get('codec_name'),str(stream.get('sample_rate')),stream.get('channels'))

def decoded_duration(path,stage,stop,estimated):
    """Count decoded PCM frames; MP3 TLEN/bitrate estimates are not completeness facts."""
    stderr=Path(stage)/(uuid.uuid4().hex+'.decode-stderr')
    state={'bytes':0,'error':None}
    plan_generated(stderr)
    with open(stderr,'x+b') as errors:
        args=[shutil.which('ffmpeg'),'-hide_banner','-v','error','-xerror','-nostdin','-threads','2','-filter_threads','1',
          '-protocol_whitelist','file','-f',INPUT_FORMATS[Path(path).suffix.lower()],'-i',str(path),'-map','0:a:0','-ar','44100','-ac','2','-c:a','pcm_s16le','-f','s16le','pipe:1']
        process=subprocess.Popen(args,stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=errors,shell=False,
          creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0)|getattr(subprocess,'BELOW_NORMAL_PRIORITY_CLASS',0)|4)
        process._books_suspended=True
        def consume():
            try:
                while block:=process.stdout.read(64*1024):state['bytes']+=len(block)
            except Exception as error:state['error']=str(error)
        thread=threading.Thread(target=consume,daemon=True);thread.start()
        started=time.monotonic()
        try:
            with closed_media_job(process):
                while process.poll() is None:
                    if stop.is_set():raise Paused('Decode verification paused; this book restarts')
                    if time.monotonic()-started>max(300,estimated*2):raise MediaTimeout('Owned decode verification exceeded its deadline')
                    if stderr.stat().st_size>1024*1024:raise ValidationError('Decode diagnostics exceeded their limit')
                    time.sleep(.05)
        finally:
            try:
                if process.poll() is None:process.kill();process.wait(timeout=3)
                thread.join(3)
                process.stdout.close()
                if thread.is_alive():uncertain_producer()
            except BaseException:
                uncertain_producer();raise
        if thread.is_alive():
            uncertain_producer()
            raise ValidationError('Owned decoder output has not finished draining')
        error_raw=producer_bytes(errors,stderr)
    if len(error_raw)>1024*1024:raise ValidationError('Decode diagnostics exceeded their limit')
    if state['error'] or process.returncode or state['bytes']%4:
        error=ValidationError('Full audio decode failed: '+error_raw.decode('utf-8','replace')[-1000:])
        if process.returncode and not state['error'] and state['bytes']%4==0:error.media_decode_failed=True
        error.decoded_seconds=state['bytes']/4/44100  # where the strict decode stopped: the first damaged frame (play_through)
        raise error
    if not state['bytes']:raise ValidationError('Audio decoder produced no samples')
    return state['bytes']/4/44100

# Sergei's ruling on damaged audio (2026-11-20, Futaba slice D follow-up 4): "If a file plays through with only a short glitch,
# the app should publish it as a good file. You can add that it has minor damage." One rule for every path (a single file
# edited in place or copied, a manual conversion, a Join part), applied only after the strict full decode failed on the
# audio itself. Measured (10-minute 64 kbps stereo AAC, random bytes over the middle of the audio data): 1 KB drops 7 AAC
# frames (0.16 s skipped, about 0.1 s garbled: a click); 16 KB, 2.07 s skipped (words lost); 256 KB, 32.6 s skipped and
# then digital silence to the end (the decoder never recovers). A short glitch: FFmpeg's ordinary decode plays the file to
# its end, at most MINOR_LOST_SECONDS of audio are missing in all (expected stream length against the ordinary decode), and
# no stretch of digital silence longer than MINOR_SILENCE_SECONDS follows the first damaged frame (a silent dead decoder,
# which the error count alone does not show). Anything else does not play through: "Need to reacquire".
MINOR_LOST_SECONDS=1.0
MINOR_SILENCE_SECONDS=5.0
_SILENT_RUN=re.compile(rb'\x00{4410,}')  # 25 ms or more of s16 stereo digital silence

class _PlayThrough:
    """The ordinary decode's s16 stereo 44.1 kHz output: its length, and the longest digital silence from `start` bytes on."""
    def __init__(self,start):self.start=max(0,int(start));self.bytes=0;self.run=0;self.longest=0
    def feed(self,raw):
        offset=self.bytes;self.bytes+=len(raw)
        if self.bytes<=self.start:return
        block=raw[max(0,self.start-offset):]
        if not block.strip(b'\0'):self.run+=len(block);self.longest=max(self.longest,self.run);return
        head=len(block)-len(block.lstrip(b'\0'));self.longest=max(self.longest,self.run+head)
        for found in _SILENT_RUN.finditer(block,head,len(block)-(len(block)-len(block.rstrip(b'\0')))):self.longest=max(self.longest,found.end()-found.start())
        self.run=len(block)-len(block.rstrip(b'\0'))

def play_through(path,stage,stop,expected,failure):
    """The minor-damage measure of a source whose strict decode failed (failure: decoded_duration's media decode error), or None
    when it does not play through with only a short glitch. Returns {'decoded_seconds','lost_seconds','glitch_at_seconds',
    'longest_silence_seconds','error_lines'}. One more full ordinary decode, only for a damaged file."""
    if not getattr(failure,'media_decode_failed',False):return None
    at=float(getattr(failure,'decoded_seconds',0) or 0);tracker=_PlayThrough(round(at*44100)*4);completed=[]
    try:
        run_owned([shutil.which('ffmpeg'),'-hide_banner','-v','error','-nostdin','-threads','2','-filter_threads','1','-protocol_whitelist','file',
                   '-f',INPUT_FORMATS[Path(path).suffix.lower()],'-i',str(path),'-map','0:a:0','-ar','44100','-ac','2','-c:a','pcm_s16le','-f','s16le','pipe:1'],
                  stage,stop,max(300,expected*2),telemetry=tracker,diagnostic=lambda token,out,err:completed.append(err))
    except ValidationError:return None  # the ordinary decode itself fails: it does not play through
    decoded=tracker.bytes/4/44100;lost=max(0.0,float(expected)-decoded);silence=tracker.longest/4/44100
    if not decoded or lost>MINOR_LOST_SECONDS or silence>MINOR_SILENCE_SECONDS:return None
    lines=sum(1 for line in (completed[0] if completed else b'').decode('utf-8','replace').splitlines() if line.strip())
    return {'decoded_seconds':decoded,'lost_seconds':round(lost,3),'glitch_at_seconds':round(at,3),'longest_silence_seconds':round(silence,3),'error_lines':lines}

def _minor():
    current=getattr(_ARTIFACTS,'current',None)
    return current[5].setdefault('minor',{}) if current and len(current)>5 else None

def _container_seconds(path,stage,stop):
    return audio_info(probe(path,stage,stop))[0]

def _strict(path):
    """-xerror for every decode, except of a source this attempt accepted as playing through with only a short glitch."""
    found=_minor()
    return [] if found is not None and Path(path).name in found.get('lenient',()) else ['-xerror']

def ffmetadata_escape(value):
    return str(value).replace('\\','\\\\').replace('=','\\=').replace(';','\\;').replace('#','\\#').replace('\r','').replace('\n','\\\n')

def output_space_required(source_bytes, durations, encoding, count):
    if type(source_bytes) is not int or source_bytes<0 or not durations or any(not math.isfinite(d) or d<=0 for d in durations):
        raise ValidationError('Working-space estimate requires complete source durations')
    duration=sum(durations);rate=encoding['sample_rate']
    if not math.isfinite(duration) or type(count) is not int or count!=len(durations) or type(rate) is not int or not 8000<=rate<=192000:
        raise ValidationError('Working-space estimate has invalid complete-source bounds')
    if encoding.get('mode')=='alac_reencode':
        payload=math.ceil(duration*(rate*encoding['channels']*4+rate/1024*128))
    else:payload=source_bytes if encoding.get('mode')=='copy' else math.ceil(duration*(encoding['bitrate']/8+rate/1024*128))
    return max(source_bytes,payload)+count*4096+16*1024*1024


def working_space_required(source_bytes, durations, encoding, count):
    output=output_space_required(source_bytes,durations,encoding,count)
    # Peak on the working drive: the source snapshots plus three output-sized files (the encoded
    # audiobook, its chapter/metadata rewrite and the publication copy when the library shares the
    # drive), plus 64 MiB. Normalized audio is streamed into the encoder, never written to disk.
    return source_bytes+3*output+64*1024*1024


def _mp3_tag_copy(manifest,item,path,stage,stop,duration):
    """Prove a finite non-audio tail repair; retain the original snapshot unchanged."""
    current=getattr(_ARTIFACTS,'current',None)
    if current is None or len(current)<5 or current[0]!=Path(stage):
        raise ValidationError('MP3 repair requires the current owned staging attempt')
    key=(item['path'],item['sha256']);cached=current[4].get(key)
    if cached is not None:
        if digest(stage/cached['name'],stop)!=cached['sha256']:raise ValidationError('Verified MP3 working copy changed')
        return cached
    if Path(path).suffix.lower()!='.mp3' or item['size']>mp3_tag_repair.MAX_BYTES:
        raise ValidationError('Source is outside the finite MP3 tag repair profile')
    data=Path(path).read_bytes()
    try:layout=mp3_tag_repair.plan(data)
    except mp3_tag_repair.UnsupportedProfile as exc:raise ValidationError(str(exc)) from exc
    if layout.source_sha256!=item['sha256']:raise ValidationError('MP3 repair source differs from frozen source')
    candidate=Path(stage)/('tag-repair-'+uuid.uuid4().hex+'.mp3');plan_generated(candidate)
    with candidate.open('xb') as stream:
        stream.write(data[:layout.prefix_size]);stream.flush();os.fsync(stream.fileno())
    candidate_sha=digest(candidate,stop);remember_generated(candidate,candidate_sha,layout.prefix_size)
    ffmpeg=shutil.which('ffmpeg');ffprobe=shutil.which('ffprobe')
    if not ffmpeg or not ffprobe:raise ValidationError('Installed FFmpeg and FFprobe are required for tag preservation checks')
    def diagnose(args,telemetry=None,allow_nonzero=False):
        completed=[]
        try:
            raw=run_owned(args,stage,stop,max(300,duration*2),64*1024*1024,telemetry,
                diagnostic=lambda token,out,err:completed.append((token,out,err)))
        except ValidationError:
            if not allow_nonzero or not completed or not completed[0][0].data['returncode']:raise
            raw=completed[0][1]
        if not completed:raise ValidationError('No normal owned diagnostic completion')
        token,out,err=completed[0]
        if not allow_nonzero and err:raise ValidationError('Strict repair diagnostic reported errors')
        return raw,token
    prefix=[ffmpeg,'-hide_banner','-v','error','-xerror','-nostdin','-threads','2','-filter_threads','1','-protocol_whitelist','file','-f','mp3','-i']
    with ProtectedFiles([candidate]):
        packets=[]
        for source in (path,candidate):
            raw,_=diagnose([ffprobe,'-v','error','-protocol_whitelist','file','-f','mp3','-select_streams','a:0','-show_packets','-show_entries','packet=pts_time,dts_time,duration_time,pos,size,flags','-of','json',str(source)])
            packets.append(json.loads(raw)['packets'])
        try:packet_proof=mp3_tag_repair.verify_packets(*packets,layout)
        except mp3_tag_repair.UnsupportedProfile as exc:raise ValidationError(str(exc)) from exc
        decoded=[];frame_results=[]
        for source in (path,candidate):
            pcm=NativePcmHash(layout.channels)
            _,token=diagnose(prefix+[str(source),'-map','0:a:0','-c:a','pcm_f64le','-f','f64le','pipe:1'],pcm,True)
            result=pcm.result()
            if result['sample_count']!=layout.samples:
                # A normally completed child can still fail internally or run out of resources.
                # Partial PCM is a failed preservation proof, never evidence of source damage.
                raise ValidationError('MP3 preservation diagnostic is inconclusive: complete native audio could not be verified')
            if source==candidate and token.data['returncode']:raise ValidationError('Repaired MP3 still fails strict decoding')
            decoded.append(result)
            raw,frame_token=diagnose(prefix+[str(source),'-map','0:a:0','-c:a','pcm_s16le','-f','framemd5','-'],allow_nonzero=source==path)
            frame_results.append(raw)
        if decoded[0]!=decoded[1] or frame_results[0]!=frame_results[1]:raise ValidationError('MP3 repair changed decoded samples or frame timing')
        if digest(path,stop)!=item['sha256'] or digest(candidate,stop)!=candidate_sha:raise ValidationError('MP3 repair byte binding changed')
    proof=layout.receipt()|packet_proof|{'decision':'repairable','affected_audio_seconds':0,'native_pcm':decoded[0],
        'decoded_frames_sha256':hashlib.sha256(frame_results[0]).hexdigest(),'working_sha256':candidate_sha}
    write_generated(candidate.with_suffix('.json'),json.dumps(proof,ensure_ascii=False,sort_keys=True))
    cached={'name':candidate.name,'sha256':candidate_sha,'duration':layout.samples/layout.sample_rate,'proof':proof}
    current[4][key]=cached
    return cached


# 0.30.0 item C (Sergei 2026-11-18: the repair must also happen in a manual conversion; Judy's spec section 9): a damaged
# .m4b part of a joined book (more than one source) is repaired before it is joined, in a manual and an automatic conversion,
# with the proven repair the Repair action uses: m4b_preservation.plan with the repair kinds (only the exact damage shapes it
# knows), the candidate streamed to a working copy of this attempt and re-read byte for byte against the source, the silence
# repair's decode proof (m4b_repair.prove_silenced_tail), then a strict full decode. The original is only read; its bytes are
# bound to the reviewed sha256. The plan's chapters were made on the same repair (part_chapter_plan), so a last chapter that
# ran past the damaged audio is proven again on the repaired copy. A part no repair applies to that fails its full decode
# stops the book as before (SourceDecodeError) and says so (part_repair 'unrepairable'); a repaired copy that fails a check
# stops it as PartRepairError ('failed'). Pause stops a repair; the book restarts and repairs the part again (A19).
PART_REPAIR_PREFIX='part-repair-'
PART_REPAIR_SCHEMA='m4b-part-repair-v1'

class PartRepairError(ValidationError):
    """The repaired copy of a damaged M4B part failed a check: the book stops, the original is untouched."""
    def __init__(self,kind,source_path,source_index,source_count,reason):
        self.part_repair=part_repair_fact(kind,source_path,source_index,source_count,reason)
        super().__init__(f'Repaired M4B part {Path(source_path).name} failed its check: {str(reason)[:500]}')

def part_repair_fact(kind,source_path,source_index,source_count,reason=''):
    """The journaled fact of a stopped part (audio_jobs._failure_details): kind 'unrepairable' or 'failed', and the file."""
    return {'schema':PART_REPAIR_SCHEMA,'kind':kind,'file':Path(source_path).name,'source_path':str(source_path),
            'source_index':source_index,'source_count':source_count,'reason':str(reason)[-500:]}

def _joined_part(manifest,path):
    sources=manifest.get('sources')
    return isinstance(sources,list) and len(sources)>1 and Path(path).suffix.lower()=='.m4b'

def _repair_part_copy(source,workdir,stop,expected_sha256,duration,on_fraction=lambda value:None):
    """The proven repair of one damaged part, as a new working copy in workdir. None when no repair applies (an intact or a
    refused container). The source is only read. Returns {'name','path','sha256','size','duration','proof'}."""
    source=Path(source);candidate=Path(workdir)/(PART_REPAIR_PREFIX+uuid.uuid4().hex+'.m4b')
    with open(source,'rb') as reader:
        size=os.fstat(reader.fileno()).st_size
        def read_at(offset,count):
            if stop.is_set():raise Paused('Part repair paused; this book restarts')
            reader.seek(offset);return reader.read(count)
        try:plan=m4b_preservation.plan(size,read_at,{'title':m4b_repair.CHECK_TITLE},None,m4b_preservation.PART_REPAIRS)
        except m4b_preservation.Refused:return None
        if not plan.repairs:return None
        plan_generated(candidate);written=[0]
        with open(candidate,'xb') as outgoing:
            def write(block):
                outgoing.write(block);written[0]+=len(block);on_fraction(.4*min(1,written[0]/max(1,size)))
            receipt=m4b_preservation.stream_candidate(plan,read_at,write,stop.is_set)
            outgoing.flush();os.fsync(outgoing.fileno())
        if expected_sha256 is not None and receipt['source_sha256']!=expected_sha256:raise ValidationError('Part bytes differ from the reviewed source')
        remember_generated(candidate,receipt['sha256'],receipt['size'])
        with open(candidate,'rb') as check:
            def candidate_read(offset,count):
                check.seek(offset);return check.read(count)
            verified=m4b_preservation.verify_candidate(plan,read_at,os.fstat(check.fileno()).st_size,candidate_read,stop.is_set)
        if verified['sha256']!=receipt['sha256'] or verified['source_sha256']!=receipt['source_sha256']:raise ValidationError('Repaired part bytes changed')
    on_fraction(.5)
    silence=intact=None
    stream=next(s for s in probe(source,workdir,stop)['streams'] if s.get('codec_type')=='audio')
    encoding={'sample_rate':int(stream['sample_rate']),'channels':stream.get('channels'),'channel_layout':stream.get('channel_layout')}
    if m4b_repair.silenced(plan):
        _,_,silence=m4b_repair.prove_silenced_tail(source,candidate,plan,workdir,stop,duration,encoding,evidence=copied_audio_evidence,run=run_owned)
    else:
        # Container-only repair (Sergei's ruling, 2026-11-19): the audio is proven intact, as the single-file preservation
        # proves it (prove_audio_intact).
        intact=prove_audio_intact(source,candidate,plan,workdir,stop,duration,encoding)
    on_fraction(.8)
    decoded=decoded_duration(candidate,workdir,stop,duration)
    on_fraction(1)
    repairs=[dict(item) for item in plan.repairs]
    return {'name':candidate.name,'path':str(candidate),'sha256':receipt['sha256'],'size':receipt['size'],'duration':decoded,
            'proof':{'kind':'m4b_part_repair','schema':PART_REPAIR_SCHEMA,'file':source.name,'source_path':str(source),
                     'source_sha256':receipt['source_sha256'],'working_sha256':receipt['sha256'],'repairs':repairs,
                     'note':' '.join(item['description'] for item in repairs),'silence_proof':silence,'decoded_duration':decoded,
                     'container_only':intact is not None,'audio_intact':intact}}

def prove_audio_intact(source,candidate,plan,stage,stop,duration,encoding):
    """Sergei's ruling on damaged parts (2026-11-19): a container-only fix may treat a file as undamaged only when its audio
    is proven intact by full decodes, never assumed. Requires container-only kinds (m4b_repair.CONTAINER_ONLY); then the
    original and the fixed copy have equal copied-audio evidence (decoder configuration, every packet's relative timing,
    presentation), the copy's packet count equals the audio track's complete sample table, and both decode completely under
    -xerror to identical native PCM (native_pcm_evidence). Raises ValidationError otherwise; returns the evidence."""
    if not m4b_repair.container_only([dict(item) for item in plan.repairs]):raise ValidationError('Not a container-only repair')
    audio=next(track for track in plan.tracks if track['handler']==b'soun')
    source_evidence=copied_audio_evidence(source,stage,stop,duration,source_relative=True)
    output_evidence=copied_audio_evidence(candidate,stage,stop,duration,source_relative=True)
    if source_evidence!=output_evidence:raise ValidationError('Container fix changed decoder, packets or presentation')
    if output_evidence['relative_packet_timing']['packet_count']!=audio['samples']:raise ValidationError('Container fix: audio packets do not match the complete sample table')
    source_pcm=native_pcm_evidence(source,stage,stop,duration,encoding)
    output_pcm=native_pcm_evidence(candidate,stage,stop,duration,encoding)
    if source_pcm!=output_pcm:raise ValidationError('Container fix changed the complete decoded audio')
    return {'packets':output_evidence['relative_packet_timing'],'samples':audio['samples'],'native_pcm':output_pcm}

def _plan_part_repairs(manifest,stop,report=None):
    """Once per attempt, before any part is read in full: which .m4b parts of a joined book the repair applies to (header and
    movie-box reads only), so the step can say "N of M parts" from its start."""
    current=getattr(_ARTIFACTS,'current',None)
    if not current or len(current)<6 or 'damaged' in current[5]:return
    damaged=[];quiet=[]
    for index,item in enumerate(manifest.get('sources') or []):
        if not _joined_part(manifest,item.get('path','')):continue
        if stop.is_set():raise Paused('Part check paused; this book restarts')
        try:diagnosis=m4b_repair.diagnose_path(item['path'],stop,repair=m4b_preservation.PART_REPAIRS)
        except InterruptedError as error:raise Paused('Part check paused; this book restarts') from error
        except OSError:continue  # unreadable: the source checks below say so
        if diagnosis['state']=='repairable':
            # Sergei's ruling (2026-11-19): a container-only shape is no damage: fixed quietly (its audio proven intact), never
            # a "Repairing a damaged part" step; only parts whose audio is damaged count in "N of M parts".
            (quiet if m4b_repair.container_only(diagnosis) else damaged).append(index)
    current[5].update(damaged=damaged,quiet=quiet,done=0,report=report)

def _repaired_part(manifest,item,path,stage,stop,duration,source_index):
    """The repaired working copy of this source when it is a damaged part (made once per attempt), else None."""
    current=getattr(_ARTIFACTS,'current',None)
    if not current or len(current)<6 or current[0]!=Path(stage):return None
    key=(item['path'],item['sha256']);cached=current[4].get(key)
    if cached is not None and cached.get('kind')=='m4b_part':
        if digest(Path(stage)/cached['name'],stop)!=cached['sha256']:raise ValidationError('Repaired M4B part changed before use')
        return cached
    state=current[5]
    quiet=source_index in state.get('quiet',())
    if source_index not in state.get('damaged',()) and not quiet:return None
    total=len(state['damaged']);name=Path(item['path']).name;sent=[None]
    def tell(fraction,force=False):
        now=time.monotonic()
        if quiet or state.get('report') is None or not force and sent[0] is not None and now-sent[0]<.5:return
        sent[0]=now
        try:state['report']({'phase':'repairing','completed':state['done'],'total':total,'unit':'parts','fraction':min(1.0,(state['done']+fraction)/total),'file':name})
        except Exception:pass  # Progress display only.
    tell(0,True)
    try:record=_repair_part_copy(path,stage,stop,item['sha256'],duration,tell)
    except (InterruptedError,TimeoutError,OSError):raise
    except (ValueError,KeyError,TypeError,StopIteration) as error:
        raise PartRepairError('failed',item['path'],source_index,len(manifest['sources']),error) from error
    if record is None:raise PartRepairError('failed',item['path'],source_index,len(manifest['sources']),'The repair no longer applies to these bytes')
    if quiet and record['proof'].get('container_only') is not True:
        raise PartRepairError('failed',item['path'],source_index,len(manifest['sources']),'The container fix needed an audio repair')
    record['kind']='m4b_part';record['proof']['source_index']=source_index
    current[4][key]=record
    if not quiet:
        state['done']+=1;tell(0,True)
    return record

def part_chapter_plan(path,workdir,stop,duration,*,source=None,on_check=None):
    """A joined part's chapter plan (verified_source_chapters).

    Senua's 0.30.0 review M5: this used to make a full repaired copy of a damaged part (stream, re-read, decode, delete) on
    every call, and build_manifest runs it up to four times per book under group_lock (the converter's guard), while the
    attempt repairs the part again. Now a damaged .m4b part (read-only diagnosis: header and movie-box reads) is never copied
    here: its chapters are read and checked from its own chapter track, which no repair changes. Only a last chapter that runs
    past the damaged audio cannot be proven without the repair: the plan keeps its declared boundaries with the last end at
    the part's duration and says so (repaired_terminal); the conversion repairs the part once, outside every lock, proves that
    end on the repaired copy (the terminal correction's full decode) and checks every other boundary against this plan."""
    path=Path(path)
    if path.suffix.lower()=='.m4b':
        try:diagnosis=m4b_repair.diagnose_path(path,stop,repair=m4b_preservation.PART_REPAIRS)
        except InterruptedError as error:raise Paused('Chapter check paused') from error
        except OSError:diagnosis={'state':'unreadable'}
        if diagnosis['state']=='repairable':
            chapters=probe(path,workdir,stop).get('chapters',[])
            try:return {'chapters':_checked_chapters(path,chapters,duration),'terminal_end_correction':None}
            except ChapterValidationError as failure:
                found=failure.chapter_diagnostic
                if found['predicate']!='end_exceeds_audio' or found['chapter_index']!=len(chapters)-1:raise
            return {'chapters':_checked_chapters(path,chapters,duration,terminal_end=duration),'terminal_end_correction':None,'repaired_terminal':True}
    return verified_source_chapters(path,workdir,stop,duration,source=source,on_check=on_check)


def _same_except_last_end(checked,planned):
    """The repaired-terminal comparison: every chapter equal, the last one's start and title too; only its end is the repair's."""
    if not checked or len(checked)!=len(planned) or checked[:-1]!=planned[:-1]:return False
    return {k:v for k,v in checked[-1].items() if k!='end'}=={k:v for k,v in planned[-1].items() if k!='end'}


def _source_duration(manifest,item,path,stage,stop,duration,*,source_index=None):
    if m4b_repair.silence_approved(manifest):return duration
    minor=_minor();accepted=minor.get((item.get('path'),item.get('sha256'))) if minor is not None else None
    if accepted is not None:
        # Accepted once this attempt (the strict decode of the original failed; it plays through): its copy decodes leniently.
        minor.setdefault('lenient',set()).add(Path(path).name)
        return accepted['decoded_seconds']
    if type(source_index) is int and _joined_part(manifest,item.get('path','')):
        repaired=_repaired_part(manifest,item,path,stage,stop,duration,source_index)
        if repaired is not None:return repaired['duration']
    current=getattr(_ARTIFACTS,'current',None)
    if current and len(current)>4 and (item['path'],item['sha256']) in current[4]:
        return _mp3_tag_copy(manifest,item,path,stage,stop,duration)['duration']
    try:
        try:return decoded_duration(path,stage,stop,duration)
        except ValidationError as original:
            if Path(path).suffix.lower()=='.mp3':original.tag_repair_checked=True  # this version weighed the tag repair (audio_jobs.tag_repair_retry)
            if Path(path).suffix.lower()!='.mp3' or not getattr(original,'media_decode_failed',False):raise
            try:return _mp3_tag_copy(manifest,item,path,stage,stop,duration)['duration']
            except ValidationError as repair:
                raise original from repair
    except ValidationError as error:
        sources=manifest.get('sources')
        # Only a completed native media failure has this marker. Pause, deadlines,
        # uncertain ownership/drain and output validation must keep their original type.
        if (isinstance(error,SourceDecodeError) or not getattr(error,'media_decode_failed',False) or
            not isinstance(sources,list) or type(source_index) is not int or not 0<=source_index<len(sources) or
            not isinstance(sources[source_index],dict) or not isinstance(item.get('path'),str) or
            sources[source_index].get('path')!=item['path'] or sources[source_index].get('sha256')!=item.get('sha256')):raise
        found=play_through(path,stage,stop,duration,error) if minor is not None else None
        if found is not None:
            # Sergei's ruling (2026-11-20): it plays through with only a short glitch: a good file, with a minor-damage note.
            minor[(item['path'],item['sha256'])]=found|{'file':Path(item['path']).name,'source_index':source_index}
            minor.setdefault('lenient',set()).add(Path(path).name)
            return found['decoded_seconds']
        failed=SourceDecodeError(item['path'],source_index,len(sources),error)
        if _joined_part(manifest,item['path']):
            # 0.30.0: a joined .m4b part that fails its full decode with no repair for it (Judy 9: "can't be repaired safely").
            failed.part_repair=part_repair_fact('unrepairable',item['path'],source_index,len(sources),failed.detail)
        raise failed from error


def _automatic_encoding(manifest,profiles):
    sources=manifest['sources']
    single=len(sources)==1 and Path(sources[0]['path']).suffix.lower()=='.m4b'
    encoding=choose_automatic_encoding(profiles,single_m4b=single)
    if single and encoding.get('codec')=='alac' and (sources[0]['path'],sources[0]['sha256']) in (_minor() or {}):
        # Copying would carry the broken packet into the output. Keep the original ALAC rate and channels.
        return encoding|{'mode':'alac_reencode','selection':'lossless_playable_alac'}
    return encoding


def check_working_space(manifest, stage, stop, report=None):
    if shutil.disk_usage(stage).free<sum(item['size'] for item in manifest['sources'])+64*1024*1024:
        raise OSError(errno.ENOSPC,'Insufficient staging space before source admission; originals retained')
    _plan_part_repairs(manifest,stop,report)
    durations=[];profiles=[]
    for index,item in enumerate(manifest['sources']):
        path=ordinary(item['path'])
        if not path.is_relative_to(ordinary(manifest['root'])) or path.suffix.lower() not in INPUT_FORMATS:
            raise ValidationError('Source is outside the supported audiobook boundary')
        with DirectoryBoundary(manifest['root'],path.parent),VerifiedFile(path) as held:
            stat=source_proofs.stat_of(path)
            if held.facts()['size']!=item['size'] or str(held.facts()['modified'])!=str(item['modified']) or not source_proofs.unchanged(path,item['sha256'],stat) and held.sha256()!=item['sha256']:
                raise ValidationError('Source changed before working-space admission')
            source_proofs.remember(path,item['sha256'],stat,source_proofs.stat_of(path))
            raw=probe(path,stage,stop);duration,profile=audio_info(raw)
            stream=next(s for s in raw['streams'] if s.get('codec_type')=='audio')
            profiles.append((*profile,stream.get('bit_rate'),stream.get('channel_layout')))
            durations.append(_source_duration(manifest,item,path,stage,stop,duration,source_index=index))
    if manifest.get('profile')==AUTOMATIC_PROFILE:
        encoding=_automatic_encoding(manifest,profiles)
    elif manifest.get('profile')==PROFILE:encoding=choose_encoding(profiles)
    elif manifest.get('profile')==LEGACY_PROFILE:encoding={'bitrate':160000,'channels':2,'sample_rate':44100}
    else:raise ValidationError('Unsupported frozen encoding profile')
    source_bytes=sum(item['size'] for item in manifest['sources'])
    required=working_space_required(source_bytes,durations,encoding,len(durations))
    if shutil.disk_usage(stage).free<required:
        raise OSError(errno.ENOSPC,f'Insufficient working space; need {required/1024**3:.1f} GB free before snapshotting; originals retained')
    root=ordinary(manifest.get('output_root',manifest['root']));destination=ordinary(manifest['destination'])
    if not destination.is_relative_to(root):raise ValidationError('Destination is outside the audiobook library')
    parent=destination.parent
    while not parent.exists():
        if parent==root:raise ValidationError('Audiobook destination root is unavailable')
        parent=parent.parent
    with DirectoryBoundary(root,parent):
        if shutil.disk_usage(parent).free<output_space_required(source_bytes,durations,encoding,len(durations)):
            raise OSError(errno.ENOSPC,'Insufficient destination space before conversion; originals retained')
    return required


def snapshot_manifest(manifest,stage,stop,report=None):
    sources=manifest['sources']
    # Each track is read four times (check, copy, check, check the copy), then probed and decoded:
    # reads move the track from 0 to 90 %, the decode finishes it.
    step=StepProgress(report,'preparing',len(sources),'files',len(sources))
    if not sources:raise ValidationError('No reviewed source files are included')
    # Split books (v0.15.0): M4B parts are joined by the v4 normalizer (decoded and re-encoded once,
    # one chapter per part). A part that carries its own chapter plan is refused below, on its
    # protected snapshot, so no existing chapter plan is ever dropped.
    joined_m4b=manifest.get('profile')==AUTOMATIC_PROFILE and len(sources)!=1 and any(Path(item['path']).suffix.lower() in ('.m4b','.m4a') for item in sources)
    root=ordinary(manifest['root'])
    copies=[];durations=[];profiles=[];compatibility=None
    check_working_space(manifest,stage,stop,report)
    for index,item in enumerate(sources):
        source=ordinary(item['path'])
        try:source.relative_to(root)
        except ValueError:raise ValidationError('Source is outside the configured audiobook library')
        if source.suffix.lower() not in {'.mp3','.m4a','.m4b','.aac','.flac','.ogg','.opus','.wav','.wma'}:
            raise ValidationError('This source format is not supported by the merge path')
        weight=4*max(1,int(item.get('size') or 0));seen=[0]
        def read(count,index=index,weight=weight,seen=seen):
            seen[0]+=count;step.update(index+.9*min(1,seen[0]/weight),index+1)
        step.update(index,index+1,force=True)
        same_source(item,stop,read)
        alias=stage/(f'source{index:05}'+source.suffix.lower())
        copy_owned(source,alias,item['sha256'],stop,read)
        same_source(item,stop,read)
        # Read bitrate/profile and PCM duration from the same protected, hash-verified bytes.
        with ProtectedFiles([alias]):
            if digest(alias,stop,read)!=item['sha256']:raise ValidationError('Protected snapshot differs from reviewed source bytes')
            raw=probe(alias,stage,stop)
            if joined_m4b and not manifest.get('part_chapters') and alias.suffix in ('.m4b','.m4a') and len(raw.get('chapters') or [])>1:
                raise ValidationError('Existing M4B parts carry their own chapters; they must be arranged individually to preserve every source chapter plan')
            duration,profile=audio_info(raw)
            if manifest.get('profile')==LEGACY_PROFILE and compatibility is not None and compatibility!=profile:
                raise ValidationError('Included files have incompatible recording/audio stream parameters')
            compatibility=profile
            stream=next(s for s in raw['streams'] if s.get('codec_type')=='audio')
            profiles.append((*profile,stream.get('bit_rate'),stream.get('channel_layout')))
            duration=_source_duration(manifest,item,alias,stage,stop,duration,source_index=index)
        durations.append(duration);copies.append(alias.name)
        step.update(index+1,index+1,force=True)
    return copies,durations,protected_cover(manifest,stage,stop),profiles

def reviewed_cover_path(cover):
    """Resolve only this immutable cover READ, never input/output or disposal."""
    return ordinary(managed_read_path(cover['path'],cover['sha256']))


def protected_cover(manifest,stage,stop):
    """The reviewed cover as an owned hash-checked stage copy, probed (and decoded for the automatic profile)."""
    cover=manifest['cover']
    cover_source=reviewed_cover_path(cover)
    if cover_source.stat().st_size>MAX_IMAGE:raise ValidationError('Selected cover exceeds8 MiB')
    cover_bytes=cover_source.read_bytes()
    extension='.png' if cover_bytes.startswith(b'\x89PNG\r\n\x1a\n') else '.jpg' if cover_bytes.startswith(b'\xff\xd8\xff') else None
    if extension is None:raise ValidationError('Select one usable JPEG or PNG cover')
    cover_copy=stage/('cover'+extension)
    # An in-place attempt that fell back may already own this exact copy in this stage. Reuse the copy, never a skipped
    # gate: the probe, dimension check or decode below may be the very refusal that made it fall back (0.21.0 F1).
    if not (os.path.lexists(cover_copy) and digest(cover_copy,stop)==cover['sha256']):
        copy_owned(cover_source,cover_copy,cover['sha256'],stop)
    image=probe(cover_copy,stage,stop)
    image_streams=[s for s in image.get('streams',[]) if s.get('codec_type')=='video']
    if len(image_streams)!=1 or image_streams[0].get('width',0)*image_streams[0].get('height',0)>16000000:
        raise ValidationError('Selected cover dimensions are invalid or too large')
    if manifest.get('profile')==AUTOMATIC_PROFILE:
        run_owned([shutil.which('ffmpeg'),'-v','error','-xerror','-nostdin','-protocol_whitelist','file','-f','image2','-i',str(cover_copy),'-map','0:v:0','-frames:v','1','-f','null','-'],stage,stop,30)
    return cover_copy

def create_private(manifest,stage_root,stop,progress=lambda *_:None,artifact_observer=None,in_place=None):
    """in_place (0.21.0): an inplace_m4b.Session. An eligible single M4B is then edited in place and returned as an
    inplace_m4b.Edited (held, verified, not yet moved); anything else continues with the copy flow below."""
    if artifact_observer is None:
        return _create_private(manifest,stage_root,stop,progress,in_place=in_place)
    artifact_observer.begin(manifest)
    stage=ordinary(stage_root)/manifest['job_id']/manifest['attempt_id']
    attempt_context={'entered':False}
    try:return _create_private(manifest,stage_root,stop,progress,artifact_observer,attempt_context,in_place)
    finally:
        # Failure before entering generated_artifacts created no media producer.
        # Inside it, closed() always records either closed or uncertain first.
        if not attempt_context['entered']:
            error=sys.exc_info()[1]
            try:artifact_observer.closed(stage,producer_closed=True)
            except Exception:
                if error is None:raise


def _create_private(manifest,stage_root,stop,progress=lambda *_:None,artifact_observer=None,attempt_context=None,in_place=None):
    identity=manifest['job_id']
    if str(uuid.UUID(identity))!=identity:raise ValidationError('Invalid owned job identity')
    attempt=manifest.get('attempt_id') or str(uuid.uuid4())
    if str(uuid.UUID(attempt))!=attempt:raise ValidationError('Invalid owned attempt identity')
    stage_root=ordinary(stage_root)
    job=stage_root/identity;stage=job/attempt
    frozen={key:value for key,value in manifest.items() if key!='attempt_id'}
    with DirectoryBoundary(stage_root.parent,stage_root,create=True):
        with DirectoryBoundary(stage_root,job,create=True):
            marker=job/'ownership.json'
            if marker.exists():
                if json.loads(marker.read_text(encoding='utf-8'))!={'job_id':identity,'manifest':frozen}:
                    raise BoundaryError('Existing private job directory has different ownership')
            else:
                with open(marker,'x',encoding='utf-8') as stream:
                    json.dump({'job_id':identity,'manifest':frozen},stream,ensure_ascii=False)
                    stream.flush();os.fsync(stream.fileno())
            if stage.exists():raise BoundaryError('Existing attempt directory is not reused or overwritten')
            with DirectoryBoundary(job,stage,create=True),generated_artifacts(stage,artifact_observer,attempt_context) as generated:
                progress('Checking sources',{})
                if in_place is not None:
                    import inplace_m4b
                    edited=inplace_m4b.edit(manifest,stage,stop,progress,in_place)
                    if edited is not None:
                        edited.validation['staging_artifacts']={'attempt_id':attempt,'files':generated}
                        return edited,edited.validation
                report=lambda value:progress('Checking sources',{'progress':value})
                copies,durations,cover,profiles=snapshot_manifest(manifest,stage,stop,report)
                with ProtectedFiles([stage/name for name in copies]+[cover]):
                    step=StepProgress(report,'source copies',sum(int(item.get('size') or 0) for item in manifest['sources'])+cover.stat().st_size,'bytes');done=[0]
                    def read(count):done[0]+=count;step.update(done[0])
                    step.update(0,force=True)
                    for name,item in zip(copies,manifest['sources']):
                        if digest(stage/name,stop,read)!=item['sha256']:raise ValidationError('Protected snapshot differs from reviewed source bytes')
                    if digest(cover,stop,read)!=manifest['cover']['sha256']:raise ValidationError('Protected cover differs from reviewed artwork')
                    step.update(done[0],force=True)
                    if manifest.get('profile')==PROFILE:
                        if manifest.get('encoding_policy')!=freeze_policy(manifest['sources']):raise ValidationError('Frozen encoding policy changed')
                        encoding=choose_encoding(profiles)
                    elif manifest.get('profile')==AUTOMATIC_PROFILE:
                        if manifest.get('encoding_policy')!=freeze_automatic_policy(manifest['sources']):raise ValidationError('Frozen automatic encoding policy changed')
                        encoding=_automatic_encoding(manifest,profiles)
                    elif manifest.get('profile')==LEGACY_PROFILE:
                        encoding={'bitrate':160000,'channels':2,'sample_rate':44100,'selection':'legacy fixed profile'}
                    else:raise ValidationError('Unsupported frozen encoding profile')
                    output,validation=_encode_private(manifest,stage,copies,durations,cover,stop,progress,encoding)
                    validation['staging_artifacts']={'attempt_id':attempt,'files':generated}
                    return output,validation


def normalization_filter(encoding):
    return f"aformat=sample_fmts=dbl,aresample={encoding['sample_rate']},aformat=sample_fmts=dbl:channel_layouts={'mono' if encoding['channels']==1 else 'stereo'}"


class ExpandedPcmHash:
    """Expand candidate PCM into canonical doubles without quantizing the proof.

    Bounded chunks preserve every sample and channel; final partial frames fail.
    """
    def __init__(self, channels, kind):
        self.channels=channels;self.kind=kind;self.width={'s16':2,'s24':3,'s32':4,'f32':4}[kind]
        self.pending=b'';self.proof=None
    def feed(self, raw):
        if self.proof is None:self.proof=NativePcmHash(self.channels)
        raw=self.pending+raw;end=len(raw)//self.width*self.width;self.pending=raw[end:];raw=raw[:end]
        expanded=bytearray()
        if self.kind=='s24':
            values=(int.from_bytes(raw[i:i+3],'little',signed=True)/8388608 for i in range(0,len(raw),3))
        else:
            fmt={'s16':'<h','s32':'<i','f32':'<f'}[self.kind];scale={'s16':32768,'s32':2147483648,'f32':1}[self.kind]
            values=(value[0]/scale for value in struct.iter_unpack(fmt,raw))
        for value in values:expanded.extend(struct.pack('<d',value))
        self.proof.feed(expanded)
    def result(self):
        if self.pending or self.proof is None:raise ValidationError('Candidate normalized PCM proof is incomplete')
        return self.proof.result()


def normalized_pcm_evidence(path,stage,stop,duration,encoding,kind=None,aggregate=None,on_seconds=None):
    proof=NativePcmHash(encoding['channels']) if kind is None else ExpandedPcmHash(encoding['channels'],kind)
    telemetry=proof
    if aggregate is not None:
        if kind is not None:raise ValidationError('Canonical aggregate cannot use a quantized candidate')
        class Fanout:
            def feed(self,raw):proof.feed(raw);aggregate.feed(raw)
        telemetry=Fanout()
    if on_seconds is not None:telemetry=PcmSeconds(telemetry,encoding['sample_rate'],encoding['channels'],{None:8,'s16':2,'s24':3,'s32':4,'f32':4}[kind],on_seconds)
    codec,format=('pcm_f64le','f64le') if kind is None else {'s16':('pcm_s16le','s16le'),'s24':('pcm_s24le','s24le'),'s32':('pcm_s32le','s32le'),'f32':('pcm_f32le','f32le')}[kind]
    run_owned([shutil.which('ffmpeg'),'-hide_banner','-v','error',*_strict(path),'-nostdin','-threads','2','-filter_threads','1',
      '-protocol_whitelist','file','-f',INPUT_FORMATS[Path(path).suffix.lower()],'-i',str(path),'-map','0:a:0',
      '-af',normalization_filter(encoding),'-c:a',codec,'-f',format,'pipe:1'],stage,stop,max(300,duration*2),telemetry=telemetry)
    return proof.result()


def normalized_references(stage,copies,encoding,stop,durations,report=None):
    """Canonical proof of the complete normalized source audio: one f64 decode per track, hashed per track and joined.

    The encoder is later fed this same normalized PCM as a stream (stream_normalized), and every fed
    byte must reproduce these proofs. No uncompressed copy of the book is ever written to disk.
    """
    aggregate=NativePcmHash(encoding['channels']);total=sum(durations);count=len(copies)
    step=StepProgress(report,'checking audio',total,'seconds',count);references=[]
    for index,(name,duration) in enumerate(zip(copies,durations)):
        offset=sum(durations[:index]);step.update(offset,index+1,force=True)
        references.append(normalized_pcm_evidence(stage/name,stage,stop,duration,encoding,aggregate=aggregate,
            on_seconds=lambda seconds,offset=offset,index=index,duration=duration:step.update(offset+min(duration,seconds),index+1)))
    step.update(total,count,force=True)
    joined=aggregate.result()
    if joined['sample_count']!=sum(reference['sample_count'] for reference in references):raise ValidationError('Joined original normalized sample count changed')
    return references,joined


def stream_normalized(write,stage,copies,durations,encoding,stop,references,joined,report=None):
    """Feed the encoder the complete normalized f64 PCM, track by track, re-proving every byte fed.

    Each track's stream must equal its reference proof, and the whole fed stream the joined proof,
    before the encoder's input is closed; any difference stops the encoder and nothing is published.
    The decode is the reference decode (same filter, codec and format), so the bytes are identical.
    """
    aggregate=NativePcmHash(encoding['channels']);total=sum(durations);per_second=encoding['sample_rate']*encoding['channels']*8;fed=0
    step=StepProgress(report,'encoding',total,'seconds');step.update(0,force=True)
    for name,duration,reference in zip(copies,durations,references):
        proof=NativePcmHash(encoding['channels'])
        with owned_stream([shutil.which('ffmpeg'),'-hide_banner','-v','error',*_strict(stage/name),'-nostdin','-threads','2','-filter_threads','1',
              '-protocol_whitelist','file','-f',INPUT_FORMATS[Path(name).suffix.lower()],'-i',str(stage/name),'-map','0:a:0',
              '-af',normalization_filter(encoding),'-c:a','pcm_f64le','-f','f64le','pipe:1'],stage,stop,max(300,duration*2),read=True) as decoder:
            while block:=decoder.stdout.read1(1024*1024):
                proof.feed(block);aggregate.feed(block);write(block);fed+=len(block)
                step.update(fed/per_second)
        if proof.result()!=reference:raise ValidationError('Streamed normalized PCM differs from its complete-source proof')
    if aggregate.result()!=joined:raise ValidationError('Streamed normalized PCM differs from the complete ordered source proof')
    step.update(total,force=True)


def _chapter_diagnostic(path,chapter,index,duration,predicate,**extra):
    # JSON-safe values also preserve the original strings for unreadable/nonfinite timestamps.
    def number(value):
        try:
            parsed=float(value)
            return parsed if math.isfinite(parsed) else str(value)
        except (TypeError,ValueError,OverflowError):return str(value) if value is not None else None
    tags=chapter.get('tags') or {}
    return {'file':Path(path).name,'path':str(path),'chapter_index':index,
      'chapter_id':chapter.get('id',index),'chapter_title':tags.get('title',''),
      'predicate':predicate,'start':number(chapter.get('start_time')),'end':number(chapter.get('end_time')),
      'duration':number(duration),**extra}


def _checked_chapters(path,chapters,duration,*,terminal_end=None):
    """The existing 50 ms overlap / 250 ms endpoint tolerances remain unchanged."""
    if not isinstance(duration,(int,float)) or not math.isfinite(duration) or duration<=0:
        raise ValidationError('Complete source audio duration cannot be verified: '+str(path))
    result=[];previous=0;previous_title=''
    for index,chapter in enumerate(chapters):
        def fail(predicate,**extra):raise ChapterValidationError(_chapter_diagnostic(path,chapter,index,duration,predicate,**extra))
        try:
            start=float(chapter['start_time']);end=float(chapter['end_time'])
        except (ValueError,TypeError,KeyError,OverflowError):fail('unreadable_time')
        if not all(math.isfinite(value) for value in (start,end)):fail('unreadable_time')
        if start<0:fail('start_before_audio')
        if end<=start:fail('end_not_after_start')
        if start<previous-.05:fail('overlap',previous_chapter_title=previous_title,previous_end=previous)
        if start>=duration:fail('start_beyond_audio')
        if end>duration+.25 and (terminal_end is None or index!=len(chapters)-1):fail('end_exceeds_audio')
        if terminal_end is not None and index==len(chapters)-1:
            end=terminal_end
            if not math.isfinite(end) or end<=start or round(end*1000)<=round(start*1000):fail('end_not_after_start')
        title=chapter.get('tags',{}).get('title','')
        if not isinstance(title,str):fail('invalid_title')
        result.append({'start':round(start*1000),'end':round(end*1000),'title':title});previous=end;previous_title=title
    return result


def source_chapters(path,stage,stop,duration):
    """Strict by default, including every standalone whole-M4B preservation path."""
    return _checked_chapters(path,probe(path,stage,stop).get('chapters',[]),duration)


def verified_source_chapters(path,stage,stop,duration,*,source=None,on_check=None):
    """For joined parts only: prove an otherwise valid final-end correction on these exact bytes.

    The serializable receipt is evidence, never a reusable capability. Call again on the
    protected staging copy before conversion. No source or candidate is written here.
    """
    def stopped():
        if stop.is_set():raise Paused('Source chapter verification paused; this book restarts')
    def held_hash(held):
        value=hashlib.sha256()
        for block in held.chunks():stopped();value.update(block)
        return value.hexdigest()
    stopped()
    # Probe/decoding use the name while this lease forbids replacing or writing the file.
    with VerifiedFile(path) as held:
        raw=probe(path,stage,stop);chapters=raw.get('chapters',[])
        try:return {'chapters':_checked_chapters(path,chapters,duration),'terminal_end_correction':None}
        except ChapterValidationError as failure:
            diagnostic=failure.chapter_diagnostic
            if diagnostic['predicate']!='end_exceeds_audio' or diagnostic['chapter_index']!=len(chapters)-1:raise
            # Validate all titles and every boundary before starting expensive proof work.
            _checked_chapters(path,chapters,duration,terminal_end=duration)
        if Path(path).suffix.lower()!='.m4b':
            raise ChapterValidationError(diagnostic|{'predicate':'complete_audio_unverified','reason':'Terminal correction requires an M4B part'})
        if on_check is not None:on_check({'phase':'Checking source audio','reason':'terminal_chapter_end',**diagnostic})
        try:
            facts=held.facts();sha256=held_hash(held)
            if source is not None and (source.get('sha256')!=sha256 or source.get('size')!=facts['size'] or str(source.get('modified'))!=str(facts['modified'])):
                raise ChapterValidationError(diagnostic|{'predicate':'source_changed'})
            def read_at(offset,count):stopped();return held.read_at(offset,count)
            # Like m4b_repair.diagnose, use a check title for the read-only planner's
            # required metadata input. Its in-memory candidate is never streamed;
            # only intact track facts are consumed. No repair flags are permitted.
            plan=m4b_preservation.plan(facts['size'],read_at,{'title':'Chapter timing check'})
            audio=next(track for track in plan.tracks if track['handler']==b'soun')
            _,profile=audio_info(raw)
            stream=next(stream for stream in raw['streams'] if stream.get('codec_type')=='audio')
            rate=int(profile[1]);channels=profile[2]
            if rate<=0 or type(channels) is not int or channels<=0:raise ValidationError('Native audio rate/channels are invalid')
            stream_duration=float(stream['duration'])
            if not math.isfinite(stream_duration) or stream_duration<=0:raise ValidationError('Complete audio stream duration is unavailable')
            encoding={'sample_rate':rate,'channels':channels,'channel_layout':stream.get('channel_layout')}
            packets=copied_audio_evidence(path,stage,stop,duration,source_relative=True)
            if packets['relative_packet_timing']['packet_count']!=audio['samples']:
                raise ValidationError('Readable audio packets do not match the complete intact source sample table')
            pcm=native_pcm_evidence(path,stage,stop,duration,encoding)
            complete_duration=pcm['sample_count']/rate
            if abs(complete_duration-duration)>.25 or abs(complete_duration-stream_duration)>.25:
                raise ValidationError('Complete decoded audio duration disagrees with the reviewed source or audio stream')
            corrected=_checked_chapters(path,chapters,complete_duration,terminal_end=complete_duration)
            if held.refresh()!=facts or held_hash(held)!=sha256:
                raise ChapterValidationError(diagnostic|{'predicate':'source_changed'})
            stopped()
        except (Paused,TimeoutError):raise
        except ChapterValidationError:raise
        except (ValueError,OSError,KeyError,TypeError,StopIteration,OverflowError) as error:
            raise ChapterValidationError(diagnostic|{'predicate':'complete_audio_unverified','reason':str(error)}) from error
        receipt={'schema':'terminal-chapter-end-v1','source_sha256':sha256,'source_facts':facts,
          'chapter_index':diagnostic['chapter_index'],'chapter_id':diagnostic['chapter_id'],
          'chapter_title':diagnostic['chapter_title'],'original_end':diagnostic['end'],
          'corrected_end':corrected[-1]['end']/1000,'decoded_duration':complete_duration,
          'native_pcm_evidence':pcm,'copied_audio_evidence':packets,'source_track_sha256':audio['sha256']}
        return {'chapters':corrected,'terminal_end_correction':receipt}


def part_chapter_name(member):
    """Ruling 19a: the chapter a part without chapters of its own becomes is named after the part: its title tag (unless
    it only repeats the album), else its file name."""
    tags={str(k).casefold():str(v) for k,v in (member.get('metadata') or {}).get('tags',{}).items()}
    title=' '.join(tags.get('title','').split())
    return title if title and title.casefold()!=' '.join(tags.get('album','').split()).casefold() else Path(member['path']).stem


def planned_chapter_titles(manifest):
    """The chapter titles a joined-parts book carries (ruling 19a): every part's own chapters in order, a part without
    chapters as one chapter named after it."""
    return [c['title'] for part in manifest['part_chapters'] for c in (part['chapters'] or [{'title':part['name']}])]


def joined_part_chapters(parts,durations):
    """Ruling 19a: the chapters of the joined book in ms, contiguous. Part i starts where the parts before it end (their
    decoded durations); each of its chapters keeps its title and its start within the part; a chapter ends where the next
    one starts; a part without chapters is one chapter named after it; repeated titles stay separate chapters."""
    starts=[];position=0.0
    for part,duration in zip(parts,durations):
        offset=round(position*1000);end=round((position+duration)*1000)
        for chapter in part['chapters'] or [{'start':0,'title':part['name']}]:
            start=min(max(offset+int(chapter['start']),offset),end-1)
            if starts and start<=starts[-1]['start']:raise ValidationError('Part chapters cannot be placed in order in the joined book')
            starts.append({'start':start,'title':str(chapter['title'])})
        position+=duration
    total=round(position*1000)
    return [dict(item,end=starts[i+1]['start'] if i+1<len(starts) else total) for i,item in enumerate(starts)]


def audio_packet_hash(path,stage,stop,duration):
    raw=run_owned([shutil.which('ffmpeg'),'-hide_banner','-v','error','-xerror','-nostdin','-protocol_whitelist','file',
      '-f',INPUT_FORMATS[Path(path).suffix.lower()],'-i',str(path),'-map','0:a:0','-c:a','copy','-f','hash','-hash','sha256','pipe:1'],stage,stop,max(300,duration*2),max_output=4096)
    value=raw.decode('ascii').strip()
    if not value.startswith('SHA256=') or len(value)!=71 or any(c not in '0123456789abcdef' for c in value[7:]):
        raise ValidationError('Compressed audio integrity proof is invalid')
    return value[7:]


class PacketTimingHash:
    """Bounded streaming proof of relative packet timing, order and durations."""
    def __init__(self):
        self.pending=b'';self.hash=hashlib.sha256();self.count=0;self.origin=None
    def feed(self,raw):
        parts=(self.pending+raw).split(b'\n');self.pending=parts.pop()
        if len(self.pending)>4096:raise ValidationError('M4B packet timing line exceeds its bound')
        for line in parts:
            if not line:continue
            values=dict(part.split(b'=',1) for part in line.split(b'|') if b'=' in part)
            try:pts=int(values[b'pts']);dts=int(values[b'dts']);duration=int(values[b'duration'])
            except (KeyError,ValueError):raise ValidationError('M4B packet timing cannot be verified')
            if duration<=0:raise ValidationError('M4B packet duration is invalid')
            try:
                skip=int(values.get(b'skip_samples',b'0'));discard=int(values.get(b'discard_padding',b'0'))
            except ValueError:raise ValidationError('M4B decoder trim semantics cannot be verified')
            if skip<0 or discard<0:raise ValidationError('M4B decoder trim semantics are invalid')
            if self.origin is None:self.origin=pts
            self.hash.update(f'{pts-self.origin},{dts-self.origin},{duration},{skip},{discard}\n'.encode('ascii'));self.count+=1
    def result(self):
        if self.pending or not self.count:raise ValidationError('M4B packet timing proof is incomplete')
        return {'sha256':self.hash.hexdigest(),'packet_count':self.count}


def _copy_presentation(stream, movie):
    """Map positive rational ticks to exact decoded-sample bounds, preserving holds."""
    try:
        if isinstance(stream['sample_rate'], bool):raise ValueError('Boolean sample rate')
        rate_text = str(stream['sample_rate'])
        if not rate_text.isascii() or not rate_text.isdecimal():raise ValueError('Invalid sample rate')
        rate = int(rate_text)
        parts = stream['time_base'].split('/')
        if len(parts) != 2 or not all(p.isascii() and p.isdecimal() for p in parts):raise ValueError('Malformed time base')
        numerator, denominator = (int(p) for p in parts)
        if rate <= 0 or numerator <= 0 or denominator <= 0:raise ValueError('Nonpositive clock')
        scale = Fraction(numerator * rate, denominator)
        if any(isinstance(stream[k], bool) for k in ('start_pts', 'duration_ts')):raise ValueError('Boolean bound')
        tick_values = [str(stream[k]) for k in ('start_pts', 'duration_ts')]
        if not all(v.lstrip('-').isascii() and v.lstrip('-').isdecimal() for v in tick_values):raise ValueError('Noninteger tick bound')
        start_ticks, duration_ticks = (int(v) for v in tick_values)
        if duration_ticks <= 0:raise ValueError('Nonpositive duration')
        start, end = start_ticks * scale, (start_ticks + duration_ticks) * scale
        if start.denominator != 1 or end.denominator != 1:raise ValueError('Fractional decoded-sample boundary')
        movie_start_exact = Fraction(str(movie['start_time'])) * rate
        movie_end_exact = Fraction(str(movie['duration'])) * rate
        if movie_end_exact <= 0:raise ValueError('Nonpositive movie duration')
        movie_start, movie_end = round(movie_start_exact), round(movie_end_exact)
    except (ValueError, TypeError, KeyError, OverflowError, ZeroDivisionError, AttributeError):
        raise ValidationError('M4B presentation bounds cannot be verified')
    if start != 0 or movie_start_exact != 0 or end <= 0 or abs(movie_end - end) > 1:
        raise ValidationError('M4B leading gaps or edit presentation require a verified preservation plan')
    return {'audio_start_sample':int(start), 'audio_end_sample':int(end),
            'movie_start_sample':movie_start, 'movie_end_sample':movie_end}


def copied_audio_evidence(path,stage,stop,duration,*,source_relative=False):
    executable=shutil.which('ffprobe')
    raw=run_owned([executable,'-v','error','-protocol_whitelist','file','-f',INPUT_FORMATS[Path(path).suffix.lower()],
      '-select_streams','a:0','-show_streams','-show_format','-show_data_hash','sha256','-of','json',str(path)],stage,stop,30)
    data=json.loads(raw);streams=data.get('streams',[])
    if len(streams)!=1:raise ValidationError('M4B decoder configuration is ambiguous')
    stream=streams[0]
    keys=('codec_name','profile','sample_rate','channels','channel_layout','time_base','extradata_hash')
    config={key:stream.get(key) for key in keys}
    if not config['extradata_hash'] or not config['time_base']:raise ValidationError('M4B decoder configuration evidence is missing')
    if source_relative:
        # Only the separate byte-exact preservation branch may retain existing
        # edits/gaps. The remux guard below remains unchanged and strict.
        presentation={key:stream.get(key) for key in ('start_pts','duration_ts','start_time','duration')}
        presentation['movie']={key:data.get('format',{}).get(key) for key in ('start_time','duration')}
        if any(presentation[key] is None for key in ('start_pts','duration_ts')):
            raise ValidationError('Source-relative M4B presentation evidence is missing')
        # format.start_time is the minimum over every stream, including the attached cover that
        # preservation adds to a coverless source (its 1/90000 clock rounds earlier). The movie
        # start is therefore taken, exactly, over the streams that are not attached pictures.
        listing=json.loads(run_owned([executable,'-v','error','-protocol_whitelist','file','-f',INPUT_FORMATS[Path(path).suffix.lower()],
          '-show_entries','stream=index,start_time:stream_disposition=attached_pic','-of','json',str(path)],stage,stop,30))
        starts=[item.get('start_time') for item in listing.get('streams',[]) if not (item.get('disposition') or {}).get('attached_pic')]
        try:presentation['movie']['start_time']=min(starts,key=Fraction)
        except (ValueError,TypeError,ZeroDivisionError):raise ValidationError('Source-relative M4B presentation evidence is missing')
    else:presentation=_copy_presentation(stream,data.get('format',{}))
    timing=PacketTimingHash()
    run_owned([executable,'-v','error','-protocol_whitelist','file','-f',INPUT_FORMATS[Path(path).suffix.lower()],
      '-select_streams','a:0','-show_packets','-show_entries','packet=pts,dts,duration:packet_side_data=side_data_type,skip_samples,discard_padding','-of','compact=p=0:nk=0',str(path)],
      stage,stop,max(300,duration*2),telemetry=timing)
    return {'decoder_configuration':config,'relative_packet_timing':timing.result(),'presentation':presentation}


class NativePcmHash:
    """Stream all decoded channels to a bounded digest, never a persistent PCM file."""
    def __init__(self,channels):
        self.frame_bytes=channels*8;self.bytes=0;self.hash=hashlib.sha256()
    def feed(self,raw):self.bytes+=len(raw);self.hash.update(raw)
    def result(self):
        if not self.bytes or self.bytes%self.frame_bytes:raise ValidationError('Native M4B decoded frame proof is incomplete')
        return {'sha256':self.hash.hexdigest(),'sample_count':self.bytes//self.frame_bytes,'bytes':self.bytes,'sample_format':'pcm_f64le'}


def native_pcm_evidence(path,stage,stop,duration,encoding,on_seconds=None,strict=True):
    """strict=False: the ordinary decode, for a file accepted as playing through with only a short glitch (play_through)."""
    proof=NativePcmHash(encoding['channels'])
    # on_seconds only for normalized working files, whose native rate and channels are the encoding's.
    telemetry=proof if on_seconds is None else PcmSeconds(proof,encoding['sample_rate'],encoding['channels'],8,on_seconds)
    # No resampling or channel selection: hash the decoder's complete native-rate,
    # all-channel output, including the effect of codec priming/discard/edit trims.
    run_owned([shutil.which('ffmpeg'),'-hide_banner','-v','error',*(['-xerror'] if strict else []),'-nostdin','-threads','2','-filter_threads','1',
      '-protocol_whitelist','file','-f',INPUT_FORMATS[Path(path).suffix.lower()],'-i',str(path),'-map','0:a:0',
      '-c:a','pcm_f64le','-f','f64le','pipe:1'],stage,stop,max(300,duration*2),telemetry=telemetry)
    return proof.result()|{'sample_rate':encoding['sample_rate'],'channels':encoding['channels'],'channel_layout':encoding.get('channel_layout')}

def _encode_private(manifest,stage,copies,durations,cover,stop,progress,encoding):
    original_copies=list(copies);joined=None;feed=None
    current=getattr(_ARTIFACTS,'current',None);repairs=[]
    if current is not None and len(current)>4:
        copies=list(copies)
        for index,item in enumerate(manifest['sources']):
            repaired=current[4].get((item['path'],item['sha256']))
            if repaired:
                if digest(stage/repaired['name'],stop)!=repaired['sha256']:raise ValidationError('MP3 working repair changed before encoding')
                copies[index]=repaired['name'];repairs.append(repaired['proof'])
    with ProtectedFiles([stage/name for name in copies if name not in original_copies]):
        for repaired in (current[4].values() if current is not None and len(current)>4 else ()):
            if digest(stage/repaired['name'],stop)!=repaired['sha256']:raise ValidationError('Protected MP3 working repair changed')
        return _encode_repaired_inputs(manifest,stage,copies,durations,cover,stop,progress,encoding,original_copies,repairs)


def _encode_repaired_inputs(manifest,stage,copies,durations,cover,stop,progress,encoding,original_copies,repairs):
    joined=None;feed=None
    if encoding.get('mode')=='normalize':
        # The protected source snapshots are the only inputs; their normalized audio is proven, then
        # streamed into the encoder and proven again byte for byte (no WAV or concat plan on disk).
        report=lambda value:progress('Checking sources',{'progress':value})
        references,joined=normalized_references(stage,copies,encoding,stop,durations,report)
        feed=lambda write,fed_report:stream_normalized(write,stage,copies,durations,encoding,stop,references,joined,fed_report)
    output,validation=_encode_inputs(manifest,stage,copies,durations,cover,stop,progress,encoding,original_copies,feed)
    if joined is not None:
        validation['normalized_joined_pcm']=joined;validation['normalized_pcm_codec']='pcm_f64le'
    if repairs:validation['source_working_repairs']=repairs
    minor=[{key:value[key] for key in ('file','source_index','lost_seconds','glitch_at_seconds','longest_silence_seconds','error_lines')}
           for key_,value in sorted(((k,v) for k,v in (_minor() or {}).items() if k!='lenient'),key=lambda pair:pair[1]['source_index'])]
    if minor:validation['minor_audio_damage']=minor  # the job record's note (Sergei's ruling 2026-11-20); never a hold
    return output,validation


def _encode_inputs(manifest,stage,copies,durations,cover,stop,progress,encoding,original_copies,feed=None):
    required=3*output_space_required(sum(item['size'] for item in manifest['sources']),durations,encoding,len(copies))+64*1024*1024
    if shutil.disk_usage(stage).free<required:raise OSError(errno.ENOSPC,'Staging space changed before output creation; originals retained')
    executable=shutil.which('ffmpeg')
    if not executable:raise ValidationError('Installed ffmpeg is required for audiobook creation')
    if feed is None:write_generated(stage/'inputs.txt',''.join(f"file '{name}'\n" for name in copies))
    review=manifest['metadata'];tags=approved_tags(manifest)
    if encoding.get('mode')=='copy' and encoding.get('codec')=='aac' and len(original_copies)==1 and Path(original_copies[0]).suffix.lower()=='.m4b':
        return _preserve_single_m4b(manifest,stage,original_copies[0],durations,cover,stop,progress,encoding,tags)
    return _encode_tagged(manifest,stage,copies,durations,cover,stop,progress,encoding,original_copies,feed,executable,review,tags)


def approved_tags(manifest):
    """The approved audiobook tags for the reviewed book; one definition for every output path."""
    review=manifest['metadata'];comments=manifest.get('comments','')
    if review.get('series'):
        comments+=('\n' if comments else '')+f"Series: {review['series']}\nSeries number: {review.get('number','')}"
    if review.get('narrator') and ('Narrator: '+review['narrator']) not in comments.splitlines():
        comments+=('\n' if comments else '')+'Narrator: '+review['narrator']
    # Keep edition clues distinct from canonical original-work identity. Unknown
    # private source tags remain losslessly recorded in the durable job manifest.
    edition=[]
    for item in manifest['sources']:
        source_metadata=item.get('metadata',{})
        for key,value in source_metadata.get('tags',{}).items():
            if key.casefold() in {'album','date','year','composer','publisher','copyright','language'} and value:
                # Futaba m-5: the edition lines are part of the comment too; cp1251 stored as ISO-8859-1 is written as
                # readable text (tag_text), as the chapter names and the comment's own text already are.
                import tag_text
                line='Source '+key+': '+(tag_text.text(value) if isinstance(value,str) else str(value))
                if line not in edition:edition.append(line)
        if source_metadata.get('edition_language'):
            line='Recording language: '+str(source_metadata['edition_language'])
            if line not in edition:edition.append(line)
    if edition:comments+=('\n' if comments else '')+'\n'.join(edition)
    tags={'title':review['title'],'album':review['title'],'artist':review['canonical_author'],
      'album_artist':review['canonical_author'],'genre':'Audiobook','media_type':'2','comment':comments}
    if review.get('series'):
        tags['album']=' - '.join([review['series'],review.get('number',''),review['title']])
        tags['grouping']=review['series']
        tags['sort_album']=tags['album']
        if str(review.get('number','')).isdigit() and 0<int(review['number'])<65536:
            tags['track']=str(int(review['number']))
    return tags


def preservation_tags(manifest,tags=None):
    """Tags written by metadata preservation (copy flow and in-place edit): approved tags plus the sort title."""
    tags=approved_tags(manifest) if tags is None else tags
    sort_title=audiobook_sort_title(manifest['metadata'])
    return tags|{'sort_name':sort_title} if sort_title!=manifest['metadata']['title'] else tags


def _encode_tagged(manifest,stage,copies,durations,cover,stop,progress,encoding,original_copies,feed,executable,review,tags):
    output=stage/'checked.m4b'
    reencode_alac=encoding.get('mode')=='alac_reencode'
    single_m4b=reencode_alac or encoding.get('mode')=='copy'
    if feed is not None:source_input=['-protocol_whitelist','pipe','-format_whitelist','f64le','-f','f64le','-ar',str(encoding['sample_rate']),'-ac',str(encoding['channels']),'-i','pipe:0']
    else:source_input=['-protocol_whitelist','file','-format_whitelist','concat,mp3,mov,aac,flac,ogg,wav,asf',
      *(['-f','mov','-i',str(stage/original_copies[0])] if single_m4b else ['-f','concat','-safe','1','-i',str(stage/'inputs.txt')])]
    # A source accepted as playing through with a short glitch is read by the ordinary decoder; the new output is checked strictly.
    strict=['-xerror'] if feed is not None or all(_strict(stage/name) for name in original_copies) else []
    args=[executable,'-hide_banner','-v','error',*strict,'-nostdin','-n','-threads','2','-filter_threads','1',*source_input,'-f','image2','-i',str(cover)]
    chapters=[];terminal_corrections=[]
    if reencode_alac:
        # ALAC packet timestamps and chapters stay on the container clock, even across an undecodable packet.
        encoding=encoding|{'source_presentation_seconds':_container_seconds(stage/original_copies[0],stage,stop)}
    preserved=source_chapters(stage/original_copies[0],stage,stop,encoding.get('source_presentation_seconds',sum(durations))) if single_m4b else []
    if single_m4b and manifest.get('source_chapters')!=preserved:
        raise ValidationError('Existing M4B chapters differ from the frozen complete source plan')
    if preserved:
        chapter_file=stage/'chapters.txt';text=';FFMETADATA1\n';chapters=preserved
        for chapter in chapters:
            text+=f"[CHAPTER]\nTIMEBASE=1/1000\nSTART={chapter['start']}\nEND={chapter['end']}\ntitle={ffmetadata_escape(chapter['title'])}\n"
        write_generated(chapter_file,text)
        args+=['-f','ffmetadata','-i',str(chapter_file),'-map_chapters','2']
    elif manifest.get('part_chapters') is not None:
        # Ruling 19a: joined .m4b parts, decoded and encoded once; every part's chapters, re-read from its protected
        # snapshot, must equal the plan frozen when the book was approved.
        parts=manifest['part_chapters']
        if encoding.get('mode')!='normalize' or len(parts)!=len(original_copies):raise ValidationError('Joined part chapter plan must match the protected parts')
        current=getattr(_ARTIFACTS,'current',None)
        for index,(part,name,duration,item) in enumerate(zip(parts,original_copies,durations,manifest['sources'])):
            # Snapshot mtime differs from the original; its full hash/size must still be
            # the frozen source. A saved correction receipt never substitutes for proof.
            bound=item|{'modified':fingerprint(stage/name)['modified']}
            repaired=current[4].get((item['path'],item['sha256'])) if current and len(current)>4 else None
            if repaired and repaired.get('kind')=='m4b_part' and copies[index]==repaired['name']:
                # 0.30.0: a repaired part's chapters are proven on its repaired copy (its plan was made on the same repair).
                name=repaired['name'];bound={'sha256':repaired['sha256'],'size':repaired['size'],'modified':fingerprint(stage/name)['modified']}
            # A part accepted with a short glitch (play_through) is shorter by the dropped frames; its chapters belong to its
            # container, so they are checked against the container's own length.
            checked=verified_source_chapters(stage/name,stage,stop,duration if _strict(stage/name) else _container_seconds(stage/name,stage,stop),source=bound,
                on_check=lambda value:progress('Checking source audio',{'chapter_check':value}))
            if checked['chapters']!=part['chapters']:
                # Senua M5: a damaged part whose last chapter ran past its audio was planned without a repair; its last end is
                # proven here, on the repaired copy, by the terminal correction's full decode. Every other boundary must match.
                if not (part.get('repaired_terminal') is True and name!=original_copies[index] and checked['terminal_end_correction']
                        and _same_except_last_end(checked['chapters'],part['chapters'])):
                    raise ValidationError('Part chapters differ from the frozen plan')
            if checked['terminal_end_correction']:
                terminal_corrections.append(checked['terminal_end_correction']|{'source_path':item['path']}|({'repaired_part':True} if name!=original_copies[index] else {}))
        chapters=joined_part_chapters(parts,durations)
        chapter_file=stage/'chapters.txt';text=';FFMETADATA1\n'
        for chapter in chapters:
            text+=f"[CHAPTER]\nTIMEBASE=1/1000\nSTART={chapter['start']}\nEND={chapter['end']}\ntitle={ffmetadata_escape(chapter['title'])}\n"
        write_generated(chapter_file,text)
        args+=['-f','ffmetadata','-i',str(chapter_file),'-map_chapters','2']
    elif manifest.get('chapters') and not single_m4b:
        if len(manifest['chapters'])!=len(copies):raise ValidationError('Chapter plan must match the reviewed source boundaries')
        chapter_file=stage/'chapters.txt';text=';FFMETADATA1\n';position=0
        for name,duration in zip(manifest['chapters'],durations):
            start=round(position*1000);position+=duration;end=round(position*1000)
            chapters.append({'start':start,'end':end,'title':str(name)})
            text+=f'[CHAPTER]\nTIMEBASE=1/1000\nSTART={start}\nEND={end}\ntitle={ffmetadata_escape(name)}\n'
        write_generated(chapter_file,text)
        args+=['-f','ffmetadata','-i',str(chapter_file),'-map_chapters','2']
    else:args+=['-map_chapters','-1']
    if reencode_alac:audio_args=['-c:a','alac','-threads:a','2']
    elif single_m4b:audio_args=['-c:a','copy']
    else:audio_args=['-af','asetpts=N/SR/TB','-c:a','aac','-b:a',str(encoding['bitrate']),'-ar',str(encoding['sample_rate']),'-ac',str(encoding['channels']),'-threads:a','2']
    args+=['-map','0:a:0','-map','1:v:0','-map_metadata:g','-1',*audio_args,'-c:v','copy','-disposition:v:0','attached_pic','-movflags','+faststart+disable_chpl']
    for name,value in tags.items():args+=['-metadata',name+'='+value]
    args+=(['-nostats'] if feed is not None else ['-progress','pipe:1','-stats_period','1','-nostats'])+['-f','mp4',str(output)]
    progress('Creating audio',{'duration':sum(durations),'source_durations':durations,'source_pcm_frames':[round(d*44100) for d in durations],'source_pcm_rate':44100,'encoding':encoding})
    plan_generated(output)
    if feed is not None:
        # Progress is the audio fed so far; the encoder trails it by at most a pipe buffer.
        with owned_stream(args,stage,stop,max(300,sum(durations)*2),write=True) as encoder:
            feed(encoder.stdin.write,lambda value:progress('Creating audio',{'progress':value}))
    else:run_owned(args,stage,stop,max(300,sum(durations)*2),telemetry=EncodingProgress(sum(durations),lambda value:progress('Creating audio',{'progress':value})))
    chapter_format=None
    sort_title=audiobook_sort_title(review)
    if chapters or sort_title!=review['title']:
        compatible=stage/'compatible.m4b'
        plan_generated(compatible)
        chapter_format=normalize(output,compatible,stop,sort_title=sort_title if sort_title!=review['title'] else None,normalize_chapters=bool(chapters))
        output=compatible
    with VerifiedFile(output) as held_output:
        progress('Checking output',{})
        validation=validate(output,manifest,durations,chapters,stage,stop,encoding)
        if terminal_corrections:validation['terminal_end_corrections']=terminal_corrections
        if single_m4b and not reencode_alac:
            source_hash=audio_packet_hash(stage/original_copies[0],stage,stop,sum(durations))
            output_hash=audio_packet_hash(output,stage,stop,sum(durations))
            if source_hash!=output_hash:raise ValidationError('Remux changed the complete compressed audio payload')
            source_evidence=copied_audio_evidence(stage/original_copies[0],stage,stop,sum(durations))
            output_evidence=copied_audio_evidence(output,stage,stop,sum(durations))
            if source_evidence!=output_evidence:raise ValidationError('Remux changed the decoder configuration or relative audio packet timing')
            validation['copied_audio_evidence']=output_evidence
            validation['audio_packet_sha256']=output_hash
        if single_m4b:
            source_pcm=native_pcm_evidence(stage/original_copies[0],stage,stop,sum(durations),encoding,strict=not reencode_alac)
            output_pcm=native_pcm_evidence(output,stage,stop,sum(durations),encoding)
            if source_pcm!=output_pcm:raise ValidationError('Output changed full native decoded audio samples or decoder trim effects')
            validation['native_pcm_evidence']=output_pcm
            validation['preserved_source_chapters']=chapters
        if chapter_format:
            validation['chapter_format']=chapter_format
            remember_generated(stage/'checked.m4b',chapter_format['input_sha256'],chapter_format['old_file_size'])
            remember_generated(output,validation['sha256'],validation['size'])
        else:remember_generated(output,validation['sha256'],validation['size'])
        for item in manifest['sources']:same_source(item,stop)
        if digest(reviewed_cover_path(manifest['cover']),stop)!=manifest['cover']['sha256']:raise ValidationError('Selected cover changed — review required')
        if held_output.sha256()!=validation['sha256'] or held_output.facts()['size']!=validation['size']:
            raise ValidationError('Final output differs from its leased verification artifact')
        return output,validation


def _preserve_single_m4b(manifest,stage,name,durations,cover,stop,progress,encoding,tags):
    """One compressed candidate; no remux or chapter/timescale reconstruction."""
    source=stage/name;output=stage/PRESERVATION_CANDIDATE_NAME;expected=sum(durations)
    tags=preservation_tags(manifest,tags)
    chapter_seconds=expected if _strict(source) else _container_seconds(source,stage,stop)  # a short glitch shortens the decode only
    chapters=source_chapters(source,stage,stop,chapter_seconds)
    if manifest.get('source_chapters')!=chapters:
        raise ValidationError('Existing M4B chapters differ from the frozen complete source plan')
    cover_bytes=Path(cover).read_bytes()
    if len(cover_bytes)>MAX_IMAGE or hashlib.sha256(cover_bytes).hexdigest()!=manifest['cover']['sha256']:
        raise ValidationError('Protected cover differs from reviewed artwork')
    try:
        with VerifiedFile(source) as held_source,open(source,'rb') as incoming:
            source_facts=held_source.facts()
            def read_at(offset,count):incoming.seek(offset);return incoming.read(count)
            approved=m4b_repair.approved_repairs(manifest);fixed=None
            image_count_repair=m4b_preservation.REPAIR_CHAPTER_IMAGE_COUNT in approved
            try:plan=m4b_preservation.plan(source_facts['size'],read_at,tags,cover_bytes,approved)
            except m4b_preservation.Refused:
                # Sergei's ruling on damaged parts (2026-11-19): container-only damage (m4b_repair.CONTAINER_ONLY) is no damage.
                # Diagnosed read-only; the fix is applied here and the audio proven intact below before the book converts.
                if approved:raise
                diagnosis=m4b_repair.diagnose(source_facts['size'],read_at)
                if not m4b_repair.container_only(diagnosis):raise
                fixed=frozenset(item['kind'] for item in diagnosis['repairs'])
                plan=m4b_preservation.plan(source_facts['size'],read_at,tags,cover_bytes,fixed)
            repair_note=m4b_repair.confirm(manifest,plan) if fixed is None else None
            if shutil.disk_usage(stage).free<source_facts['size']+plan.tail_padding+len(plan.appended_media)+len(plan.appended_movie)+16*1024*1024:
                raise OSError(errno.ENOSPC,'Insufficient space for the single metadata candidate; originals retained')
            plan_generated(output)
            progress('Creating audio',{'encoding':encoding,'source_metadata_preservation':True})
            with open(output,'xb') as outgoing:
                receipt=m4b_preservation.stream_candidate(plan,read_at,outgoing.write,stop.is_set)
                outgoing.flush();os.fsync(outgoing.fileno())
            if receipt['source_sha256']!=manifest['sources'][0]['sha256']:
                raise ValidationError('Preservation source differs from frozen bytes')
            with VerifiedFile(output) as held_output,open(output,'rb') as candidate:
                def candidate_read(offset,count):candidate.seek(offset);return candidate.read(count)
                progress('Checking output',{})
                reread=m4b_preservation.verify_candidate(plan,read_at,held_output.facts()['size'],candidate_read,stop.is_set)
                if any(reread[key]!=receipt[key] for key in ('source_sha256','sha256','size')):
                    raise ValidationError('Preservation candidate differs from its creation receipt')
                if m4b_repair.silenced(plan):
                    output_evidence,output_pcm,silence_proof=m4b_repair.prove_silenced_tail(source,output,plan,stage,stop,expected,encoding,
                        evidence=copied_audio_evidence,run=run_owned)
                    repair_note=repair_note|{'silence_proof':silence_proof}
                else:
                    source_evidence=copied_audio_evidence(source,stage,stop,expected,source_relative=True)
                    output_evidence=copied_audio_evidence(output,stage,stop,expected,source_relative=True)
                    if source_evidence!=output_evidence:raise ValidationError('Preservation changed decoder, packets or presentation')
                    # A source accepted as playing through with a short glitch is compared by the same ordinary decode on both
                    # sides (its audio bytes are copied unchanged, so the glitch is the original's own).
                    strict=image_count_repair or bool(_strict(source))
                    source_pcm=native_pcm_evidence(source,stage,stop,expected,encoding,strict=strict)
                    output_pcm=native_pcm_evidence(output,stage,stop,expected,encoding,strict=strict)
                    if source_pcm!=output_pcm:raise ValidationError('Preservation changed complete native decoded audio')
                    if image_count_repair:
                        audio=next(track for track in plan.tracks if track['handler']==b'soun')
                        if output_evidence['relative_packet_timing']['packet_count']!=audio['samples']:
                            raise ValidationError('Chapter image repair: audio packets do not match the complete sample table')
                    if fixed is not None:
                        # The audio intact (prove_audio_intact's rules): equal packets, presentation and complete strict
                        # decodes above, and every packet of the audio track's sample table readable.
                        audio=next(track for track in plan.tracks if track['handler']==b'soun')
                        if output_evidence['relative_packet_timing']['packet_count']!=audio['samples']:
                            raise ValidationError('Container fix: audio packets do not match the complete sample table')
                        fixed={'repairs':[dict(item) for item in plan.repairs],'note':' '.join(item['description'] for item in plan.repairs),
                               'audio_intact':{'packets':output_evidence['relative_packet_timing'],'samples':audio['samples'],'native_pcm':output_pcm}}
                raw=probe(output,stage,stop);duration,profile=audio_info(raw)
                if profile!=(encoding.get('codec','aac'),str(encoding['sample_rate']),encoding['channels']):
                    raise ValidationError('Preserved output audio profile is incorrect')
                actual_chapters=source_chapters(output,stage,stop,chapter_seconds)
                if actual_chapters!=chapters:raise ValidationError('Preserved source chapter presentation changed')
                actual_tags={key.lower():str(value) for key,value in raw.get('format',{}).get('tags',{}).items()}
                # Demuxers omit empty text items; exact binary metadata bytes
                # were independently checked above, including an empty comment.
                if any(actual_tags.get(key,'')!=str(value) for key,value in tags.items()):
                    raise ValidationError('Preserved output approved metadata differs')
                if held_source.facts()!=source_facts or held_source.sha256()!=receipt['source_sha256']:
                    raise ValidationError('Preservation source identity changed')
                if held_output.sha256()!=receipt['sha256']:raise ValidationError('Preserved candidate identity changed')
                for item in manifest['sources']:same_source(item,stop)
                if digest(reviewed_cover_path(manifest['cover']),stop)!=manifest['cover']['sha256']:
                    raise ValidationError('Selected cover changed — review required')
                receipt.update(reread);receipt['pcm_verified']=True
                validation={'profile':manifest.get('profile',LEGACY_PROFILE),'encoding':encoding,'duration':duration,
                  'expected_duration':expected,'sha256':receipt['sha256'],'size':receipt['size'],'chapters':chapters,
                  'preserved_source_chapters':chapters,'source_durations':durations,'source_pcm_frames':[output_pcm['sample_count']],
                  'source_pcm_rate':output_pcm['sample_rate'],'decoded_duration':output_pcm['sample_count']/output_pcm['sample_rate'],
                  'native_pcm_evidence':output_pcm,'copied_audio_evidence':output_evidence,'metadata_preservation':receipt,
                  'checks':'Output checks passed','device':'Apple Books sync not checked','tags':actual_tags}
                if repair_note:validation['damage_repair']=repair_note
                if fixed is not None:validation['container_fix']=fixed  # no damage label: the book converted normally
                remember_generated(output,receipt['sha256'],receipt['size'])
                return output,validation
    except m4b_preservation.Refused as error:raise ValidationError('M4B preservation requires review: '+str(error)) from error


def validate(output,manifest,durations,chapters,stage,stop,encoding=None):
    raw=probe(output,stage,stop)
    duration,profile=audio_info(raw)
    encoding=encoding or {'bitrate':160000,'channels':2,'sample_rate':44100,'selection':'legacy fixed profile'}
    if profile!=(encoding.get('codec','aac'),str(encoding['sample_rate']),encoding['channels']):raise ValidationError('Output audio profile is incorrect')
    if encoding.get('mode') in ('copy','alac_reencode') and encoding.get('channel_layout'):
        actual_audio=next(stream for stream in raw['streams'] if stream.get('codec_type')=='audio')
        if actual_audio.get('channel_layout')!=encoding['channel_layout']:raise ValidationError('Copied M4B channel layout changed')
    expected=sum(durations);tolerance=max(.25,len(durations)*.1)
    # A repaired ALAC can end before the last broken packet, or retain its timestamp gap in the movie timeline.
    # Its complete playable sample count is checked separately below and its native PCM is verified losslessly.
    presentation=encoding['source_presentation_seconds'] if encoding.get('mode')=='alac_reencode' else expected
    if not min(expected,presentation)-tolerance<=duration<=max(expected,presentation)+tolerance:
        raise ValidationError(f'Output duration differs from reviewed sources: expected{expected:.3f}s, actual{duration:.3f}s, tolerance{tolerance:.3f}s')
    pictures=[s for s in raw.get('streams',[]) if s.get('codec_type')=='video' and s.get('disposition',{}).get('attached_pic')==1]
    if len(pictures)!=1:raise ValidationError('Output must contain exactly one attached cover')
    if any(s.get('codec_type')=='video' and s not in pictures for s in raw.get('streams',[])):raise ValidationError('Unexpected video stream in audiobook output')
    tags={k.lower():str(v) for k,v in raw.get('format',{}).get('tags',{}).items()}
    review=manifest['metadata']
    expected_tags=([('title',review['title'])] if review.get('title') else [])+[('artist',review['canonical_author']),('album_artist',review['canonical_author']),('media_type','2')]
    sort_title=audiobook_sort_title(review)
    if sort_title!=review['title']:expected_tags.append(('sort_name',sort_title))
    if review.get('series'):
        expected_tags += [('grouping',review['series']),('album',' - '.join([review['series'],review.get('number',''),review['title']]))]
        if str(review.get('number','')).isdigit() and 0<int(review['number'])<65536:expected_tags.append(('track',str(int(review['number']))))
    for key,value in expected_tags:
        actual=tags.get(key,'' if manifest.get('manual_conversion') and key in ('artist','album_artist') else None)
        if actual!=value:raise ValidationError('Output metadata check failed: '+key)
    picture=Path(stage)/(uuid.uuid4().hex+('.png' if pictures[0].get('codec_name')=='png' else '.jpg'))
    plan_generated(picture)
    run_owned([shutil.which('ffmpeg'),'-v','error','-nostdin','-n','-protocol_whitelist','file','-i',str(output),'-map','0:v:0','-c:v','copy','-frames:v','1',str(picture)],stage,stop,30)
    if digest(picture,stop)!=manifest['cover']['sha256']:raise ValidationError('Attached cover bytes differ from the reviewed artwork')
    remember_generated(picture,manifest['cover']['sha256'],picture.stat().st_size)
    actual=raw.get('chapters',[])
    if len(actual)!=len(chapters):raise ValidationError('Output chapter count does not match the reviewed optional plan')
    for item,wanted in zip(actual,chapters):
        if item.get('tags',{}).get('title')!=wanted['title'] or abs(float(item['start_time'])-wanted['start']/1000)>.05 or abs(float(item['end_time'])-wanted['end']/1000)>.05:
            raise ValidationError('QuickTime chapter titles/boundaries differ from the reviewed plan')
    actual_samples_duration=decoded_duration(output,stage,stop,expected)
    if abs(actual_samples_duration-expected)>tolerance:
        raise ValidationError('Decoded output samples do not match the reviewed source audio')
    return {'profile':manifest.get('profile',LEGACY_PROFILE),'encoding':encoding,'duration':duration,'expected_duration':expected,'duration_tolerance':tolerance,
      'sha256':digest(output,stop),'size':output.stat().st_size,'chapters':chapters,
      'source_durations':durations,'source_pcm_frames':[round(d*44100) for d in durations],'source_pcm_rate':44100,'decoded_duration':actual_samples_duration,'checks':'Output checks passed','device':'Apple Books sync not checked','tags':tags}

def publish(output,manifest,validation,stop,journal,revision_guard,review_lock=None,report=None):
    destination=ordinary(manifest['destination']);root=ordinary(manifest.get('output_root',manifest['root']))
    if destination.suffix.lower()!='.m4b':raise ValidationError('Only a reviewed M4B destination can be published')
    if any(os.path.normcase(str(destination))==os.path.normcase(item['path']) for item in manifest['sources']):raise ValidationError('Output must be distinct from every source')
    # Measured: every source is re-checked, the audiobook is copied, then every source is re-checked again.
    step=StepProgress(report,'publishing',2*sum(int(item.get('size') or 0) for item in manifest['sources'])+int(validation.get('size') or 0),'bytes');done=[0]
    def read(count):done[0]+=count;step.update(done[0])
    step.update(0,force=True)
    for item in manifest['sources']:same_source(item,stop,read)
    if not revision_guard():raise ValidationError('Candidate review changed — review required')
    with DirectoryBoundary(root,destination.parent,create=True) as boundary:
        if destination.exists():raise FileExistsError('An audiobook already exists at this path; nothing was overwritten')
        if shutil.disk_usage(destination.parent).free<validation['size']+16*1024*1024:raise ValidationError('Insufficient destination space')
        temporary=destination.parent/('.books-arranger-'+manifest['job_id']+'-'+manifest.get('attempt_id',str(uuid.uuid4()))+'.partial')
        journal('copying',{'temporary':str(temporary),'destination':str(destination),'validation':validation,'parent_identity':boundary.identities})
        copy_owned(output,temporary,validation['sha256'],stop,read)
        if stop.is_set():raise Paused('Publication paused; owned temporary retained for recovery')
        for item in manifest['sources']:same_source(item,stop,read)
        step.update(done[0],force=True)
        if digest(reviewed_cover_path(manifest['cover']),stop)!=manifest['cover']['sha256']:raise ValidationError('Cover changed — review required')
        with review_lock if review_lock is not None else contextlib.nullcontext():
            if not revision_guard():raise ValidationError('Candidate review changed — review required')
            boundary.revalidate()
            journal('publishing',{'temporary':str(temporary),'destination':str(destination),'validation':validation,'parent_identity':boundary.identities})
            publish_no_replace(temporary,destination,boundary,validation['sha256'],validation['size'])
        if digest(destination)!=validation['sha256']:raise ValidationError('Published output hash did not match the checked artifact')
        journal('completed',{'destination':str(destination),'validation':validation})
    return str(destination)
