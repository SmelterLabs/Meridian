"""Isolated executable smoke: owns ports 8750/8850 only while this script runs."""
from pathlib import Path
import base64, json, os, socket, subprocess, sys, time, urllib.request, urllib.error, uuid
ROOT = Path(__file__).resolve().parents[1]
EXE = Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT/'target'/'debug'/'meridian-runtime.exe'
STATE = ROOT/'target'/('smoke-'+uuid.uuid4().hex)
for port in [8750,8850]:
    with socket.socket() as sock:
        if sock.connect_ex(('127.0.0.1',port)) == 0:
            raise SystemExit(f'Port {port} already owned; refusing to disturb running service')
for name in ['roaming','local','home','temp','project']:
    (STATE/name).mkdir(parents=True,exist_ok=True)
env = os.environ.copy()
env.update(APPDATA=str(STATE/'roaming'),LOCALAPPDATA=str(STATE/'local'),USERPROFILE=str(STATE/'home'),HOME=str(STATE/'home'),TEMP=str(STATE/'temp'),TMP=str(STATE/'temp'))
log = (STATE/'runtime.log').open('wb')
proc = subprocess.Popen([str(EXE)],cwd=STATE,env=env,stdout=log,stderr=log,creationflags=subprocess.CREATE_NO_WINDOW if os.name=='nt' else 0)
def req(path,body=None,headers=None):
    data = None if body is None else json.dumps(body).encode()
    h={'Content-Type':'application/json','X-Meridian-Client':'cockpit'}
    if headers is not None: h=headers
    request=urllib.request.Request('http://127.0.0.1:8750'+path,data=data,headers=h)
    try:
        with urllib.request.urlopen(request,timeout=5) as response:
            return response.status,json.loads(response.read() or b'null'),response.headers
    except urllib.error.HTTPError as error:
        return error.code,json.loads(error.read() or b'null'),error.headers
def ws_handshake(origin):
    with socket.create_connection(('127.0.0.1',8850),timeout=5) as sock:
        key=base64.b64encode(os.urandom(16)).decode()
        sock.sendall((f'GET / HTTP/1.1\r\nHost: 127.0.0.1:8850\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\nOrigin: {origin}\r\n\r\n').encode())
        return sock.recv(4096).split(b'\r\n',1)[0]
try:
    deadline=time.monotonic()+15
    while time.monotonic()<deadline:
        if proc.poll() is not None: raise RuntimeError('Runtime exited: '+(STATE/'runtime.log').read_text(errors='replace'))
        try:
            status,health,_=req('/health')
            if status==200: break
        except OSError: time.sleep(.1)
    else: raise RuntimeError('Runtime health timeout')
    assert health['service']=='meridian-runtime',health
    assert health['ws_addr']=='127.0.0.1:8850',health
    assert req('/pty/list_sessions')[1]==[]
    assert req('/projects')[0]==200
    assert (STATE/'roaming'/'com.smelterlabs.meridian'/'daemon-token').is_file()
    assert (STATE/'local'/'com.smelterlabs.meridian'/'fleet-bus.json').is_file()
    assert not (STATE/'home'/'.meridian'/'projects.json').exists(), 'read must not write registry'
    folder=str(STATE/'project')
    row={'key':'smoke','name':'Smoke','folder':folder,'created_at':'2026-09-22','last_active_at':'2026-09-22','workers':[{'id':'smoke-1','folder':folder+'-worker','label':'Worker 1'}],'seat_eligibility':[{'id':'smoke-1','reviewOnly':True,'future':{'retain':1}}]}
    registry=STATE/'home'/'.meridian'/'projects.json'
    registry.parent.mkdir(parents=True,exist_ok=True)
    registry.write_text(json.dumps([row]),encoding='utf-8')
    assert req('/projects/pinned',{'folder':folder,'pinned':True},headers={'Content-Type':'application/json'})[0]==403
    assert req('/projects/pinned',{'folder':folder,'pinned':True})[0]==200
    stored=json.loads(registry.read_text(encoding='utf-8'))
    saved=next(r for r in stored if r.get('key')=='smoke')
    assert saved['seat_eligibility'][0]['reviewOnly'] is True
    assert saved['seat_eligibility'][0]['future']=={'retain':1}
    status,_,headers=req('/pty/list_sessions',headers={'Origin':'http://localhost:8740'})
    assert status==200 and headers['Access-Control-Allow-Origin']=='http://localhost:8740'
    for path in ['/dashboard/snapshot','/relay/overview','/notifier','/gpus']:
        assert req(path)[0]==400,path
    assert b'101' in ws_handshake('http://localhost:8740')
    assert b'403' in ws_handshake('https://evil.example')
    payload={'id':'smoke-cmd','program':'cmd','cwd':folder,'model':'','effort':'','permission_mode':'','resume':'','rows':24,'cols':80,'seat_role':'desk','kickoff':''}
    status,body,_=req('/pty/start',payload)
    assert status==200,(status,body)
    assert req('/pty/write',{'id':'smoke-cmd','viewer':'pm-automation','data':'echo MERIDIAN_RUNTIME_SMOKE\r\n'})[0]==200
    deadline=time.monotonic()+8
    while time.monotonic()<deadline:
        _,tail,_=req('/pty/read_tail?id=smoke-cmd&max_bytes=8192')
        if 'MERIDIAN_RUNTIME_SMOKE' in str(tail): break
        time.sleep(.1)
    else: raise RuntimeError('PTY output did not arrive')
    assert req('/pty/resize',{'id':'smoke-cmd','viewer':'pm-automation','rows':30,'cols':100})[0]==200
    assert req('/pty/size?id=smoke-cmd')[1]==[100,30]
    assert req('/pty/close',{'id':'smoke-cmd'})[0]==200
    assert req('/daemon/shutdown',{})[0]==200
    proc.wait(timeout=10)
    assert proc.returncode==0,proc.returncode
    print('PASS: health, independent state/token, registry reviewOnly persistence, mutation header, CORS, route retirement, WS handshake/origin, real cmd PTY/write/read/resize/close, graceful shutdown')
    print('Isolated evidence: '+str(STATE))
finally:
    if proc.poll() is None:
        proc.terminate()
        proc.wait(timeout=10)
    log.close()

