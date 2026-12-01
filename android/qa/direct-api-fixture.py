"""Controlled OpenAI / Anthropic HTTP endpoints. No real provider or user key is used."""
from http.server import ThreadingHTTPServer,BaseHTTPRequestHandler
from pathlib import Path
import json,sys,time,threading

root=Path(sys.argv[1]);root.mkdir(parents=True,exist_ok=True);lock=threading.Lock()
plan={'schemaVersion':1,'title':'自定义模型待办','summary':'接口格式与手机端交互验收','tasks':[{'id':'t1','title':'确认自定义模型','notes':'保留原话','dependsOn':[]},{'id':'t2','title':'实现清单与关系图','dependsOn':['t1']},{'id':'t3','title':'验证后台通知','dependsOn':['t2']}],'questions':[]}
class Handler(BaseHTTPRequestHandler):
 def log_message(self,*args):pass
 def do_POST(self):
  length=int(self.headers.get('Content-Length','0'));assert length<=128*1024
  body=json.loads(self.rfile.read(length));model=body.get('model','')
  with lock:
   with (root/'requests.jsonl').open('a') as out:out.write(json.dumps({'path':self.path,'headers':dict(self.headers),'body':body,'at':time.time()},ensure_ascii=False)+'\n')
  if 'delayed' in model:
   until=time.monotonic()+180
   while not (root/'release').exists() and time.monotonic()<until:time.sleep(.2)
  if 'error' in model:status=401;payload={'error':{'message':'Invalid API key qa-direct-key; fixture rejection'}}
  elif self.path.endswith('/chat/completions'):
   status=200;payload={'choices':[{'finish_reason':'stop','message':{'role':'assistant','content':json.dumps(plan,ensure_ascii=False)}}]}
  elif self.path.endswith('/messages'):
   status=200;payload={'type':'message','stop_reason':'end_turn','content':[{'type':'thinking','thinking':'fixture reasoning is not the Todo result'},{'type':'text','text':json.dumps(plan,ensure_ascii=False)}]}
  else:status=404;payload={'error':{'message':'unknown fixture path'}}
  data=json.dumps(payload,ensure_ascii=False).encode();self.send_response(status);self.send_header('Content-Type','application/json');self.send_header('Content-Length',str(len(data)));self.end_headers()
  try:self.wfile.write(data)
  except BrokenPipeError:pass
print('DIRECT_FIXTURE_READY',flush=True)
ThreadingHTTPServer(('127.0.0.1',8928),Handler).serve_forever()
