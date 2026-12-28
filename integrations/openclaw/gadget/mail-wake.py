#!/usr/bin/env python3
"""Opt-in single wake email. No prompt forwarding, no mailbox reads, no retry after DATA."""
import email.message, json, os, pathlib, re, smtplib, ssl, stat, subprocess, sys, tempfile, time
STATE=pathlib.Path(os.environ.get('MUSE_BRIDGE_STATE_DIR',str(pathlib.Path.home()/'.local/state/muse-openclaw'))).expanduser().resolve()
CONFIG=STATE/'mail-wake.json'

def private_text(path):
    st=path.lstat()
    if not stat.S_ISREG(st.st_mode) or st.st_uid!=os.getuid() or st.st_mode & 0o077:
        raise ValueError('unsafe private file')
    return path.read_text()

def load_config():
    cfg=json.loads(private_text(CONFIG))
    if not isinstance(cfg,dict) or set(cfg)-{'enabled','sender','recipient','password_source','keychain_service'} or cfg.get('enabled') is not True:
        raise ValueError('disabled or invalid config')
    if not re.fullmatch(r'[A-Za-z0-9._+%-]+@gmail\.com',cfg.get('sender',''),re.ASCII|re.IGNORECASE): raise ValueError('invalid sender')
    if not re.fullmatch(r'[A-Za-z0-9._+%-]+@muse\.ai',cfg.get('recipient',''),re.ASCII|re.IGNORECASE): raise ValueError('invalid recipient')
    if cfg.get('password_source') not in ('file','keychain'): raise ValueError('invalid password source')
    return cfg

def password(cfg):
    if cfg['password_source']=='file':
        value=private_text(STATE/'smtp-app-password')
    else:
        if sys.platform!='darwin': raise ValueError('keychain requires macOS')
        service=cfg.get('keychain_service','local.muse.direct.mail-wake')
        if not isinstance(service,str) or not re.fullmatch(r'[A-Za-z0-9._-]{1,128}',service): raise ValueError('invalid keychain service')
        r=subprocess.run(['/usr/bin/security','find-generic-password','-a',cfg['sender'],'-s',service,'-w'],capture_output=True,text=True,timeout=10)
        if r.returncode: raise ValueError('keychain unavailable')
        value=r.stdout
    pw=value.strip().replace(' ','')
    if not re.fullmatch(r'[A-Za-z0-9]{16}',pw):raise ValueError('invalid application password')
    return pw

def message(cfg):
    m=email.message.EmailMessage()
    m['From']=cfg['sender'];m['To']=cfg['recipient'];m['Subject']='Connection check'
    m.set_content('Reply only OK.')
    return m

def smtp_action(cfg, check=False):
    with smtplib.SMTP_SSL('smtp.gmail.com',465,timeout=10,context=ssl.create_default_context()) as client:
        client.login(cfg['sender'],password(cfg))
        if not check:
            if client.send_message(message(cfg),from_addr=cfg['sender'],to_addrs=[cfg['recipient']]):raise smtplib.SMTPException('recipient refused')

def record_outcome(accepted):
    if sys.argv[1:]:return
    temp=None
    try:
        with tempfile.NamedTemporaryFile(mode='w',dir=STATE,prefix='.mail-wake-',delete=False) as f:
            temp=pathlib.Path(f.name);json.dump({'accepted':accepted,'unix_time':time.time()},f)
        os.replace(temp,STATE/'mail-wake-last.json')
    except OSError:pass
    finally:
        if temp is not None:temp.unlink(missing_ok=True)

def main():
    try:
        if sys.argv[1:] not in ([],['--check']):raise ValueError('invalid command')
        smtp_action(load_config(),check=sys.argv[1:]==['--check']);record_outcome(True)
        print(json.dumps({'ok':True}));return 0
    except Exception as e:
        record_outcome(False);print(json.dumps({'ok':False,'error':type(e).__name__}));return 1
if __name__=='__main__':raise SystemExit(main())
