"""Execute a stage from a persisted input manifest and commit its output."""

import argparse
import json
import os
import sys
import traceback
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from uuid import UUID

from traincloud.artifacts import run_directory, write_json
from traincloud.output_validation import commit_output
from traincloud.prepare_data import prepare_data
from traincloud.prepare_model import prepare_model
from traincloud.tracking import archive_run


class JobLogStream:
    def __init__(self, console, log):
        self.console = console
        self.log = log

    def write(self, text):
        self.log.write(text)
        return self.console.write(text)

    def flush(self):
        self.log.flush()
        self.console.flush()

    def __getattr__(self, name):
        return getattr(self.console, name)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--stage", required=True)
    parser.add_argument("--run", type=UUID, required=True)
    parser.add_argument("--attempt", type=int, required=True)
    args = parser.parse_args()
    root = Path(os.getenv("ARTIFACT_ROOT", "/artifacts"))
    directory = run_directory(root, args.run, args.attempt)
    rank = int(os.getenv("JOB_COMPLETION_INDEX", "0"))
    filename = f"worker-rank-{rank}.log" if rank else "worker.log"
    with (directory / filename).open("a", encoding="utf-8", buffering=1) as log:
        with redirect_stdout(JobLogStream(sys.stdout, log)), redirect_stderr(JobLogStream(sys.stderr, log)):
            try:
                print(json.dumps({"event": "worker_started", "stage": args.stage, "attempt": args.attempt}), flush=True)
                execute(root, args.run, args.attempt, args.stage)
            except Exception:
                traceback.print_exc()
                raise SystemExit(1) from None


def execute(root, run_id, attempt, stage):
    directory = run_directory(root, run_id, attempt)
    request = json.loads((directory / "request.json").read_text(encoding="utf-8"))
    if request["stage"] != stage:
        raise ValueError("Request stage does not match the Kubernetes Job")

    inputs = request["inputs"]
    if stage in {'import-model', 'import-dataset'}:
        from traincloud.huggingface_import import import_model, import_dataset, progress
        try:
            result = (import_model if stage=='import-model' else import_dataset)(root, directory, request['config'])
        except Exception as error:
            progress(directory, 'failed', error=str(error)[:2000])
            raise
    elif stage == "prepare-data":
        result = prepare_data(root, directory, request["config"], inputs.get("source"))
    elif stage == "prepare-model":
        result = prepare_model(root, directory, request["config"], inputs.get("dataset"))
    elif stage in {"pretrain", "continue-pretrain", "sft"}:
        from traincloud.distributed import process_group
        from traincloud.training import run_training
        with process_group(directory, request["config"].get("workers", 1)) as rank:
            result = run_training(root, directory, request)
            if rank:
                return
    elif stage == "grpo":
        from traincloud.grpo import run_grpo
        result = run_grpo(root, directory, request)
    elif stage == "evaluate":
        from traincloud.evaluation import evaluate
        result = evaluate(root, directory, request)
    else:
        raise ValueError(f"Unknown worker stage {stage}")
    commit_output(root, directory, stage, request["config"], result, inputs)
    try:
        tracking_id = archive_run(root, directory, run_id, attempt, request, result)
        if tracking_id:
            result["mlflow_run_id"] = tracking_id
    except Exception as error:
        result["tracking_error"] = f"MLflow archive failed ({type(error).__name__})"
        print(json.dumps({"event": "tracking_error", "type": type(error).__name__}), flush=True)
    write_json(directory / "result.json", result)
    print(json.dumps({"event": "result_committed", **result}), flush=True)
    return result


if __name__ == "__main__":
    main()
