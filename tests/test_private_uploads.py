from hashlib import sha256
from importlib.util import find_spec
from pathlib import Path
import os
import unittest
from unittest.mock import patch
from uuid import UUID, uuid4

import test_auth_api
from traincloud import hdfs
from traincloud.api import app
from traincloud.jobs import JobSettings, scope_artifacts, TaskResources, training_job
from traincloud.prepare_data import prepare_data


@unittest.skipUnless(test_auth_api.TEST_DSN, "Requires PostgreSQL")
class PrivateUploads(unittest.TestCase):
    drop_schema = staticmethod(test_auth_api.AuthApiTests.drop_schema)
    bootstrap = test_auth_api.AuthApiTests.bootstrap
    login = test_auth_api.AuthApiTests.login
    create_user = test_auth_api.AuthApiTests.create_user
    base = "/api/datasets/uploads"

    def setUp(self):
        test_auth_api.AuthApiTests.setUp(self)
        self.bootstrap()
        self.login("admin")
        self.alice = self.create_user("alice")["id"]
        self.bob = self.create_user("bob")["id"]
        self.login("alice")
        self.enterContext(patch.dict(os.environ, WEBHDFS_ENABLED="true"))
        self.enterContext(patch("traincloud.gallery_uploads.CHUNK_SIZE", 12))
        self.files = {}

        def check(path):
            self.assertTrue(path.startswith(hdfs.private_root(hdfs._tenant.get()) + "/"))

        def op(path, method, *args, **kwargs):
            owner = hdfs._tenant.get()
            if path == hdfs.private_root(owner):
                if method == "MKDIRS":
                    self.assertEqual(kwargs["permission"],"700")
                    return {"boolean":True}
                return {"FileStatus":dict(owner="tc"+owner.hex, permission="700", type="DIRECTORY")}
            check(path)
            if method == "RENAME":
                check(kwargs["destination"])
                self.files[kwargs["destination"]] = self.files.pop(path)
            if method == "DELETE":
                for key in list(self.files):
                    if key.startswith(path+"/"):
                        del self.files[key]
            return {"boolean":True}

        def put(raw,path,size):
            check(path)
            self.files[path] = raw if isinstance(raw,bytes) else b"".join(raw)
            self.assertEqual(len(self.files[path]),size)

        def read(path,step=5):
            check(path)
            data = self.files[path]
            for i in range(0,len(data),step):
                yield data[i:i+step]

        self.enterContext(patch("traincloud.hdfs.operation",side_effect=op))
        self.enterContext(patch("traincloud.hdfs.publish",side_effect=put))
        self.enterContext(patch("traincloud.hdfs.chunks",side_effect=read))

    def start(self,raw,collection=None,filename="raw.ndjson",status=200,step=12):
        self.parts = [raw[i:i+step] for i in range(0,len(raw),step)]
        fingerprint = sha256("".join(sha256(p).hexdigest() for p in self.parts).encode()).hexdigest()
        body = dict(filename=filename, size=len(raw), fingerprint=fingerprint,
                    draft=dict(name="我的数据", collection_id=collection))
        response = self.client.post(self.base,json=body)
        self.assertEqual(response.status_code,status,response.text)
        if status == 200:
            self.uid = response.json()["id"]
            self.path = self.base+"/"+self.uid

    def send(self,i):
        part = self.parts[i]
        return self.client.put(f"{self.path}/parts/{i}",params=dict(digest=sha256(part).hexdigest()),
                               content=part,headers={"Content-Type":"application/octet-stream"})

    def finish(self):
        for i in range(len(self.parts)):
            self.assertEqual(self.send(i).status_code,200)
        self.assertEqual(self.client.post(self.path+"/complete").status_code,202)
        status = self.client.get(self.path).json()
        self.assertEqual(status["state"],"saved")
        self.assertEqual(self.client.post(self.path+"/complete").status_code,202)
        self.assertEqual(self.client.get(self.path).json()["result"],status["result"])
        return status["result"]

    def test_same_content_two_tenants_resume_and_append(self):
        raw = '{"text":"你好"}\n{"text":"hello"}\n'.encode()
        self.start(raw)
        self.assertEqual(self.send(0).json()["uploaded"],12)
        self.login("bob")
        self.assertEqual(self.client.get(self.base).json()["uploads"],[])
        for response in (self.client.get(self.path),self.send(1),self.client.post(self.path+"/complete"),
                         self.client.delete(self.path)):
            self.assertEqual(response.status_code,404,response.text)
        self.login("alice")
        self.assertEqual(self.client.get(self.base).json()["uploads"][0]["uploaded"],12)
        a = self.finish()
        self.assertEqual(self.client.delete(self.path).status_code,409)
        self.login("bob")
        self.start(raw,a["asset_id"],status=404)
        self.assertEqual(self.client.post("/api/datasets?collection_id="+a["asset_id"], content=raw).status_code,409)
        self.assertEqual(self.client.get("/api/asset-versions/"+a["version_id"]).status_code,404)
        task = dict(stage="prepare-data",inputs={"source":a["version_id"]})
        self.assertEqual(self.client.post("/api/tasks",json=task).status_code,404)
        self.start(raw)
        b = self.finish()
        self.assertNotEqual(a["version_id"],b["version_id"])
        self.assertEqual(len(self.files),2)
        for owner in (self.alice,self.bob):
            self.assertEqual(sum(k.startswith(hdfs.private_root(owner)+"/") for k in self.files),1)
        self.start(raw,b["asset_id"])
        c = self.finish()
        self.assertEqual(c["asset_id"],b["asset_id"])
        self.assertEqual(self.client.get("/api/asset-versions/"+c["version_id"]).json()["version"],2)
        self.assertEqual(c["storage"], "hdfs")
        self.assertEqual(self.client.post("/api/datasets", content=raw).status_code, 409)
        self.assertFalse((Path(os.environ["ARTIFACT_ROOT"])/"uploads").exists())
        self.assertIsNone(hdfs._tenant.get())

    def test_private_scope_worker_and_cancel(self):
        raw = b'{"text":"content"}'
        self.login("admin")
        self.start(raw)
        self.assertEqual(self.client.get("/api/admin/gallery/uploads/"+self.uid).status_code,404)
        self.assertEqual(self.client.get("/api/admin/gallery").json()["uploads"],[])
        self.assertEqual(self.send(0).status_code,200)
        self.assertEqual(self.client.delete(self.path).status_code,200)
        self.assertFalse(self.files)
        self.login("alice")
        self.start(raw)
        version = self.finish()["version_id"]
        with app.state.database.connect() as conn:
            path = conn.execute("SELECT storage_path FROM asset_version WHERE id=%s",(version,)).fetchone()["storage_path"]
        source = {"path":path,"id":version,"format":"raw_dataset"}
        job = training_job(uuid4(),1,"prepare-data",JobSettings("test","app","pvc","gpu"),
                           TaskResources(cpu_cores=1, memory_mib=2048, disk_mib=4096))
        with self.assertRaises(ValueError):
            scope_artifacts(job,{"owner_id":self.bob,"stage":"prepare-data"},{"source":source},None)
        scope_artifacts(job,{"owner_id":self.alice,"stage":"prepare-data"},{"source":source},None)
        self.assertNotIn(path,str(job))
        self.assertIn("PRIVATE_DATASET_OWNER",str(job))
        root = Path(os.environ["ARTIFACT_ROOT"])
        with patch.dict(os.environ,PRIVATE_DATASET_OWNER=self.bob,GALLERY_HDFS="true"), self.assertRaises(ValueError):
            prepare_data(root,root,{},source)
        with patch.dict(os.environ,PRIVATE_DATASET_OWNER=self.alice,GALLERY_HDFS="true"):
            self.assertEqual(prepare_data(root,root,{},source)["preview"],[{"text":"content"}])
        with self.assertRaises(ValueError):
            hdfs.private_source(path,self.alice,UUID(int=0))

    def test_storage_failure_no_fallback(self):
        with patch("traincloud.hdfs.operation",side_effect=OSError):
            self.start(b"abc",status=503)
            self.assertEqual(self.client.post("/api/datasets",content=b'{"text":1}').status_code,409)
        self.assertFalse((Path(os.environ["ARTIFACT_ROOT"])/"uploads").exists())
        self.start(b"not parquet",filename="x.parquet")
        self.send(0)
        self.client.post(self.path+"/complete")
        self.assertEqual(self.client.get(self.path).json()["state"],"invalid")

    @unittest.skipUnless(find_spec("pyarrow"), "Requires the worker's PyArrow")
    @patch("traincloud.gallery_uploads.CHUNK_SIZE", 128)
    def test_private_parquet(self):
        import pyarrow as pa
        import pyarrow.parquet as pq
        root = Path(os.environ["ARTIFACT_ROOT"])
        local = root/"sample.parquet"
        pq.write_table(pa.table({"content":["a","b","c"]}),local)
        data = local.read_bytes()
        digest = sha256(data).hexdigest()
        self.start(data,filename="test.parquet",step=128)
        uploaded = self.finish()
        self.assertEqual(uploaded["source_format"], "parquet")
        v = uploaded["version_id"]
        source = {"id":v,"path":f"hdfs-private/{self.alice}/{v}-{digest}.parquet"}
        with patch.dict(os.environ,PRIVATE_DATASET_OWNER=self.alice,GALLERY_HDFS="true"):
            result = prepare_data(root,root,{"fields":{"text":"content"}},source)
        self.assertEqual(result["counts"]["train"],3)
