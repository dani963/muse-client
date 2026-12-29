import contextlib, http.client, json, pathlib, socket, tempfile, threading, time, types, unittest
from unittest.mock import patch
import bridge

class QueueTests(unittest.TestCase):
    def setUp(self):
        self.stack=contextlib.ExitStack();self.addCleanup(self.stack.close)
        folder=pathlib.Path(self.stack.enter_context(tempfile.TemporaryDirectory()))
        key=folder/'key';key.write_text('a'*64);key.chmod(0o600)
        self.server=bridge.ThreadingHTTPServer(('127.0.0.1',0),bridge.Handler)
        self.port=self.server.server_address[1]
        self.lock=threading.Lock();self.entered=threading.Event();self.exited=threading.Event()
        self.calls=[];self.results=[]
        original=bridge.wait_for_request
        def observe(connection,deadline):
            self.entered.set()
            try:return original(connection,deadline)
            finally:self.exited.set()
        def fake_run(*args,**kwargs):
            self.calls.append(bridge.decode(kwargs['input']))
            return types.SimpleNamespace(returncode=0,stdout=json.dumps({'text':'test response'}))
        for name,val in [('STATE',folder),('GADGET_AUTH',folder/'pairing'),('PORT',self.port),('LOCK',self.lock),('wait_for_request',observe)]:
            self.stack.enter_context(patch.object(bridge,name,val))
        self.stack.enter_context(patch.object(bridge,'auth_available',return_value=True))
        self.stack.enter_context(patch.object(bridge.subprocess,'run',side_effect=fake_run))
        self.thread=threading.Thread(target=self.server.serve_forever,daemon=True);self.thread.start()
        self.addCleanup(self.stop)
    def stop(self):
        if self.lock.locked():self.lock.release()
        self.server.shutdown();self.server.server_close();self.thread.join(2)
    def body(self):return json.dumps({'model':bridge.MODEL,'messages':[{'role':'user','content':'synthetic'}]}).encode()
    def headers(self):return {'Authorization':'Bearer '+'a'*64,'X-Muse-Session':'b'*64,'Content-Type':'application/json'}
    def request(self):
        c=http.client.HTTPConnection('127.0.0.1',self.port,timeout=10)
        try:
            c.request('POST','/v1/chat/completions',self.body(),self.headers());r=c.getresponse();return r.status,json.loads(r.read())
        finally:c.close()
    def test_waits_beyond_previous_five_second_limit(self):
        self.assertEqual(bridge.QUEUE_TIMEOUT,60);self.assertEqual(bridge.TIMEOUT,300)
        self.lock.acquire()
        t=threading.Thread(target=lambda:self.results.append(self.request()));t.start()
        self.assertTrue(self.entered.wait(2))
        # The old implementation would have returned HTTP 409 by now.
        self.assertFalse(self.exited.wait(5.2));self.assertEqual(self.calls,[])
        self.lock.release();t.join(4)
        self.assertFalse(t.is_alive());self.assertEqual(self.results[0][0],200)
        self.assertEqual(len(self.calls),1);self.assertLess(self.calls[0]['seconds'],294)
        self.assertFalse(self.lock.locked())
    def test_cancelled_socket_never_dispatches_and_next_request_works(self):
        self.lock.acquire();s=socket.create_connection(('127.0.0.1',self.port),timeout=2)
        body=self.body();h=self.headers();h['Host']=f'127.0.0.1:{self.port}';h['Content-Length']=str(len(body))
        s.sendall(('POST /v1/chat/completions HTTP/1.1\r\n'+''.join(f'{k}: {v}\r\n' for k,v in h.items())+'\r\n').encode()+body)
        self.assertTrue(self.entered.wait(2));s.shutdown(socket.SHUT_RDWR);s.close()
        self.assertTrue(self.exited.wait(2));self.assertEqual(self.calls,[]);self.lock.release()
        self.assertEqual(self.request()[0],200);self.assertEqual(len(self.calls),1);self.assertFalse(self.lock.locked())
    def test_queue_deadline_returns_409_without_dispatch(self):
        self.lock.acquire()
        with patch.object(bridge,'QUEUE_TIMEOUT',0.15):
            self.assertEqual(self.request()[0],409)
        self.assertEqual(self.calls,[]);self.lock.release()
        self.assertEqual(self.request()[0],200);self.assertEqual(len(self.calls),1)

if __name__=='__main__':unittest.main()
