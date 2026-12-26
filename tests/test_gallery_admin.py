import os
import unittest
from hashlib import sha256
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

import test_auth_api
from traincloud.api import app
from traincloud.gallery import seed_gallery
from traincloud.jobs import JobSettings, scope_artifacts, training_job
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

    def test_recipes_permissions_conflicts_and_restart(self):
        edit = dict(kind="architecture", name="Qwen tiny", description="custom",
                    recipe=dict(engine="qwen2", n_head=2, n_embd=64))
        self.assertEqual(self.client.post(self.url, json={**edit,"recipe":{"engine":"custom"}}).status_code, 422)
        self.assertEqual(self.client.post(self.url, json={**edit,"recipe":{"engine":"bert","n_head":3}}).status_code, 422)
        draft = self.client.post(self.url, json=edit).json()
        self.assertFalse(draft["published"])
        self.assertEqual(len(self.client.get("/api/gallery").json()["architectures"]), 3)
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
        self.assertEqual(len(self.client.get("/api/gallery").json()["architectures"]),3)
        task = dict(stage="prepare-model", config={"architecture":"qwen2","gallery_id":visible["id"],
                    "gallery_version":visible["version"]}, inputs={"dataset":str(uuid4())})
        self.assertEqual(self.client.post("/api/tasks",json=task).status_code,409)

    @patch.dict(os.environ, WEBHDFS_ENABLED="true", GALLERY_HDFS="true")
    def test_hdfs_only_upload_replace_withdraw_and_old_version(self):
        store = {}
        def put(data,path,size):
            self.assertEqual(len(data),size)
            store[path] = data
        def read(path,target,digest):
            self.assertEqual(sha256(store[path]).hexdigest(),digest)
            if target is not None:
                target.write_bytes(store[path])
        self.enterContext(patch("traincloud.hdfs.publish",side_effect=put))
        self.enterContext(patch("traincloud.hdfs.download",side_effect=read))
        edit = dict(kind="dataset", name="quiz", description="clean", language="zh", category="qa",
                    content='{"text":"第一版"}\n')
        for bad in ["", "foo", "[]", '{"x":1}\n{"y":2}', '{"x":NaN}']:
            self.assertEqual(self.client.post(self.url,json={**edit,"content":bad}).status_code,422)
        self.assertFalse(store)
        draft = self.client.post(self.url,json=edit).json()
        self.assertEqual(len(store),1)
        original = next(iter(store.values()))
        online = self.toggle(draft,True).json()
        use = "/api/gallery/" + online["id"] + "/use?revision="
        old = use + sha256(original).hexdigest()
        self.login("alice")
        asset = self.client.post(old).json()["id"]
        self.login("admin")
        edit.update(id=online["id"],version=online["version"],content='{"text":"第二版"}')
        with patch("traincloud.hdfs.publish",side_effect=TimeoutError):
            self.assertEqual(self.client.post(self.url,json=edit).status_code,503)
        current = self.client.post(self.url,json=edit).json()
        self.assertEqual(len(store),2)
        self.assertEqual(self.client.post(old).status_code,409)
        self.assertEqual(self.toggle(current,False).status_code,200)
        self.assertEqual(self.client.post(use + sha256(edit["content"].encode()).hexdigest()).status_code,404)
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
        job = training_job(uuid4(),1,"prepare-data",JobSettings("test","app","pvc","gpu"))
        scope_artifacts(job,{"stage":"prepare-data","owner_id":uuid4()}, {"source":source},None)
        self.assertNotIn(path,str(job))
