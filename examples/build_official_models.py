"""Rebuild the small offline fixtures from the pinned Tiny Shakespeare corpus."""
import bz2
import hashlib
from pathlib import Path
import sys

import torch
from tokenizers import Tokenizer, decoders, models, pre_tokenizers
from transformers import (BertConfig, BertLMHeadModel, GPT2Config, GPT2LMHeadModel,
                          PreTrainedTokenizerFast, set_seed)

DESTINATION = Path(__file__).resolve().parents[1] / "traincloud" / "fixtures"
SHA256 = "86c4e6aa9db7c042ec79f339dcb96d42b0075e16b8fc2e86bf0ca57e2dc565ed"


def build(corpus):
    if hashlib.sha256(corpus).hexdigest() != SHA256:
        raise ValueError("Expected the pinned Tiny Shakespeare input.txt")
    DESTINATION.mkdir(exist_ok=True)
    (DESTINATION / "shakespeare.txt.bz2").write_bytes(bz2.compress(corpus))
    # No merges. Each ASCII character is a token, and other UTF-8 bytes are representable.
    special = ["<pad>", "<bos>", "<eos>", "<unk>"]
    vocab = special + sorted(pre_tokenizers.ByteLevel.alphabet())
    backend = Tokenizer(models.BPE({token: i for i, token in enumerate(vocab)}, []))
    backend.pre_tokenizer = pre_tokenizers.ByteLevel(add_prefix_space=False)
    backend.decoder = decoders.ByteLevel()
    tokenizer = PreTrainedTokenizerFast(
        tokenizer_object=backend, model_max_length=256, pad_token=special[0],
        bos_token=special[1], eos_token=special[2], unk_token=special[3],
    )
    tokenizer.save_pretrained(DESTINATION / "tokenizer")
    common = dict(vocab_size=len(tokenizer), pad_token_id=0, bos_token_id=1, eos_token_id=2)
    train = corpus[:len(corpus) * 9 // 10].decode("ascii")
    ids = torch.tensor(tokenizer.encode(train, add_special_tokens=False, verbose=False))
    torch.set_num_threads(1)
    for key, cls, config in [
        ("nano-gpt", GPT2LMHeadModel, GPT2Config(
            **common, n_layer=2, n_head=2, n_embd=16, n_positions=256)),
        ("micro-bert", BertLMHeadModel, BertConfig(
            **common, is_decoder=True, num_hidden_layers=2, num_attention_heads=2,
            hidden_size=16, intermediate_size=64, max_position_embeddings=256)),
    ]:
        set_seed(42)
        model = cls(config).train()
        optimizer = torch.optim.AdamW(model.parameters(), lr=0.003)
        for step in range(500):
            starts = torch.randint(len(ids) - 127, (4, 1))
            batch = ids[starts + torch.arange(128)]
            optimizer.zero_grad()
            loss = model(input_ids=batch, labels=batch, use_cache=False).loss
            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0, error_if_nonfinite=True)
            optimizer.step()
            if step in (0, 499):
                print(key, model.num_parameters(), step + 1, loss.item())
        model.eval().half().save_pretrained(DESTINATION / key, safe_serialization=True)
    # Version IDs include the file bytes. Match the repository's LF checkout on Windows.
    for path in DESTINATION.glob("*/*.json"):
        path.write_bytes(path.read_bytes().replace(b"\r\n", b"\n"))


if __name__ == "__main__":
    build(Path(sys.argv[1]).read_bytes())
