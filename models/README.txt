Files that photos.jpeg downloads the first time AI noise reduction or AI upscaling is used.
They are not part of any build of the app: they are large, and only some people want them.
The app fetches them from this folder on GitHub, checks each against the size and SHA-256
written in windows/Models.cs (and mac/Sources/Storage.swift), and keeps them in its data folder.
Everything runs on the user's own computer; no photo is uploaded.

nafnet-sidd-width32-h.onnx   (58.8 MB)
    NAFNet, width 32, trained on SIDD (real camera noise) — "Simple Baselines for Image Restoration",
    Chen, Chu, Zhang, Sun (megvii-research), https://github.com/megvii-research/NAFNet — MIT licence
    (the project builds on BasicSR, Apache License 2.0).
    Exported to ONNX for this app from the authors' weights (NAFNet-SIDD-width32.pth): input "input"
    1×3×H×W, sRGB values 0…1, H and W multiples of 16; output "output" of the same size; opset 17.
    The export matches the PyTorch model to 4e-6. The weights are stored as 16-bit floats and turned
    back into 32-bit when the model is loaded (that halves the file; the arithmetic stays 32-bit).
    Used for Photo → Reduce Noise with AI.
    The SIDD photos the model learned from have their own terms of use (research); that concerns the
    training data, not this file's licence.

ort.webgpu.min.mjs, ort-wasm-simd-threaded.asyncify.mjs, ort-wasm-simd-threaded.asyncify.wasm   (28.9 MB)
    ONNX Runtime Web 1.31.1, the build that runs models on the graphics card through WebGPU —
    https://github.com/microsoft/onnxruntime — MIT licence (src/vendor/ml/onnxruntime-LICENSE.txt).
    Unchanged files of the npm package onnxruntime-web@1.31.1 (dist/).

The upscaling model (realesr-general-x4v3.onnx, 4.6 MB) is small enough to be in src/vendor/ml with the others.
