"""Build the visible model forest from immutable versions, not asset collections."""

from collections import defaultdict

from traincloud import catalog


# Read one consistent snapshot. Only select the configuration fields used here.
# Both result and resume_checkpoint belong to a specific execution attempt.
_QUERY = """
    SELECT v.id, v.asset_id, v.version, v.format, v.source_run_id, v.source_attempt, v.step, v.created_at,
           a.name, a.owner_id, r.stage AS source_stage, p.name AS experiment_name, r.pipeline_id AS experiment_id,
           CASE WHEN r.attempt = v.source_attempt THEN r.status ELSE old.status END AS source_status,
           CASE WHEN r.config ? 'steps' THEN jsonb_build_object('steps', r.config->'steps') END AS source_config,
           model.version_id IS NOT NULL AND data.version_id IS NOT NULL AS registered_inputs,
           v.metadata #>> '{source,repo_id}' AS repo_id, v.metadata->>'architecture' AS architecture,
           v.metadata #>> '{source,example_id}' AS example_id,
           v.metadata->'parameters' AS parameters,
           v.metadata->>'promoted_from_version_id' AS promoted,
           v.metadata->'input_versions' AS inputs, v.storage_path,
           model.version_id AS model_id, resume.version_id AS resume_id,
           CASE WHEN r.attempt = v.source_attempt THEN r.resume_checkpoint ELSE old.resume_checkpoint END AS retry_path,
           CASE WHEN r.attempt = v.source_attempt THEN r.result ELSE old.result END ->> 'parent_model_run_id' AS legacy_parent,
           r.config->>'model_run_id' AS legacy_run, r.config->>'model_attempt' AS legacy_attempt,
           r.config->>'model_asset_id' AS legacy_asset
    FROM asset_version v JOIN asset a ON v.asset_id = a.id
    LEFT JOIN run r ON r.id = v.source_run_id
    LEFT JOIN pipeline p ON p.id = r.pipeline_id
    LEFT JOIN run_attempt old ON old.run_id = v.source_run_id AND old.attempt = v.source_attempt
    LEFT JOIN run_asset_input model ON model.run_id = r.id AND model.slot = 'model'
    LEFT JOIN run_asset_input data ON data.run_id = r.id AND data.slot = 'dataset'
    LEFT JOIN run_asset_input resume ON resume.run_id = r.id AND resume.slot = 'resume'
    WHERE a.kind = 'model' AND (%s::uuid IS NULL OR a.owner_id = %s)
    ORDER BY v.created_at, v.version, v.id
"""


def _training_parent(row, versions, snapshots, outputs):
    """A full restore also references the original model. Its checkpoint takes precedence."""
    inputs = row["inputs"]
    if row["retry_path"]:
        checkpoint = snapshots.get((row["source_run_id"], row["retry_path"]))
        return checkpoint, "resume"
    resume = inputs.get("resume") if inputs is not None else row["resume_id"]
    if resume:
        return versions.get(str(resume)), "resume"
    model = inputs.get("model") if inputs is not None else row["model_id"]
    if model:
        parent = versions.get(str(model))
    elif row["legacy_run"]:
        parent = outputs.get((row["legacy_run"], row["legacy_attempt"] or "1"))
    else:
        # Earlier workflow workers recorded either a version UUID or the producing run.
        ref = row["legacy_asset"] or row["legacy_parent"]
        parent = versions.get(ref) or outputs.get((ref, None))
    if not parent:
        return None, "unknown"
    return parent, "initialize" if parent["format"] == "model_config" else "weights"


def _connect(rows):
    versions = {str(row["id"]): row for row in rows}
    snapshots = {}
    outputs = {}
    attempts = defaultdict(list)
    for row in rows:
        run_id = row["source_run_id"]
        if row["format"] == "checkpoint":
            snapshots[run_id, row["storage_path"]] = row
        elif run_id and not row["promoted"]:
            outputs[str(run_id), str(row["source_attempt"])] = row
            if row["source_status"] == "succeeded":
                outputs[str(run_id), None] = row
        if row["promoted"]:
            ref = versions.get(row["promoted"])
            row.update(parent_id=ref["id"] if ref else None, relation="promotion" if ref else "unknown")
        elif row["source_stage"] in catalog.TRAINING_STAGES:
            attempts[run_id, row["source_attempt"]].append(row)
        else:
            row.update(parent_id=None, relation="root" if row["format"] != "checkpoint" else "unknown")

    for chain in attempts.values():
        # A promoted model shares its source run and step but never interrupts this sequence.
        chain.sort(key=lambda item: (item["format"] != "checkpoint", item["step"] or 0))
        parent, mode = _training_parent(chain[0], versions, snapshots, outputs)
        for index, row in enumerate(chain):
            relation = mode if parent else "unknown"
            if index:
                relation = "step" if row["format"] == "checkpoint" else "finish"
            row.update(parent_id=parent["id"] if parent else None, relation=relation, start_mode=mode)
            parent = row


def _family_roots(nodes):
    # Iterative path compression avoids recursion limits on long training histories.
    roots = {}
    for node_id in nodes:
        current = node_id
        path = set()
        while current not in roots:
            path.add(current)
            parent = nodes[current]["parent_id"]
            if parent is None:
                break
            if parent in path:
                nodes[current].update(parent_id=None, relation="unknown", start_mode="unknown")
                break
            current = parent
        root = roots.get(current, current)
        for item in path:
            roots[item] = root
    return roots


def _public_node(row):
    fields = ("id", "name", "asset_id", "owner_id", "version", "format", "step", "created_at", "repo_id", "example_id",
              "source_run_id", "source_stage", "source_attempt", "source_status", "experiment_id", "experiment_name",
              "parent_id", "relation", "start_mode", "source_config", "registered_inputs")
    node = {key: row.get(key) for key in fields}
    node["training_method"] = "full" if row.get("start_mode") else None
    return catalog.describe_version(node)


def read_tree(connection, owner_id, version_id):
    rows = connection.execute(_QUERY, (owner_id, owner_id)).fetchall()
    nodes = {row["id"]: row for row in rows}
    if version_id and version_id not in nodes:
        return None
    _connect(rows)
    roots = _family_roots(nodes)
    groups = defaultdict(list)
    for row in rows:
        groups[roots[row["id"]]].append(row)
    families = []
    for root_id, group in groups.items():
        root, latest = nodes[root_id], group[-1]
        # Promotions are names on the same state. Count only paths that actually train.
        parents = {item["parent_id"] for item in group if item["relation"] != "promotion"}
        parents.update(item["parent_id"] for item in group if item["relation"] == "promotion" and item["id"] in parents)
        families.append({
            "root_id": root_id, "name": root["repo_id"] or root["name"], "version": root["version"],
            "architecture": root["architecture"], "parameters": root["parameters"],
            "latest_id": latest["id"], "updated_at": latest["created_at"], "node_count": len(group),
            "checkpoint_count": sum(item["format"] == "checkpoint" for item in group),
            "branch_count": sum(item["id"] not in parents and item["relation"] != "promotion" for item in group),
            "asset_names": list(dict.fromkeys(item["name"] for item in group)),
        })
    families.sort(key=lambda item: item["updated_at"], reverse=True)
    root_id = roots.get(version_id) if version_id else (families[0]["root_id"] if families else None)
    return {"families": families, "root_id": root_id, "nodes": [_public_node(row) for row in groups.get(root_id, ())]}
