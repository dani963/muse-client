import importlib.util, json, os, pathlib, tempfile, unittest
from unittest.mock import patch

spec=importlib.util.spec_from_file_location('mail_wake',pathlib.Path(__file__).parent/'gadget/mail-wake.py')
mail=importlib.util.module_from_spec(spec);spec.loader.exec_module(mail)

class MailTest(unittest.TestCase):
    def test_config_and_secret_never_logged(self):
        with tempfile.TemporaryDirectory() as d:
            root=pathlib.Path(d); cfg=root/'mail-wake.json'; secret=root/'smtp-app-password'
            data={'enabled':True,'sender':'example@gmail.com','recipient':'example@muse.ai','password_source':'file'}
            cfg.write_text(json.dumps(data));cfg.chmod(0o600)
            secret.write_text('a'*16);secret.chmod(0o600)
            with patch.object(mail,'CONFIG',cfg),patch.object(mail,'STATE',root),patch.object(mail.smtplib,'SMTP_SSL') as smtp:
                self.assertEqual(mail.load_config(),data)
                client=smtp.return_value.__enter__.return_value
                client.send_message.return_value={}
                mail.smtp_action(data)
                client.login.assert_called_once_with(data['sender'],'a'*16)
                # Explicit fake SMTP acceptance, never a real message.
                msg=mail.message(data)
                self.assertEqual(msg['To'],data['recipient']);self.assertEqual(msg.get_content().strip(),'Reply only OK.')
                self.assertNotIn('a'*16,msg.as_string())
                for invalid in [dict(data,enabled=False),dict(data,recipient='example@example.com')]:
                    cfg.write_text(json.dumps(invalid))
                    with self.assertRaises(ValueError):mail.load_config()
                cfg.write_text(json.dumps(data));cfg.chmod(0o644)
                with self.assertRaises(ValueError):mail.load_config()
                secret.chmod(0o644)
                with self.assertRaises(ValueError):mail.password(data)
if __name__=='__main__':unittest.main()
