"""Read-only HTTP/WebSocket proxy fixture. Never forwards to the user's server."""
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
from urllib.parse import urlsplit,parse_qs
import json,time,hashlib,base64,struct,socket,threading
DEFAULT_ID='mobile-preset-fixture-session'
OTHER_ID='QA_OTHER_SESSION'
OLD_ID='QA_OLD_SESSION'
class PresetFixture:
 def __init__(self,token):
  self.token=token;self.requests=[];self.ws=[];self.auth_count=0;self.auth_attempts=0;self.fail_auth=False;self.reject_auth=False;self.cookie_generation=1;self.work_state='idle';self.auth_delay=0;self.lock=threading.Lock()
 def audit(self):
  with self.lock:return {'auth_count':self.auth_count,'auth_attempts':self.auth_attempts,'cookie_generation':self.cookie_generation,'requests':list(self.requests),'ws_ops':list(self.ws),'writes':[r for r in self.requests if r['method']!='GET']}
 def task(self,sid,old=False):
  return {'id':sid,'workspaceId':'project-a' if old or sid==OTHER_ID else 'project-b','title':'旧服务器窗口' if old else '另一个窗口' if sid==OTHER_ID else '指定窗口 · 启动验收','agent':'codex','model':'qa-model','accessMode':'workspace','reasoningEffort':'medium','archived':False,'pinned':False,'status':self.work_state if sid==OTHER_ID else 'idle','lastSeq':2 if sid==OTHER_ID and self.work_state=='running' else 4,'createdAt':'2026-11-20T00:00:00Z','updatedAt':'2026-11-20T00:00:00Z'}
 def events(self,sid):
  text='这里只读展示验收结果，没有向任何真实服务器发送消息。'
  defs=[('user.message',{'text':'隔离的预置启动验收'}),('turn.started',{}),('assistant.message',{'text':text,'nativePhase':'final_answer'}),('turn.completed',{'status':'completed','answerItemKeys':['qa-3']})]
  if sid==OTHER_ID and self.work_state=='running':defs=defs[:2]
  return [{'sessionId':sid,'seq':i,'turnId':'qa-turn','itemKey':'qa-'+str(i),'kind':kind,'data':data,'native':{},'at':'2026-11-20T00:00:00Z'} for i,(kind,data) in enumerate(defs,1)]
 def server(self):
  fixture=self
  class Handler(BaseHTTPRequestHandler):
   protocol_version='HTTP/1.1'
   def log_message(self,*args):pass
   def respond(self,value,status=200,headers=None):
    body=json.dumps(value,ensure_ascii=False,separators=(',',':')).encode()
    self.send_response(status);self.send_header('Content-Type','application/json; charset=utf-8');self.send_header('Content-Length',str(len(body)))
    for k,v in (headers or {}).items():self.send_header(k,v)
    self.end_headers();self.wfile.write(body)
   def do_POST(self):self.reject()
   def do_PUT(self):self.reject()
   def do_PATCH(self):self.reject()
   def do_DELETE(self):self.reject()
   def do_CONNECT(self):self.reject()
   def reject(self):
    url=urlsplit(self.path)
    host=url.hostname or self.headers.get('Host','').split(':')[0]
    if host in ['webdcc.example.test','old-server.test']:
     with fixture.lock:fixture.requests.append({'method':self.command,'host':host,'path':url.path})
    self.close_connection=True;self.respond({'error':'Read-only fixture rejects all writes'},405)
   def do_GET(self):
    url=urlsplit(self.path);host=url.hostname or self.headers.get('Host','').split(':')[0];path=url.path;old=host=='old-server.test'
    if host not in ['webdcc.example.test','old-server.test']:
     self.respond({},204);return
    with fixture.lock:fixture.requests.append({'method':'GET','host':host,'path':path})
    if path=='/' and 'token' in parse_qs(url.query):
     with fixture.lock:fixture.auth_attempts+=1
     token=parse_qs(url.query)['token'][0]
     if not old and fixture.auth_delay:time.sleep(fixture.auth_delay)
     if fixture.reject_auth and not old:self.respond({'error':'Unauthorized'},401);return
     if fixture.fail_auth:self.respond({'error':'Fixture temporarily unavailable'},503);return
     if token not in [fixture.token,'fixture-old-token']:self.respond({'error':'Unauthorized'},401);return
     with fixture.lock:fixture.auth_count+=1
     self.respond({},302,{'Set-Cookie':'wdcc-auth=fixture-session-'+str(fixture.cookie_generation)+'; HttpOnly; Path=/; Max-Age=2592000','Location':'http://'+host+'/'});return
    if ('wdcc-auth=fixture-session-'+str(fixture.cookie_generation)) not in [part.strip() for part in self.headers.get('Cookie','').split(';')]:
     self.respond({'error':'Unauthorized'},401);return
    if path=='/api/workspaces':self.respond([{'id':'project-a','name':'其他项目','path':'/fixture/a'},{'id':'project-b','name':'指定窗口项目','path':'/fixture/b'}]);return
    if path=='/api/meta':self.respond({'agents':{'codex':{'installed':True,'models':[{'id':'qa-model'}],'accessModes':[{'id':'workspace'}]}}});return
    if path=='/api/providers':self.respond([]);return
    if path=='/api/feed':
     after=int(parse_qs(url.query).get('after',['0'])[0]);rows=[]
     for i,sid in enumerate([OLD_ID] if old else [DEFAULT_ID,OTHER_ID],1):
      seq=i if sid!=OTHER_ID or fixture.work_state=='idle' else 3 if fixture.work_state=='running' else 4
      if seq>after:rows.append({'feedSeq':seq,'sessionId':sid,'patch':{'created':True,**fixture.task(sid,old)}})
     self.respond({'entries':rows});return
    if path=='/api/ws' and self.headers.get('Upgrade','').lower()=='websocket':self.websocket();return
    parts=path.strip('/').split('/')
    if len(parts)>=3 and parts[:2]==['api','sessions']:
     sid=parts[2]
     if sid not in [DEFAULT_ID,OTHER_ID,OLD_ID]:self.respond({'error':'Not found'},404);return
     if len(parts)==3:self.respond({**fixture.task(sid,old),'snapshot':[]});return
     if parts[3]=='draft':self.respond({'text':'','fileIds':[]});return
     if parts[3]=='events':
      q=parse_qs(url.query);events=fixture.events(sid)
      if 'after' in q:events=[e for e in events if e['seq']>int(q['after'][0])]
      if 'before' in q:events=[e for e in events if e['seq']<int(q['before'][0])]
      self.respond({'events':events[:int(q.get('limit',['100'])[0])],'hasMore':False});return
    self.respond({'error':'Not found'},404)
   def websocket(self):
    key=self.headers['Sec-WebSocket-Key'];accept=base64.b64encode(hashlib.sha1((key+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').encode()).digest()).decode()
    self.send_response(101);self.send_header('Upgrade','websocket');self.send_header('Connection','Upgrade');self.send_header('Sec-WebSocket-Accept',accept);self.end_headers()
    self.connection.settimeout(30)
    try:
     while True:
      head=self.rfile.read(2)
      if len(head)<2:break
      opcode=head[0]&15;length=head[1]&127
      if length==126:length=struct.unpack('!H',self.rfile.read(2))[0]
      elif length==127:length=struct.unpack('!Q',self.rfile.read(8))[0]
      if length>1048576:break
      mask=self.rfile.read(4) if head[1]&128 else None;payload=self.rfile.read(length)
      if mask:payload=bytes(b^mask[i%4] for i,b in enumerate(payload))
      if opcode==8:break
      if opcode==1:
       value=json.loads(payload);op=value.get('op','')
       with fixture.lock:fixture.ws.append(op)
       if op not in ['hello','subscribe','unsubscribe','pong']:break
    except (OSError,ValueError):pass
    self.close_connection=True
  server=ThreadingHTTPServer(('127.0.0.1',8888),Handler);server.daemon_threads=True;return server
