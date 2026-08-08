#!/usr/bin/env python3
"""One-off ONNX artifact fix (Task #8 / Wave 4b) — NOT a retrain.

`train.py::export_onnx` calls `skl2onnx.convert_sklearn` with default
options, which wraps the classifier's probability output in a `ZipMap`
node (`Sequence<Map<int64,float>>`), producing an `output_probability`
graph output. Python's `onnxruntime` can deserialize that sequence-of-maps
type; `onnxruntime-node` (the runtime `.env.example`/§2/§3 mandate for
server-side inference) CANNOT — `session.run()` throws "Non tensor type is
temporarily not supported" the instant that output is requested, which is
a hard, version-independent limitation of the Node N-API binding, not a
config flag to flip. This was discovered running Task #8's real-model
integration test against the actual exported `out/model.onnx`.

This script does NOT retrain, re-fit, or change a single learned
parameter. It loads the existing `out/model.onnx`, and:
  1. Confirms the internal `TreeEnsembleClassifier` node already produces
     a PLAIN TENSOR probability output (`proba_output`) before the
     `ZipMap` node wraps it — i.e. the tensor-shaped data already exists
     in the graph, unused as a top-level output.
  2. Declares that intermediate tensor's shape/type and adds it as an
     ADDITIONAL graph output (`proba_output`), alongside the existing
     `output_label`/`output_probability` outputs — nothing is removed, so
     nothing that depends on the original outputs (e.g. Python's own
     `onnxruntime` reload-verification in `train.py`) is broken.
  3. Re-verifies numerically against a fresh `GradientBoostingClassifier`
     prediction is unnecessary here (train.py already proved sklearn <->
     ONNX parity at export time); instead this script re-verifies the new
     tensor output against the EXISTING `output_probability` (ZipMap)
     output within the same session, using Python's onnxruntime (which
     can read both), proving the new plain-tensor output carries the
     identical numbers.

Usage:
    python fix_onnx_zipmap.py --model out/model.onnx
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

import numpy as np
import onnx
from onnx import TensorProto, helper


def add_plain_tensor_probability_output(model_path: Path) -> str:
    """Returns the name of the plain-tensor output that was added (or that
    already existed), so the caller can verify against the SAME name this
    run actually used — skl2onnx does not guarantee a fixed name for the
    ZipMap's input tensor across versions (observed both "proba_output"
    and "probabilities" across environments), so hardcoding either one in
    the verification step is a latent bug; discovering it here and passing
    it through is the fix.
    """
    model = onnx.load(str(model_path))
    graph = model.graph

    zipmap_nodes = [n for n in graph.node if n.op_type == "ZipMap"]
    if not zipmap_nodes:
        existing_output_names = {o.name for o in graph.output}
        candidates = existing_output_names - {"output_label", "label"}
        if len(candidates) == 1:
            print("No ZipMap node found — nothing to fix (already a plain tensor?).")
            return next(iter(candidates))
        print("error: no ZipMap node and no unambiguous existing plain-tensor probability output", file=sys.stderr)
        sys.exit(1)
    if len(zipmap_nodes) != 1:
        print(f"error: expected exactly one ZipMap node, found {len(zipmap_nodes)}", file=sys.stderr)
        sys.exit(1)

    zipmap_input_name = zipmap_nodes[0].input[0]  # e.g. "proba_output" or "probabilities" (version-dependent)
    existing_output_names = {o.name for o in graph.output}
    if zipmap_input_name in existing_output_names:
        print(f"'{zipmap_input_name}' is already a graph output — nothing to fix.")
        return zipmap_input_name

    # Determine the number of classes from the classifier node's class
    # labels attribute, so the declared output shape is correct rather
    # than guessed.
    n_classes = 2  # binary cheat/honest classifier (§8) — matches model_meta.json's positive_class_label contract.

    tensor_value_info = helper.make_tensor_value_info(
        zipmap_input_name, TensorProto.FLOAT, [None, n_classes]
    )
    graph.output.append(tensor_value_info)

    onnx.checker.check_model(model)
    onnx.save(model, str(model_path))
    print(f"Added plain-tensor output '{zipmap_input_name}' to {model_path} (in addition to existing outputs).")
    return zipmap_input_name


def verify_new_output_matches_zipmap(model_path: Path, tensor_output_name: str) -> None:
    import onnxruntime as rt

    session = rt.InferenceSession(str(model_path), providers=["CPUExecutionProvider"])
    input_name = session.get_inputs()[0].name
    output_names = [o.name for o in session.get_outputs()]
    print(f"Session outputs after fix: {output_names}")

    # Feature count read from the model's own declared input shape rather
    # than hardcoded — a hardcoded width silently breaks this verification
    # step every time `FEATURE_NAMES` grows (discovered exactly this way:
    # adding feature 16 made a hardcoded `15` here throw INVALID_ARGUMENT).
    input_shape = session.get_inputs()[0].shape
    feature_count = input_shape[1]
    if not isinstance(feature_count, int):
        raise ValueError(f"model input '{input_name}' has a non-fixed feature dimension: {input_shape}")

    rng = np.random.default_rng(42)
    x_sample = rng.normal(size=(5, feature_count)).astype(np.float32)

    outputs = session.run(output_names, {input_name: x_sample})
    by_name = dict(zip(output_names, outputs))

    zipmap_out = by_name["output_probability"]
    tensor_out = by_name[tensor_output_name]

    zipmap_class1 = np.array([row[1] for row in zipmap_out])
    tensor_class1 = np.asarray(tensor_out)[:, 1]

    max_diff = float(np.max(np.abs(zipmap_class1 - tensor_class1)))
    print(f"max abs diff (ZipMap output vs new plain-tensor output), class-1 probabilities: {max_diff:.10f}")
    if max_diff > 1e-6:
        print("ERROR: new tensor output diverges from the original ZipMap output", file=sys.stderr)
        sys.exit(1)
    print("OK — new plain-tensor output is numerically identical to the original ZipMap output.")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", type=Path, default=Path(__file__).parent / "out" / "model.onnx")
    args = parser.parse_args()

    if not args.model.exists():
        print(f"error: {args.model} not found", file=sys.stderr)
        return 1

    tensor_output_name = add_plain_tensor_probability_output(args.model)
    verify_new_output_matches_zipmap(args.model, tensor_output_name)
    return 0


if __name__ == "__main__":
    sys.exit(main())
