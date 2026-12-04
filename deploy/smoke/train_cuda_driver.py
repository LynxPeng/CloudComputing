"""Small GPU regression workload for environments without the PyTorch image."""

import argparse
import ctypes as c
import math
import os
import time
from pathlib import Path


# For each feature x, minimize (w*x - 3*x)^2 by gradient descent on CUDA.
KERNEL = b"""
.version 6.0
.target sm_50
.address_size 64
.visible .entry update(.param .u64 weights, .param .u64 losses) {
    .reg .b32 %i;
    .reg .b64 %offset, %wptr, %lptr;
    .reg .f32 %x, %w, %error, %loss, %grad;
    ld.param.u64 %wptr, [weights];
    ld.param.u64 %lptr, [losses];
    mov.u32 %i, %tid.x;
    mul.wide.u32 %offset, %i, 4;
    add.u64 %wptr, %wptr, %offset;
    add.u64 %lptr, %lptr, %offset;
    add.u32 %i, %i, 128;
    cvt.rn.f32.u32 %x, %i;
    mul.f32 %x, %x, 0f3C000000;
    ld.global.f32 %w, [%wptr];
    sub.f32 %error, %w, 0f40400000;
    mul.f32 %error, %error, %x;
    mul.f32 %loss, %error, %error;
    mul.f32 %grad, %error, %x;
    fma.rn.f32 %w, %grad, 0fBDCCCCCD, %w;
    st.global.f32 [%wptr], %w;
    st.global.f32 [%lptr], %loss;
    ret;
}
"""


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--run", required=True)
    parser.add_argument("--hold", choices=("yes", "no"), required=True)
    parser.add_argument("--parent", default="")
    args = parser.parse_args()
    root = Path("/artifacts")
    output = root / args.run
    output.mkdir()

    lib = c.CDLL("libcuda.so.1")

    def call(name, *arguments):
        result = getattr(lib, name)(*arguments)
        if result:
            raise RuntimeError(f"{name} returned CUDA error {result}")

    call("cuInit", 0)
    device, context, module, kernel = c.c_int(), c.c_void_p(), c.c_void_p(), c.c_void_p()
    call("cuDeviceGet", c.byref(device), 0)
    call("cuDevicePrimaryCtxRetain", c.byref(context), device)
    call("cuCtxSetCurrent", context)
    call("cuModuleLoadData", c.byref(module), c.c_char_p(KERNEL))
    call("cuModuleGetFunction", c.byref(kernel), module, c.c_char_p(b"update"))
    weights, losses = c.c_uint64(), c.c_uint64()
    host_weights, host_losses = (c.c_float * 128)(), (c.c_float * 128)()
    size = c.c_size_t(c.sizeof(host_weights))
    call("cuMemAlloc_v2", c.byref(weights), size)
    call("cuMemAlloc_v2", c.byref(losses), size)
    if args.parent:
        data = (root / args.parent / "checkpoint.bin").read_bytes()
        if len(data) != size.value:
            raise ValueError("Unexpected checkpoint length")
        c.memmove(host_weights, data, size)
        print(f"PARENT_RESTORED {args.parent}")
    original = bytes(host_weights)
    call("cuMemcpyHtoD_v2", weights, host_weights, size)
    params = (c.c_void_p * 2)(c.addressof(weights), c.addressof(losses))
    deadline = time.monotonic() + float(os.getenv("SMOKE_GATE_SECONDS", "900"))
    step = 0
    while step < 12 or (args.hold == "yes" and not (output / "release").exists()):
        if time.monotonic() >= deadline:
            raise TimeoutError("Training release timed out")
        call("cuLaunchKernel", kernel, 1, 1, 1, 128, 1, 1, 0, c.c_void_p(), params, c.c_void_p())
        call("cuCtxSynchronize")
        step += 1
        if step == 1 or step % 5 == 0:
            call("cuMemcpyDtoH_v2", host_losses, losses, size)
            loss = sum(host_losses) / len(host_losses)
            if not math.isfinite(loss):
                raise ValueError("Nonfinite CUDA loss")
            print(f"STEP {step} {time.time():.3f} {loss:.9f}")
        if args.hold == "yes":
            time.sleep(0.1)

    call("cuMemcpyDtoH_v2", host_weights, weights, size)
    final_weights = bytes(host_weights)
    # Long-running parents can converge exactly. A resumed job still executes
    # the kernel, while fresh jobs must demonstrate an actual parameter change.
    if not args.parent and final_weights == original:
        raise RuntimeError("CUDA optimizer did not update the weights")
    temporary = output / "checkpoint.tmp"
    temporary.write_bytes(final_weights)
    checkpoint = output / "checkpoint.bin"
    temporary.replace(checkpoint)
    if checkpoint.read_bytes() != final_weights:
        raise RuntimeError("Checkpoint did not round trip")
    call("cuMemFree_v2", weights)
    call("cuMemFree_v2", losses)
    call("cuModuleUnload", module)
    call("cuDevicePrimaryCtxRelease_v2", device)
    print(f"CHECKPOINT_OK {step}")


if __name__ == "__main__":
    main()
