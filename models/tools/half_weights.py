# Halve an ONNX model's file size: large float32 weights are stored as float16 and turned back into
# float32 by a Cast node when the model is loaded, so the arithmetic stays float32 (exact on every device).
# usage: python -I half_weights.py <in.onnx> <out.onnx> [<weights.pth for a comparison>]
import sys, hashlib, os
import numpy as np
import onnx
from onnx import numpy_helper, helper, TensorProto

src, dst = sys.argv[1], sys.argv[2]
m = onnx.load(src)
g = m.graph
casts, n = [], 0
for i, init in enumerate(list(g.initializer)):
    if init.data_type != TensorProto.FLOAT:
        continue
    a = numpy_helper.to_array(init)
    if a.size < 256:
        continue
    half = numpy_helper.from_array(a.astype(np.float16), init.name + '_f16')
    g.initializer.remove(init)
    g.initializer.append(half)
    casts.append(helper.make_node('Cast', [half.name], [init.name], to=TensorProto.FLOAT, name='cast_' + str(n)))
    n += 1
for c in reversed(casts):
    g.node.insert(0, c)
onnx.checker.check_model(m)
onnx.save(m, dst)
h = hashlib.sha256(open(dst, 'rb').read()).hexdigest()
print(n, 'weights halved;', os.path.getsize(dst), 'bytes, sha256', h)

import onnxruntime as ort
a = ort.InferenceSession(src, providers=['CPUExecutionProvider'])
b = ort.InferenceSession(dst, providers=['CPUExecutionProvider'])
rng = np.random.default_rng(1)
worst = 0.0
for shape in ((1, 3, 256, 256), (1, 3, 384, 512)):
    x = (rng.random(shape) * 0.8 + 0.1 + rng.normal(0, 0.05, shape)).astype(np.float32)
    worst = max(worst, float(np.abs(a.run(None, {'input': x})[0] - b.run(None, {'input': x})[0]).max()))
print('max difference from the float32 model', worst)
