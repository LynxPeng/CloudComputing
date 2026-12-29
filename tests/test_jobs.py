import unittest
from uuid import UUID

from traincloud.jobs import JobSettings, TaskResources, scope_artifacts, training_job


RUN = UUID("51a081cd-3417-4687-8c0f-f5d69385940f")


def resources(gpu=None):
    return TaskResources(cpu_cores=1, memory_mib=2048, disk_mib=4096, gpu_resource=gpu)


class TrainingJobTests(unittest.TestCase):
    def test_only_current_attempt_is_writable_and_inputs_are_deduplicated(self):
        job = training_job(RUN, 2, "pretrain", JobSettings("demo", "worker", "shared", "gpu"), resources("gpu"))
        run = dict(owner_id=RUN, stage="pretrain", id=RUN, attempt=2)
        inputs = {"model": {"format": "model_config", "path": "prepared/initialization"},
                  "resume": {"format": "checkpoint", "path": "old/checkpoint-1"}}
        scope_artifacts(job, run, inputs, "old/checkpoint-1")
        mounts = job["spec"]["template"]["spec"]["containers"][0]["volumeMounts"]
        self.assertEqual([m["subPath"] for m in mounts if not m.get("readOnly")], [f"runs/{RUN}/attempts/2"])
        self.assertEqual(sorted(m["subPath"] for m in mounts if m.get("readOnly")),
                         ["old/checkpoint-1", "prepared/causal-samples", "prepared/initialization",
                          "prepared/preflight.json"])
        for invalid in ("../private", "/artifacts", ".", "a\\b"):
            with self.assertRaises(ValueError):
                scope_artifacts(job, run, {}, invalid)

    def test_custom_resources_change_requests_and_limits_without_changing_gpu_placement(self):
        settings = JobSettings("demo", "worker", "pipeline", "nvidia.com/gpu.shared", runtime_class="nvidia")
        for stage in ("prepare-data", "import-model", "sft"):
            gpu = settings.gpu_resource if stage == "sft" else None
            spec = TaskResources(cpu_cores=2, memory_mib=6144, disk_mib=8192, gpu_resource=gpu)
            pod = training_job(RUN, 2, stage, settings, spec)["spec"]["template"]["spec"]
            resources = pod["containers"][0]["resources"]
            self.assertEqual(resources["requests"], {"cpu": "2", "memory": "6144Mi", "ephemeral-storage": "8192Mi"})
            self.assertEqual(resources["limits"].get(settings.gpu_resource), 1 if stage == "sft" else None)
            self.assertIn({"name": "OMP_NUM_THREADS", "value": "2"}, pod["containers"][0]["env"])
            self.assertEqual("runtimeClassName" in pod, stage == "sft")
        with self.assertRaisesRegex(ValueError, "GPU resource"):
            training_job(RUN, 1, "prepare-data", settings,
                         TaskResources(cpu_cores=2, memory_mib=6144, disk_mib=8192, gpu_resource=settings.gpu_resource))

    def test_cloud_job_uses_cluster_gpu_and_storage_settings(self):
        settings = JobSettings(
            namespace="experiments",
            worker_image="registry.example.net/ml/worker:demo",
            artifacts_claim="shared-rwx",
            gpu_resource="nvidia.com/gpu",
            node_selector={"pool": "gpu"},
            tolerations=({"key": "dedicated", "operator": "Equal", "value": "training",
                          "effect": "NoSchedule"},),
        )
        job = training_job(RUN, 2, "pretrain", settings, resources(settings.gpu_resource))
        pod = job["spec"]["template"]["spec"]
        self.assertEqual(job["apiVersion"], "batch/v1")
        self.assertEqual(job["metadata"]["namespace"], "experiments")
        self.assertNotIn("runtimeClassName", pod)
        self.assertEqual(pod["nodeSelector"], {"pool": "gpu"})
        self.assertEqual(pod["tolerations"][0]["value"], "training")
        self.assertEqual(pod["volumes"][0]["persistentVolumeClaim"]["claimName"], "shared-rwx")
        self.assertEqual(pod["containers"][0]["image"], "registry.example.net/ml/worker:demo")
        self.assertEqual(pod["containers"][0]["resources"]["limits"]["nvidia.com/gpu"], 1)
        self.assertFalse(pod["automountServiceAccountToken"])

    def test_cpu_stage_omits_gpu_runtime_and_placement(self):
        settings = JobSettings("demo", "worker:test", "pipeline", "nvidia.com/gpu.shared",
                               runtime_class="nvidia", node_selector={"pool": "gpu"})
        pod = training_job(RUN, 1, "prepare-data", settings, resources())["spec"]["template"]["spec"]
        self.assertNotIn("runtimeClassName", pod)
        self.assertNotIn("nodeSelector", pod)
        self.assertNotIn("nvidia.com/gpu.shared", pod["containers"][0]["resources"]["limits"])

    def test_restart_produces_same_job_identity_and_retry_uses_new_identity(self):
        settings = JobSettings("demo", "worker:test", "pipeline", "nvidia.com/gpu.shared")
        first = training_job(RUN, 1, "grpo", settings, resources(settings.gpu_resource))
        repeated = training_job(RUN, 1, "grpo", settings, resources(settings.gpu_resource))
        retry = training_job(RUN, 2, "grpo", settings, resources(settings.gpu_resource))
        self.assertEqual(first["metadata"]["name"], repeated["metadata"]["name"])
        self.assertNotEqual(first["metadata"]["name"], retry["metadata"]["name"])
        self.assertEqual(retry["metadata"]["labels"]["traincloud.io/run"], str(RUN))


if __name__ == "__main__":
    unittest.main()
