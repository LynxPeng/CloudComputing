"""Build the small, reviewable offline examples from revision-checked Hub previews."""
from pathlib import Path
import json

import requests


ROOT = Path(__file__).resolve().parents[1] / "traincloud" / "fixtures" / "datasets"
MIT = "https://opensource.org/license/mit"
WIKI = ("CC BY-SA 3.0", "https://creativecommons.org/licenses/by-sa/3.0/")
# Output split -> (original split, zero-based Hub row indices). No test row is used for demonstrations.
RECIPES = {
    "tiny-stories": (
        "TinyStories", "英语短篇故事。验证和测试来自公开验证集的不同记录。",
        "roneneldan/TinyStories", "f54c09fd23315a6f9c86f9dc80f725de7d8f9c64", "default",
        ("CDLA-Sharing-1.0", "https://cdla.dev/sharing-1-0/"), "Ronen Eldan and Yuanzhi Li",
        {"train": ("train", list(range(8))), "validation": ("validation", [0, 1]), "test": ("validation", [2, 3])},
        {"train": "train", "validation": "validation"}, ["text"]),
    "wikitext-2": (
        "WikiText-2", "英文维基百科原文段落，保留原始分集。",
        "Salesforce/wikitext", "b08601e04326c79dfdd32d625aee71d232d685c3", "wikitext-2-raw-v1",
        WIKI, "WikiText (Merity et al.) and Wikipedia contributors. Articles: Valkyria Chronicles III, Homarus gammarus, Du Fu",
        {"train": ("train", [4, 5, 11, 31, 35, 38]), "validation": ("validation", [7, 8]), "test": ("test", [34, 35])},
        {"train": "train", "validation": "validation", "test": "test"}, ["text"]),
    "wikipedia-zh": (
        "中文维基百科", "2023 年 11 月快照。按条目取首段，在本地分成互不重叠的三组。",
        "wikimedia/wikipedia", "b04c8d1ceb2f5cd4588862100d08de323dccfbaa", "20231101.zh",
        WIKI, "Chinese Wikipedia contributors. See the URL in each record for attribution.",
        {"train": ("train", [0, 1, 2, 3, 4]), "validation": ("train", [5, 6]), "test": ("train", [7, 8])},
        {"train": "train"}, ["text", "title", "url"]),
    "gsm8k": (
        "GSM8K", "小学数学应用题，保留推理和最终答案。可用于指令微调和数值评测。",
        "openai/gsm8k", "740312add88f781978c0658806c59bc2815b9866", "main",
        ("MIT", MIT), "Copyright (c) 2021 OpenAI",
        {"train": ("train", [1, 4, 14, 55, 69, 70, 79, 88]), "test": ("test", [1, 3, 33, 60, 82, 83, 96])},
        {"train": "train", "test": "test"}, ["question", "answer"]),
    "mmlu": (
        "MMLU", "高中地理选择题。开发集用于示例，测试集用于评分。联网预设涵盖全部科目。",
        "cais/mmlu", "c30699e8356da336a370243923dbaf21066bb9fe", "high_school_geography",
        ("MIT", MIT), "Copyright (c) 2020 Dan Hendrycks",
        {"train": ("dev", list(range(5))), "validation": ("validation", [1, 3, 6]),
         "test": ("test", [2, 3, 5, 6, 8, 12, 13, 15])},
        {"train": "dev", "validation": "validation", "test": "test"}, ["question", "choices", "answer", "subject"]),
    "ceval": (
        "C-Eval", "初中数学选择题。使用有答案的验证集评分，开发集仅作示例。仅限非商业用途。",
        "ceval/ceval-exam", "617524a00b307ff6f9933702f724131fe12ca7ce", "middle_school_mathematics",
        ("CC BY-NC-SA 4.0", "https://creativecommons.org/licenses/by-nc-sa/4.0/"), "C-Eval (Huang et al.)",
        {"train": ("dev", list(range(5))), "validation": ("val", [0, 1, 2, 6, 8, 10, 15, 16, 18])},
        {"train": "dev", "validation": "val"}, ["question", "A", "B", "C", "D", "answer"]),
}


def build(key):
    name, description, repo, revision, subset, license_info, credit, selection, splits, columns = RECIPES[key]
    fields = {c: c for c in columns}
    if key == "gsm8k":
        fields.update(prompt="question", completion="answer")
    data = {}
    for target, (split, indices) in selection.items():
        response = requests.get("https://datasets-server.huggingface.co/first-rows",
                                params={"dataset": repo, "config": subset, "split": split}, timeout=60)
        response.raise_for_status()
        if response.headers.get("x-revision") != revision:
            raise ValueError(f"Review upstream changes before updating {repo}")
        rows = {item["row_idx"]: item for item in response.json()["rows"]}
        data[target] = []
        for index in indices:
            if rows[index].get("truncated_cells"):
                raise ValueError(f"Truncated row in {repo}")
            row = {column: rows[index]["row"][column] for column in columns}
            if key == "wikipedia-zh":
                row["text"] = row["text"].splitlines()[0]
            data[target].append(row)
    source = dict(repo_id=repo, resolved_revision=revision, subset=subset, selection=selection,
                  url=f"https://huggingface.co/datasets/{repo}/tree/{revision}", credit=credit,
                  license=license_info[0], license_url=license_info[1],
                  changes="TrainCloud selected rows and columns, mapped splits and fields. " + description)
    if key in ("gsm8k", "mmlu"):
        source["notice"] = (Path(__file__).parent / "datasets-MIT.txt").read_text(encoding="utf8")
    options = dict(repo_id=repo, revision=revision, subset="all" if key == "mmlu" else subset,
                   splits=splits, fields=fields, max_rows_per_split=20000 if key == "mmlu" else 10000)
    content = dict(name=name, description=description, source=source, import_config=options, data=data)
    (ROOT / f"{key}.json").write_text(json.dumps(content, ensure_ascii=False, indent=2) + "\n",
                                      encoding="utf-8", newline="\n")


if __name__ == "__main__":
    ROOT.mkdir(exist_ok=True)
    for example in RECIPES:
        build(example)
