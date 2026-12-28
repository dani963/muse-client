import http.client, json, tempfile, threading, unittest
from pathlib import Path
from unittest.mock import patch
import bridge

class HTTPTest(unittest.TestCase):
    def test_loopback_auth_and_session_header(self):
        with tempfile.TemporaryDirectory() as d:
            key=Path(d)/'key';key.write_text('a'*64);key.chmod(0o600)
            server=bridge.ThreadingHTTPServer(('127.0.0.1',0),bridge.Handler)
            t=threading.Thread(target=server.serve_forever,daemon=True);t.start()
            port=server.server_address[1]
            def call(method,path,headers=None,body=None):
                c=http.client.HTTPConnection('127.0.0.1',port,timeout=3)
                try:
                    c.request(method,path,body,headers or {});r=c.getresponse();return r.status,json.loads(r.read())
                finally:c.close()
            try:
                with patch.object(bridge,'STATE',Path(d)),patch.object(bridge,'PORT',port),patch.object(bridge,'GADGET_AUTH',Path(d)/'pairing'):
                    self.assertEqual(call('GET','/v1/models')[0],401)
                    auth={'Authorization':'Bearer '+'a'*64}
                    status,res=call('GET','/v1/models',auth);self.assertEqual(status,200);self.assertEqual(res['data'][0]['id'],'muse-personal')
                    self.assertEqual(call('GET','/v1/models',{**auth,'Origin':'https://example.com'})[0],403)
                    b=json.dumps({'model':'muse-personal','messages':[{'role':'user','content':'test'}]})
                    self.assertEqual(call('POST','/v1/chat/completions',auth,b)[0],422)
                    self.assertEqual(call('POST','/v1/chat/completions',{**auth,'X-Muse-Session':'b'*64},b)[0],401)
            finally:server.shutdown();server.server_close();t.join()
if __name__=='__main__':unittest.main()
