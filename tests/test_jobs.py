import unittest
from uuid import UUID

from traincloud.jobs import JobSettings, container_profiles, training_job


RUN = UUID("51a081cd-3417-4687-8c0f-f5d69385940f")


class TrainingJobTests(unittest.TestCase):
    def test_profile_changes_resources_without_changing_gpu_placement(self):
        settings = JobSettings("demo", "worker", "pipeline", "nvidia.com/gpu.shared", runtime_class="nvidia")
        for stage in ("prepare-data", "import-model", "sft"):
            profile = container_profiles(stage, "cuda", settings.gpu_resource)[2]
            pod = training_job(RUN, 2, stage, settings, profile)["spec"]["template"]["spec"]
            resources = pod["containers"][0]["resources"]
            self.assertEqual(resources["requests"], {"cpu": "1", "memory": "6Gi"})
            self.assertEqual(resources["limits"].get(settings.gpu_resource), 1 if stage == "sft" else None)
            self.assertEqual("runtimeClassName" in pod, stage == "sft")
        with self.assertRaisesRegex(ValueError, "GPU resource"):
            training_job(RUN, 1, "prepare-data", settings, profile)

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
        job = training_job(RUN, 2, "pretrain", settings)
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
        pod = training_job(RUN, 1, "prepare-data", settings)["spec"]["template"]["spec"]
        self.assertNotIn("runtimeClassName", pod)
        self.assertNotIn("nodeSelector", pod)
        self.assertNotIn("nvidia.com/gpu.shared", pod["containers"][0]["resources"]["limits"])

    def test_restart_produces_same_job_identity_and_retry_uses_new_identity(self):
        settings = JobSettings("demo", "worker:test", "pipeline", "nvidia.com/gpu.shared")
        first = training_job(RUN, 1, "grpo", settings)
        repeated = training_job(RUN, 1, "grpo", settings)
        retry = training_job(RUN, 2, "grpo", settings)
        self.assertEqual(first["metadata"]["name"], repeated["metadata"]["name"])
        self.assertNotEqual(first["metadata"]["name"], retry["metadata"]["name"])
        self.assertEqual(retry["metadata"]["labels"]["traincloud.io/run"], str(RUN))


if __name__ == "__main__":
    unittest.main()
