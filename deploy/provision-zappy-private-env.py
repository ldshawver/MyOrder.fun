#!/usr/bin/env python3
"""Explicitly authorized private ADI provisioning; no output of secret values."""
import argparse
import fcntl
import grp
import hashlib
import os
from pathlib import Path
import pwd
import re
import resource
import ssl
import stat
import subprocess
import tempfile
import time

ENV = Path("/opt/alavont/deploy/.env")
SECRET_DIR = Path("/home/serveradmin/.myorder-secrets")
CIPHER = SECRET_DIR / "zappy-production-token.age"
IDENTITY = SECRET_DIR / "zappy-production.agekey"
CERT = SECRET_DIR / "zappy-staging.crt"
LOCK = Path("/opt/alavont/control/.production-deploy.lock")
CIPHER_SHA = "77364b757df1cc5d23d295ded72510f2cbb22ac2e8973d26a415cd2ef97f2186"
CERT_SHA = "4a8331fb4bdc355cbcaec9916dc831bd8fd9c0f167908a81064fc9cf7712d131"
BASE = "https://100.106.162.47:9443/v1"
MODEL = "adi-myorder"
BASELINE_SHA = "f2795d165abab2758c12b43fa72b6ba14289d2e8"
BASELINE_API_IMAGE = "sha256:872723ffc27bdf2f0fa7bdda6e9a80210f4ff15008c716fda4f40e1a25a88a4f"
FIELDS = ("ZAPPY_AI_BASE_URL","ZAPPY_AI_MODEL","ZAPPY_AI_API_KEY")
ASSIGN = re.compile(r"^[ \t]*(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)[ \t]*=[ \t]*(.*)$")

class Refusal(Exception):
    pass

def require(ok, message):
    if not ok:
        raise Refusal(message)

def safe_directory(path, owner):
    info = path.lstat()
    require(stat.S_ISDIR(info.st_mode) and not path.is_symlink() and path.resolve()==path and info.st_uid==owner, "directory identity invalid")
    return info

def read_secure(path, owner, group=None):
    require(path.resolve()==path, "file location invalid")
    fd=os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        info=os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and stat.S_IMODE(info.st_mode)==0o600 and info.st_uid==owner
                and (group is None or info.st_gid==group) and info.st_nlink==1, "file identity or permissions invalid")
        with os.fdopen(os.dup(fd),"rb") as stream:
            data=stream.read(1024*1024+1)
        require(len(data)<=1024*1024, "file too large")
        return data, info
    finally:
        os.close(fd)

def validate_token(raw):
    try:
        token=raw.decode("ascii").strip("\r\n")
    except UnicodeError:
        raise Refusal("token format invalid") from None
    require(bool(re.fullmatch(r"[A-Za-z0-9._~+/=:-]{20,4096}",token)), "token format invalid")
    return token

def decrypt_token(cipher, identity):
    # File paths only in argv. Plaintext comes through a private process pipe.
    result=subprocess.run(["age","--decrypt","-i",str(identity),str(cipher)],capture_output=True,timeout=15,check=False)
    require(result.returncode==0 and len(result.stdout)<=4098, "age decryption failed")
    return validate_token(result.stdout)

def value(raw):
    value=raw.strip()
    if len(value)>=2 and value[0]==value[-1] and value[0] in ("'",'"'):
        return value[1:-1]
    return value

def update_env(original, token):
    require(not b"\r" in original and not b"\x00" in original,"unsupported environment encoding")
    try: lines=original.decode("utf-8").splitlines(keepends=True)
    except UnicodeError: raise Refusal("unsupported environment encoding") from None
    wanted=dict(zip(FIELDS,(BASE,MODEL,token)))
    observed={}
    result=[]
    for line in lines:
        match=ASSIGN.match(line.rstrip("\n"))
        if match:
            name, raw=match.groups()
            if name in FIELDS or name in ("PUSH_ENABLED","SMS_ENABLED","ORDER_NOTIFICATION_WORKER_ENABLED"):
                require(name not in observed, "duplicate security-sensitive environment setting")
                observed[name]=value(raw)
            if name in wanted:
                require(value(raw) in ("",wanted[name]), "existing ADI setting is different; refuse overwrite")
                if value(raw)==wanted[name]:
                    result.append(line); continue
                result.append(f"{name}='{wanted[name]}'\n"); continue
        result.append(line)
    require(observed.get("PUSH_ENABLED")=="true" and observed.get("SMS_ENABLED")=="true"
            and observed.get("ORDER_NOTIFICATION_WORKER_ENABLED")=="1", "existing CSR escalation flags are not active")
    if any(name not in observed for name in FIELDS):
        if result and not result[-1].endswith("\n"): result[-1]+="\n"
        result.extend(f"{name}='{wanted[name]}'\n" for name in FIELDS if name not in observed)
    return "".join(result).encode("utf-8")

def fsync_dir(path):
    fd=os.open(path,os.O_DIRECTORY|os.O_RDONLY|os.O_NOFOLLOW)
    try: os.fsync(fd)
    finally: os.close(fd)

def write_exclusive(path,data,uid,gid):
    fd=os.open(path,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600)
    try:
        os.fchown(fd,uid,gid)
        os.fchmod(fd,0o600)
        with os.fdopen(os.dup(fd),"wb") as stream:
            stream.write(data); stream.flush(); os.fsync(stream.fileno())
    finally: os.close(fd)
    fsync_dir(path.parent)

def replace_env(env, original, expected_info, replacement):
    # CAS check just before rename prevents unrelated concurrent edits.
    current,current_info=read_secure(env,expected_info.st_uid,expected_info.st_gid)
    require(current==original and (current_info.st_dev,current_info.st_ino)==(expected_info.st_dev,expected_info.st_ino),
            "environment changed concurrently; no overwrite")
    fd,temp=tempfile.mkstemp(prefix=".zappy-env-atomic-",dir=env.parent)
    try:
        os.fchown(fd,expected_info.st_uid,expected_info.st_gid); os.fchmod(fd,0o600)
        with os.fdopen(os.dup(fd),"wb") as stream:
            stream.write(replacement); stream.flush(); os.fsync(stream.fileno())
        current,current_info=read_secure(env,expected_info.st_uid,expected_info.st_gid)
        require(current==original and (current_info.st_dev,current_info.st_ino)==(expected_info.st_dev,expected_info.st_ino),
                "environment changed concurrently; no overwrite")
        os.replace(temp,env); fsync_dir(env.parent)
    finally:
        os.close(fd)
        try: os.unlink(temp)
        except FileNotFoundError: pass
    actual,info=read_secure(env,expected_info.st_uid,expected_info.st_gid)
    require(actual==replacement, "atomic environment verification failed")

def apply(env, secret_dir, token, uid, gid):
    old,info=read_secure(env,uid,gid)
    new=update_env(old,token)
    if old==new: return None
    backup=secret_dir / f"myorder-env-before-zappy-{time.time_ns()}.bak"
    write_exclusive(backup,old,uid,gid)
    replace_env(env,old,info,new)
    return backup

def restore(env, secret_dir, backup, token, uid, gid):
    require(backup.parent==secret_dir and re.fullmatch(r"myorder-env-before-zappy-\d+\.bak",backup.name),"backup identity invalid")
    old,_=read_secure(backup,uid,gid)
    current,info=read_secure(env,uid,gid)
    require(current==update_env(old,token),"environment changed since provisioning; refuse restore")
    replace_env(env,current,info,old)

def validate_live_baseline(run=subprocess.run):
    api=run(["docker","inspect","--format",'{{.Image}}|{{index .Config.Labels "org.opencontainers.image.revision"}}',"deploy-api-1"],
            capture_output=True,timeout=10)
    require(api.returncode==0 and api.stdout.decode("ascii").strip()==f"{BASELINE_API_IMAGE}|{BASELINE_SHA}",
            "exact pre-ADI API baseline not verified; no environment change")
    ledger=run(["docker","exec","-e","PGOPTIONS=-c default_transaction_read_only=on","deploy-db-1",
                "psql","-U","alavont_user","-d","alavont","-X","-v","ON_ERROR_STOP=1","-Atc",
                "SELECT count(*) FROM drizzle.__drizzle_migrations"],
               capture_output=True,timeout=10)
    require(ledger.returncode==0 and ledger.stdout.strip()==b"74","unmodified 74-row database baseline not verified; no environment change")

def validate_production_sources(uid):
    info=safe_directory(SECRET_DIR,uid)
    require(stat.S_IMODE(info.st_mode)==0o700,"secret directory permissions invalid")
    cipher,_=read_secure(CIPHER,uid)
    read_secure(IDENTITY,uid)
    cert,_=read_secure(CERT,uid)
    require(hashlib.sha256(cipher).hexdigest()==CIPHER_SHA,"encrypted token checksum mismatch")
    try: der=ssl.PEM_cert_to_DER_cert(cert.decode("ascii"))
    except Exception: raise Refusal("CA certificate format invalid") from None
    require(hashlib.sha256(der).hexdigest()==CERT_SHA,"CA fingerprint mismatch")
    ip=subprocess.run(["openssl","x509","-in",str(CERT),"-noout","-checkip","100.106.162.47"],capture_output=True,timeout=10)
    expiry=subprocess.run(["openssl","x509","-in",str(CERT),"-noout","-checkend","0"],capture_output=True,timeout=10)
    require(ip.returncode==0 and b"does match certificate" in ip.stdout and expiry.returncode==0,"CA identity or expiry invalid")

def main():
    parser=argparse.ArgumentParser()
    command=parser.add_mutually_exclusive_group(required=True)
    command.add_argument("--apply",action="store_true")
    command.add_argument("--restore",type=Path)
    parser.add_argument("--confirm",required=True)
    args=parser.parse_args()
    require(args.confirm=="I_AUTHORIZE_ZAPPY_PRIVATE_ENV","explicit confirmation missing")
    resource.setrlimit(resource.RLIMIT_CORE,(0,0)); os.umask(0o077)
    uid=pwd.getpwnam("serveradmin").pw_uid; gid=grp.getgrnam("alavont").gr_gid
    require(os.geteuid()==uid,"must run as serveradmin")
    require(ENV.resolve()==ENV and LOCK.resolve()==LOCK,"production file identity invalid")
    fd=os.open(LOCK,os.O_RDWR|os.O_NOFOLLOW)
    try:
        info=os.fstat(fd); require(stat.S_ISREG(info.st_mode) and info.st_uid==uid,"release lock identity invalid")
        try: fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError: raise Refusal("release lock busy") from None
        validate_live_baseline()
        validate_production_sources(uid)
        token=decrypt_token(CIPHER,IDENTITY)
        if args.apply:
            backup=apply(ENV,SECRET_DIR,token,uid,gid)
            print("private ADI environment configured; prior container remains unchanged")
            if backup: print(f"restore backup: {backup}")
            else: print("already configured; no file change")
        else:
            restore(ENV,SECRET_DIR,args.restore,token,uid,gid)
            print("prior environment restored; existing container remains unchanged")
    finally: os.close(fd)

if __name__=="__main__":
    try: main()
    except Refusal as error: print(f"provisioning refused: {error}"); raise SystemExit(1)
    except Exception: print("provisioning failed safely; inspect secure backup locally"); raise SystemExit(1)
