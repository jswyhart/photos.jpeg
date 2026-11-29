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

migan.onnx   (28.2 MB)
    MI-GAN, 512 × 512, trained on Places2 — "MI-GAN: A Simple Baseline for Image Inpainting on Mobile
    Devices", Sargsyan et al. (Picsart AI Research), https://github.com/Picsart-AI-Research/MI-GAN — MIT licence.
    The authors' own ONNX file, unchanged, from https://huggingface.co/andraniksargsyan/migan (migan.onnx):
    inputs "image" (bytes, 1×3×H×W, RGB) and "mask" (bytes, 1×1×H×W, 255 = known, 0 = to be made up),
    output "result" (bytes, 1×3×H×W).
    Used for Layers → Content-Aware Fill (AI model) and the spot healing brush's "AI model" option.

realesrgan-x4plus.onnx   (63.9 MB)
    Real-ESRGAN x4plus (RRDBNet, 16.7 M parameters) by Xintao Wang et al. —
    https://github.com/xinntao/Real-ESRGAN — BSD 3-Clause licence.
    ONNX export of the official weights from https://huggingface.co/jonathanst29/tinier-upscale-models
    (fp32, opset 17, any size; input 1×3×h×w in 0…1, output 1×3×4h×4w).
    Used for the export size "Enlarge 2× with AI upscaling (best quality, slow)".

lama_fp32.onnx   (198 MB)   — not in this folder: a file of the "models-1" release
    LaMa ("big-lama"), 512 × 512 — "Resolution-robust Large Mask Inpainting with Fourier Convolutions",
    Suvorov et al. (Samsung AI Center and others), https://github.com/advimman/lama — Apache License 2.0.
    The ONNX export of https://huggingface.co/Carve/LaMa-ONNX (lama_fp32.onnx), unchanged: inputs "image"
    (1×3×512×512, RGB 0…1) and "mask" (1×1×512×512, 1 = to be made up), output 1×3×512×512 in 0…255.
    Used for Layers → Content-Aware Fill (large AI model). A file in a repository may not exceed 100 MB,
    so the app fetches this one from https://github.com/jswyhart/photos.jpeg/releases/tag/models-1.

depth-anything-v2-small-fp16.onnx   (47.3 MB)   — not in this folder: a file of the "models-1" release
    Depth Anything V2, Small — Yang et al., https://github.com/DepthAnything/Depth-Anything-V2 —
    Apache License 2.0 (the Small model only; the larger ones are for non-commercial use and are not used).
    onnx/model_fp16.onnx of https://huggingface.co/onnx-community/depth-anything-v2-small, unchanged but for
    its name: input "pixel_values" (1×3×518×518, ImageNet-normalised), output "predicted_depth" (near = large).
    Used for Layers → Image → Depth Blur.

ort.webgpu.min.mjs, ort-wasm-simd-threaded.asyncify.mjs, ort-wasm-simd-threaded.asyncify.wasm   (28.9 MB)
    ONNX Runtime Web 1.31.1, the build that runs models on the graphics card through WebGPU —
    https://github.com/microsoft/onnxruntime — MIT licence (src/vendor/ml/onnxruntime-LICENSE.txt).
    Unchanged files of the npm package onnxruntime-web@1.31.1 (dist/).

The upscaling model (realesr-general-x4v3.onnx, 4.6 MB) is small enough to be in src/vendor/ml with the others.
