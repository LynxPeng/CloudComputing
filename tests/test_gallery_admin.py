import os
import unittest
from hashlib import sha256
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

import test_auth_api
from traincloud.api import app
from traincloud.gallery import seed_gallery
from traincloud.jobs import JobSettings, scope_artifacts, TaskResources, training_job
from traincloud.prepare_data import prepare_data


@unittest.skipUnless(test_auth_api.TEST_DSN, "Requires a PostgreSQL test database")
class GalleryAdminTests(unittest.TestCase):
    drop_schema = staticmethod(test_auth_api.AuthApiTests.drop_schema)
    bootstrap = test_auth_api.AuthApiTests.bootstrap
    login = test_auth_api.AuthApiTests.login
    create_user = test_auth_api.AuthApiTests.create_user
    url = "/api/admin/gallery"

    def setUp(self):
        test_auth_api.AuthApiTests.setUp(self)
        self.bootstrap()
        self.login("admin")
        self.create_user("alice")

    def toggle(self, item, state):
        return self.client.post(f"{self.url}/{item['id']}/publication",
                                json={"version":item["version"], "published":state})

    def mock_hdfs(self):
        files = {}

        def publish(data,path,size):
            files[path] = data if isinstance(data,bytes) else b"".join(data)
            self.assertEqual(len(files[path]),size)

        def read(path,step=3):
            for start in range(0,len(files[path]),step):
                yield files[path][start:start+step]

        def op(path,operation,*args,**kwargs):
            if operation == "RENAME":
                files[kwargs["destination"]] = files.pop(path)
            elif operation == "DELETE":
                self.assertEqual(kwargs["recursive"],"true")
                for name in list(files):
                    if name.startswith(path+"/"):
                        del files[name]
            return {"boolean":True}

        self.enterContext(patch("traincloud.hdfs.publish",side_effect=publish))
        self.enterContext(patch("traincloud.hdfs.chunks",side_effect=read))
        self.enterContext(patch("traincloud.hdfs.operation",side_effect=op))
        return files

    @patch.dict(os.environ, WEBHDFS_ENABLED="true")
    @patch("traincloud.gallery_uploads.CHUNK_SIZE", 11)
    def test_resumable_parts_owner_retry_stream_and_idempotent_save(self):
        from traincloud.accounts import AccountStore
        AccountStore(app.state.database).create("other", test_auth_api.PASSWORD, "admin", "other@example.org")
        files = self.mock_hdfs()
        draft = dict(kind="dataset",name="sample",description="test",language="zh",category="raw")
        raw = '{"text":"汉字"}\r\n{"text":"token"}'.encode()
        parts = [raw[n:n+11] for n in range(0,len(raw),11)]
        manifest = "".join(sha256(p).hexdigest() for p in parts)
        start = dict(filename="test.jsonl", draft=draft, size=len(raw),fingerprint=sha256(manifest.encode()).hexdigest())
        base = self.url+"/uploads"
        uid = self.client.post(base,json=start).json()["id"]
        path = base+"/"+uid

        def send(i, data, digest=None):
            return self.client.put(f"{path}/parts/{i}", params={"digest":digest or sha256(data).hexdigest()},
                                   content=data,headers={"Content-Type":"application/octet-stream"})

        self.assertEqual(send(1,parts[1]).status_code,409)
        self.assertEqual(send(0,parts[0][:3]).status_code,422)
        self.assertEqual(send(0,parts[0],"a"*64).status_code,422)
        with patch("traincloud.hdfs.publish",side_effect=TimeoutError):
            self.assertEqual(send(0,parts[0]).status_code,503)
        self.assertEqual(self.client.get(path).json()["uploaded"],0)
        self.assertEqual(send(0,parts[0]).json()["uploaded"],11)
        self.assertEqual(send(0,parts[0]).json()["uploaded"],11)
        self.assertEqual(send(0,b"x"*11).status_code,409)
        self.assertEqual(self.client.post(path+"/complete").status_code,409)
        self.assertEqual(self.client.post(self.url,json={**draft,"upload_id":uid}).status_code,409)
        self.login("alice")
        self.assertEqual(self.client.get(path).status_code,403)
        self.assertEqual(send(1,parts[1]).status_code,403)
        self.login("other", portal="admin")
        self.assertEqual(self.client.get(self.url).json()["uploads"],[])
        self.assertEqual(self.client.get(path).status_code,404)
        self.assertEqual(send(1,parts[1]).status_code,404)
        self.assertEqual(self.client.delete(path).status_code,404)
        self.login("admin")
        self.assertEqual(self.client.get(self.url).json()["uploads"][0]["uploaded"],11)
        for i,part in enumerate(parts[1:],1):
            self.assertEqual(send(i,part).status_code,200)
        with patch("traincloud.hdfs.publish",side_effect=TimeoutError), self.assertLogs(level="ERROR"):
            self.assertEqual(self.client.post(path+"/complete").status_code,202)
        self.assertEqual(self.client.get(path).json()["state"],"failed")
        self.assertEqual(self.client.post(path+"/complete").status_code,202)
        self.assertEqual(self.client.get(path).json()["state"],"ready")
        self.assertEqual(files,{"/traincloud/gallery/"+sha256(raw).hexdigest()+".jsonl":raw})
        saved = self.client.post(self.url,json={**draft,"upload_id":uid}).json()
        self.assertFalse(saved["published"])
        self.assertEqual(self.client.post(self.url,json={**draft,"upload_id":uid}).json(),saved)
        self.assertEqual(self.client.delete(path).status_code,409)
        catalog = self.client.get(self.url).json()
        self.assertFalse(catalog["uploads"])
        self.assertEqual(catalog["items"][-1]["payload"]["preview"],[{"text":"汉字"},{"text":"token"}])

        invalid = b'{"x":1}\n[]'
        start.update(size=len(invalid),fingerprint=sha256(sha256(invalid).hexdigest().encode()).hexdigest())
        path = base+"/"+self.client.post(base,json=start).json()["id"]
        self.assertEqual(send(0,invalid).status_code,200)
        self.client.post(path+"/complete")
        self.assertEqual(self.client.get(path).json()["state"],"invalid")
        self.assertEqual(self.client.delete(path).status_code,200)
        self.assertEqual(len(files),1)

    def test_recipes_permissions_conflicts_and_restart(self):
        edit = dict(kind="architecture", name="Qwen tiny", description="custom",
                    recipe=dict(engine="qwen2", n_head=2, n_embd=64))
        self.assertEqual(self.client.post(self.url, json={**edit,"recipe":{"engine":"custom"}}).status_code, 422)
        self.assertEqual(self.client.post(self.url, json={**edit,"recipe":{"engine":"bert","n_head":3}}).status_code, 422)
        draft = self.client.post(self.url, json=edit).json()
        self.assertFalse(draft["published"])
        builtin = {"gpt2", "llama", "bert", "bert_mlm"}
        self.assertEqual({r["engine"] for r in self.client.get("/api/gallery").json()["architectures"]}, builtin)
        online = self.toggle(draft, True).json()
        self.assertEqual(self.toggle(draft, False).status_code, 409)
        edit.update(name="new", id=draft["id"], version=online["version"])
        changed = self.client.post(self.url, json=edit).json()
        seed_gallery(app.state.database)
        visible = self.client.get("/api/gallery").json()["architectures"][-1]
        self.assertEqual((visible["name"],visible["n_embd"]), ("new",64))
        self.assertEqual(self.toggle(changed,False).status_code, 200)
        seed_gallery(app.state.database)
        self.login("alice")
        self.assertEqual(self.client.get(self.url).status_code, 403)
        self.assertEqual(self.client.post(self.url,json=edit).status_code, 403)
        self.assertEqual(self.toggle(changed,True).status_code, 403)
        self.assertEqual({r["engine"] for r in self.client.get("/api/gallery").json()["architectures"]}, builtin)
        task = dict(stage="prepare-model", config={"architecture":"qwen2","gallery_id":visible["id"],
                    "gallery_version":visible["version"]}, inputs={"dataset":str(uuid4())})
        self.assertEqual(self.client.post("/api/tasks",json=task).status_code,409)

    @patch.dict(os.environ, WEBHDFS_ENABLED="true", GALLERY_HDFS="true")
    def test_hdfs_only_upload_replace_withdraw_and_old_version(self):
        store = self.mock_hdfs()
        edit = dict(kind="dataset", name="quiz", description="clean", language="zh", category="qa")

        def upload(raw, state="ready"):
            digest = sha256(raw).hexdigest()
            start = dict(filename="quiz.jsonl", draft=edit, size=len(raw),
                         fingerprint=sha256(digest.encode()).hexdigest())
            base = self.url + "/uploads"
            uid = self.client.post(base, json=start).json()["id"]
            path = f"{base}/{uid}"
            part = self.client.put(f"{path}/parts/0?digest={digest}", content=raw,
                                   headers={"Content-Type": "application/octet-stream"})
            self.assertEqual(part.status_code, 200)
            self.assertEqual(self.client.post(path + "/complete").status_code, 202)
            self.assertEqual(self.client.get(path).json()["state"], state)
            if state == "invalid":
                self.assertEqual(self.client.delete(path).status_code, 200)
                return
            return self.client.post(self.url, json={**edit, "upload_id": uid}).json()

        original = '{"text":"第一版"}\n'.encode()
        self.assertEqual(self.client.post(self.url, json={**edit, "content": original.decode()}).status_code, 422)
        for bad in ["foo", "[]", '{"x":1}\n{"y":2}', '{"x":NaN}']:
            upload(bad.encode(), "invalid")
        self.assertFalse(store)
        draft = upload(original)
        self.assertEqual(len(store),1)
        online = self.toggle(draft,True).json()
        use = "/api/gallery/" + online["id"] + "/use?revision="
        old = use + sha256(original).hexdigest()
        self.login("alice")
        asset = self.client.post(old).json()["id"]
        self.login("admin")
        edit.update(id=online["id"], version=online["version"])
        second = '{"text":"第二版"}'.encode()
        current = upload(second)
        self.assertEqual(len(store),2)
        self.assertEqual(self.client.post(old).status_code,409)
        self.assertEqual(self.toggle(current,False).status_code,200)
        self.assertEqual(self.client.post(use + sha256(second).hexdigest()).status_code,404)
        self.login("alice")
        self.assertEqual(self.client.post("/api/tasks",json={"stage":"prepare-data","inputs":{"source":asset}}).status_code,202)
        with app.state.database.connect() as conn:
            path = conn.execute("SELECT storage_path FROM asset_version WHERE id=%s",(asset,)).fetchone()["storage_path"]
        root = Path(os.environ["ARTIFACT_ROOT"])
        self.assertFalse((root/"gallery").exists())
        source = {"id":asset,"path":path,"format":"raw_dataset"}
        output = root/"processed"
        output.mkdir()
        self.assertEqual(prepare_data(root,output,{},source)["preview"],[{"text":"第一版"}])
        job = training_job(uuid4(),1,"prepare-data",JobSettings("test","app","pvc","gpu"),
                           TaskResources(cpu_cores=1, memory_mib=2048, disk_mib=4096))
        scope_artifacts(job,{"stage":"prepare-data","owner_id":uuid4()}, {"source":source},None)
        self.assertNotIn(path,str(job))
