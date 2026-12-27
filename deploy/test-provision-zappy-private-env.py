import importlib.util
import os
from pathlib import Path
import stat
import subprocess
import tempfile
import unittest

spec=importlib.util.spec_from_file_location("provision",Path(__file__).with_name("provision-zappy-private-env.py"))
m=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
FAKE="synthetic-bearer-test-only_123456789"
OLD=b"# preserve\nPUSH_ENABLED=true\nSMS_ENABLED=true\nORDER_NOTIFICATION_WORKER_ENABLED=1\nOTHER='literal value # not changed'\nZAPPY_AI_MODEL=''\n"
class TestProvision(unittest.TestCase):
    def test_update_preserves_unrelated_flags(self):
        result=m.update_env(OLD,FAKE)
        self.assertIn(b"OTHER='literal value # not changed'\n",result)
        self.assertIn(b"PUSH_ENABLED=true\nSMS_ENABLED=true\nORDER_NOTIFICATION_WORKER_ENABLED=1\n",result)
        self.assertIn(b"ZAPPY_AI_BASE_URL='https://100.106.162.47:9443/v1'\n",result)
        self.assertIn(b"ZAPPY_AI_MODEL='adi-myorder'\n",result)
        self.assertEqual(result,m.update_env(result,FAKE))
    def test_refuse_duplicate_conflict_disabled_and_injection(self):
        for data in (OLD+b"ZAPPY_AI_MODEL=other\n",OLD+b"PUSH_ENABLED=false\n",OLD.replace(b"SMS_ENABLED=true",b"SMS_ENABLED=false"),OLD.replace(b"ZAPPY_AI_MODEL=''",b"ZAPPY_AI_MODEL=other")):
            with self.assertRaises(m.Refusal): m.update_env(data,FAKE)
        for token in (b"short",b"x"*20+b"\nZAPPY_AI_BASE_URL=evil",b"x"*20+b"$SECRET",b"x"*20+b"'"):
            with self.assertRaises(m.Refusal): m.validate_token(token)
    def test_atomic_apply_restore_and_cas(self):
        with tempfile.TemporaryDirectory() as raw:
            root=Path(raw).resolve(); sec=root/"secrets";sec.mkdir(mode=0o700)
            env=root/"app.env";env.write_bytes(OLD);env.chmod(0o600)
            uid,gid=os.getuid(),os.getgid()
            backup=m.apply(env,sec,FAKE,uid,gid)
            self.assertEqual(backup.read_bytes(),OLD)
            for path in (env,backup):
                info=path.stat();self.assertEqual(stat.S_IMODE(info.st_mode),0o600);self.assertEqual((info.st_uid,info.st_gid),(uid,gid))
            updated=env.read_bytes()
            self.assertIsNone(m.apply(env,sec,FAKE,uid,gid))
            env.write_bytes(updated+b"UNRELATED_NEW=1\n")
            with self.assertRaises(m.Refusal): m.restore(env,sec,backup,FAKE,uid,gid)
            env.write_bytes(updated);m.restore(env,sec,backup,FAKE,uid,gid)
            self.assertEqual(env.read_bytes(),OLD)
    def test_refuse_symlink_and_permissions(self):
        with tempfile.TemporaryDirectory() as raw:
            root=Path(raw).resolve(); file=root/"source";file.write_bytes(OLD);file.chmod(0o644)
            with self.assertRaises(m.Refusal): m.read_secure(file,os.getuid(),os.getgid())
            file.chmod(0o600); link=root/"link";link.symlink_to(file)
            with self.assertRaises(m.Refusal): m.read_secure(link,os.getuid())
    def test_live_baseline_gate_refuses_unknown_or_migrated_state(self):
        from types import SimpleNamespace
        def runner(status):
            def run(args,**kwargs):
                if args[1]=="inspect":return SimpleNamespace(returncode=0,stdout=f"{m.BASELINE_API_IMAGE}|{m.BASELINE_SHA}".encode())
                return SimpleNamespace(returncode=0,stdout=str(status).encode())
            return run
        m.validate_live_baseline(runner(74))
        for rows in (73,75,76):
            with self.assertRaises(m.Refusal):m.validate_live_baseline(runner(rows))
        with self.assertRaises(m.Refusal):m.validate_live_baseline(lambda *args,**kwargs:SimpleNamespace(returncode=0,stdout=b"unknown"))
    def test_real_age_decrypt_synthetic_token(self):
        with tempfile.TemporaryDirectory() as raw:
            root=Path(raw).resolve(); ident=root/"test.agekey";cipher=root/"test.age"
            subprocess.run(["age-keygen","-o",str(ident)],capture_output=True,check=True)
            pub=subprocess.run(["age-keygen","-y",str(ident)],capture_output=True,check=True).stdout.decode().strip()
            subprocess.run(["age","-r",pub,"-o",str(cipher)],input=FAKE.encode(),capture_output=True,check=True)
            self.assertEqual(m.decrypt_token(cipher,ident),FAKE)

if __name__=="__main__": unittest.main()
