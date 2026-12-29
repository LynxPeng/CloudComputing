"""Archive run metrics and final artifacts using the MLflow tracking API."""

import json
import math
import os
import time
from urllib.parse import quote, urlparse

from traincloud.artifacts import write_json
from traincloud.artifacts import artifact_path


def archive_run(root, output, run_id, attempt, request, result):
    address = os.getenv("MLFLOW_TRACKING_URI")
    if not address:
        return
    import requests

    if urlparse(address).scheme not in {"http", "https"}:
        raise ValueError("MLFLOW_TRACKING_URI must be an HTTP address")
    base = address.rstrip("/")
    with requests.Session() as session:
        endpoint = base + "/api/2.0/mlflow"
        def post(path, data):
            response = session.post(endpoint + path, json=data, timeout=(4, 15))
            response.raise_for_status()
            return response.json()

        experiment = "TrainCloud pipeline stages"
        response = session.get(endpoint + "/experiments/get-by-name", params={"experiment_name": experiment}, timeout=8)
        if response.status_code == 404:
            try:
                experiment_id = post("/experiments/create", {"name": experiment})["experiment_id"]
            except requests.HTTPError as error:
                if error.response is None or error.response.json().get("error_code") != "RESOURCE_ALREADY_EXISTS":
                    raise
                response = session.get(endpoint + "/experiments/get-by-name", params={"experiment_name": experiment}, timeout=8)
                response.raise_for_status()
                experiment_id = response.json()["experiment"]["experiment_id"]
        else:
            response.raise_for_status()
            experiment_id = response.json()["experiment"]["experiment_id"]

        identity = f"{run_id}/{attempt}"
        found = post("/runs/search", {"experiment_ids": [experiment_id], "max_results": 1,
                                      "filter": f"tags.`traincloud.attempt` = '{identity}'"}).get("runs", [])
        if found:
            info = found[0]["info"]
        else:
            info = post("/runs/create", {"experiment_id": experiment_id, "start_time": int(time.time() * 1000),
                                       "run_name": f"{request['stage']} {str(run_id)[:8]} a{attempt}",
                                       "tags": [{"key": "traincloud.attempt", "value": identity},
                                                {"key": "traincloud.stage", "value": request["stage"]}]})["run"]["info"]
        mlflow_id = info["run_id"]
        artifact_uri = urlparse(info["artifact_uri"])
        if artifact_uri.scheme != "mlflow-artifacts" or artifact_uri.netloc:
            raise ValueError("The MLflow experiment must use server-proxied artifacts")
        remote_root = base + "/api/2.0/mlflow-artifacts/artifacts/" + quote(artifact_uri.path.lstrip("/"), safe="/")

        write_json(output / "tracking-result.json", result)
        artifacts = [output / "request.json", output / "tracking-result.json"]
        if isinstance(result.get("metrics"), str):
            metrics_file = artifact_path(root, result["metrics"])
            artifacts.append(metrics_file)
            batch = []
            with metrics_file.open(encoding="utf-8") as stream:
                for line in stream:
                    row = json.loads(line)
                    for key, value in row.items():
                        if key != "step" and type(value) in {int, float} and math.isfinite(value):
                            batch.append({"key": key, "value": float(value), "step": int(row.get("step", 0)),
                                          "timestamp": int(time.time() * 1000)})
                    if len(batch) >= 500:
                        post("/runs/log-batch", {"run_id": mlflow_id, "metrics": batch})
                        batch.clear()
            if batch:
                post("/runs/log-batch", {"run_id": mlflow_id, "metrics": batch})
        for key in ("report", "export", "preflight"):
            if isinstance(result.get(key), str):
                artifacts.append(artifact_path(root, result[key]))
        for path in artifacts:
            with path.open("rb") as stream:
                response = session.put(f"{remote_root}/{quote(path.name)}", data=stream, timeout=(4, 120))
                response.raise_for_status()
        post("/runs/update", {"run_id": mlflow_id, "status": "FINISHED", "end_time": int(time.time() * 1000)})
    return mlflow_id
