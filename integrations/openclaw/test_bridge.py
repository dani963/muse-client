import unittest, types
from contextlib import closing
from bridge import *
class Tests(unittest.TestCase):
    def setUp(self):
        self.tools=[{"type":"function","function":{"name":"read","parameters":{"type":"object","properties":{"path":{"type":"string"}},"required":["path"],"additionalProperties":False}}}]
    def test_text(self):
        self.assertEqual(parse_reply('{"answer":"Hola"}',[])[0]["content"],"Hola")
    def test_call(self):
        result, finish=parse_reply('{"tool_calls":[{"name":"read","arguments":{"path":"/tmp/test"}}]}',self.tools)
        self.assertEqual(finish,"tool_calls")
        self.assertEqual(decode(result["tool_calls"][0]["function"]["arguments"]),{"path":"/tmp/test"})
    def test_reject(self):
        for bad in ['{"tool_calls":[{"name":"other","arguments":{}}]}','{"tool_calls":[{"name":"read","arguments":{}}]}','{"answer":"a","answer":"b"}','{"answer":"cut','{"tool_calls":[{"name":"read","arguments":{"path":7}}]}','{"tool_calls":[{"name":"read","arguments":{"path":"x","extra":true}}]}']:
            with self.subTest(bad=bad), self.assertRaises(BridgeError): parse_reply(bad,self.tools)
    def test_prompt(self):
        body={"messages":[{"role":"system","content":"SYSTEMTEST"},{"role":"developer","content":"DEVTEST"},{"role":"tool","content":"RESULTTEST"}],"tools":self.tools}
        s=prompt(body,"marker")
        for item in ["SYSTEMTEST","DEVTEST","RESULTTEST","marker","read"]: self.assertIn(item,s)
    def test_stream(self):
        msg,finish=parse_reply('{"answer":"bien"}',[])
        self.assertEqual(list(stream_chunks(msg,finish,"id"))[-1]["choices"][0]["finish_reason"],"stop")
class ContextTests(unittest.TestCase):
    def setUp(self):
        self.body={"messages":[{"role":"system","content":"SYSTEMTEST "*300},{"role":"user","content":"hola"}],"tools":[{"type":"function","function":{"name":"read","parameters":{"type":"object"}}}]}
    def test_exact_prefix_delta(self):
        sid,full,sh,hs,sent,total,mode=choose_context(self.body,"a")
        self.assertEqual(mode,"full")
        nextbody={**self.body,"messages":self.body["messages"]+[{"role":"assistant","content":"hola"},{"role":"user","content":"más"}]}
        sid2,delta,_,_,_,full2,mode=choose_context(nextbody,"b",(sid,sh,hs,sent,20))
        self.assertEqual((sid2,mode),(sid,"delta"))
        self.assertNotIn("SYSTEMTEST",delta)
        self.assertIn("más",delta)
        self.assertLess(len(delta.encode()),full2)
    def test_rotation(self):
        sid,_,sh,hs,sent,_,_=choose_context(self.body,"a")
        previous=(sid,sh,hs,sent,20)
        for changed in [
          {**self.body,"messages":[{"role":"system","content":"changed"},{"role":"user","content":"new"}]},
          {**self.body,"tools":[]},
          {**self.body,"messages":self.body["messages"]},
          {**self.body,"messages":self.body["messages"]+[{"role":"tool","content":"x"*73000}]}]:
            remote,_,_,_,_,_,mode=choose_context(changed,"b",previous)
            self.assertEqual(mode,"full");self.assertNotEqual(remote,sid)
    def test_compaction_plaintext(self):
        self.assertEqual(parse_reply("## Resumen\nHechos comprobados.",[],True)[0]["content"],"## Resumen\nHechos comprobados.")
        self.assertEqual(parse_reply('{"answer":"Bien"}',[],True)[0]["content"],"Bien")
        for bad in ['{"tool_calls":[{"name":"read","arguments":{}}]}','{"tool_calls":']:
            with self.assertRaises(BridgeError):parse_reply(bad,[],True)
        with self.assertRaises(BridgeError):parse_reply("plain",self.body["tools"])
    def test_ledger_recovery_and_isolation(self):
        import bridge,tempfile
        from unittest.mock import patch
        sent=[]
        def run(*a,**kw):
            sent.append(decode(kw["input"]))
            return types.SimpleNamespace(returncode=0,stdout=canonical({"text":canonical({"answer":"ok"})}))
        j={"session":"sessionA","key":"a","body":self.body,"seconds":100}
        with tempfile.TemporaryDirectory() as d,patch.object(bridge,"STATE",Path(d)),patch.object(bridge,"auth_available",return_value=True),patch.object(bridge.subprocess,"run",side_effect=run):
            remote_worker(j)
            remote_worker(j)
            self.assertEqual(sent[0]["sid"],sent[1]["sid"])
            self.assertEqual(sent[1]["action"],"recover");self.assertNotIn("message",sent[1])
            with self.assertRaises(BridgeError):remote_worker({**j,"key":"b"})
            with closing(db()) as c, c:c.execute("UPDATE requests SET state='complete' WHERE key='a'")
            j2={**j,"key":"b","body":{**self.body,"messages":self.body["messages"]+[{"role":"user","content":"otro"}]}}
            remote_worker(j2)
            self.assertEqual(sent[-1]["sid"],sent[0]["sid"])
            remote_worker({**j,"session":"sessionB","key":"c"})
            self.assertNotEqual(sent[-1]["sid"],sent[0]["sid"])
if __name__=="__main__":unittest.main()
