# Export NAFNet-SIDD-width32 (megvii-research/NAFNet, MIT) to ONNX for photos.jpeg.
# usage: python -I export_nafnet.py <weights.pth> <out dir>
# The network is the authors' (basicsr/models/archs/NAFNet_arch.py), written out here without the
# training-only parts; the input must have a height and width that are multiples of 16 (the app pads its tiles).
import sys, os, hashlib
import numpy as np
import torch
import torch.nn as nn


class LayerNorm2d(nn.Module):
    def __init__(self, channels, eps=1e-6):
        super().__init__()
        self.weight = nn.Parameter(torch.ones(channels))
        self.bias = nn.Parameter(torch.zeros(channels))
        self.eps = eps

    def forward(self, x):
        mu = x.mean(1, keepdim=True)
        var = (x - mu).pow(2).mean(1, keepdim=True)
        y = (x - mu) / (var + self.eps).sqrt()
        return self.weight.view(1, -1, 1, 1) * y + self.bias.view(1, -1, 1, 1)


class SimpleGate(nn.Module):
    def forward(self, x):
        x1, x2 = x.chunk(2, dim=1)
        return x1 * x2


class NAFBlock(nn.Module):
    def __init__(self, c, DW_Expand=2, FFN_Expand=2):
        super().__init__()
        dw = c * DW_Expand
        self.conv1 = nn.Conv2d(c, dw, 1)
        self.conv2 = nn.Conv2d(dw, dw, 3, padding=1, groups=dw)
        self.conv3 = nn.Conv2d(dw // 2, c, 1)
        self.sca = nn.Sequential(nn.AdaptiveAvgPool2d(1), nn.Conv2d(dw // 2, dw // 2, 1))
        self.sg = SimpleGate()
        ffn = FFN_Expand * c
        self.conv4 = nn.Conv2d(c, ffn, 1)
        self.conv5 = nn.Conv2d(ffn // 2, c, 1)
        self.norm1 = LayerNorm2d(c)
        self.norm2 = LayerNorm2d(c)
        self.beta = nn.Parameter(torch.zeros((1, c, 1, 1)))
        self.gamma = nn.Parameter(torch.zeros((1, c, 1, 1)))

    def forward(self, inp):
        x = self.norm1(inp)
        x = self.conv1(x)
        x = self.conv2(x)
        x = self.sg(x)
        x = x * self.sca(x)
        x = self.conv3(x)
        y = inp + x * self.beta
        x = self.conv4(self.norm2(y))
        x = self.sg(x)
        x = self.conv5(x)
        return y + x * self.gamma


class NAFNet(nn.Module):
    def __init__(self, img_channel=3, width=32, middle_blk_num=12, enc_blk_nums=(2, 2, 4, 8), dec_blk_nums=(2, 2, 2, 2)):
        super().__init__()
        self.intro = nn.Conv2d(img_channel, width, 3, padding=1)
        self.ending = nn.Conv2d(width, img_channel, 3, padding=1)
        self.encoders = nn.ModuleList()
        self.decoders = nn.ModuleList()
        self.ups = nn.ModuleList()
        self.downs = nn.ModuleList()
        chan = width
        for num in enc_blk_nums:
            self.encoders.append(nn.Sequential(*[NAFBlock(chan) for _ in range(num)]))
            self.downs.append(nn.Conv2d(chan, 2 * chan, 2, 2))
            chan *= 2
        self.middle_blks = nn.Sequential(*[NAFBlock(chan) for _ in range(middle_blk_num)])
        for num in dec_blk_nums:
            self.ups.append(nn.Sequential(nn.Conv2d(chan, chan * 2, 1, bias=False), nn.PixelShuffle(2)))
            chan //= 2
            self.decoders.append(nn.Sequential(*[NAFBlock(chan) for _ in range(num)]))

    def forward(self, inp):
        x = self.intro(inp)
        encs = []
        for encoder, down in zip(self.encoders, self.downs):
            x = encoder(x)
            encs.append(x)
            x = down(x)
        x = self.middle_blks(x)
        for decoder, up, skip in zip(self.decoders, self.ups, encs[::-1]):
            x = up(x)
            x = x + skip
            x = decoder(x)
        return self.ending(x) + inp


def sha(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for b in iter(lambda: f.read(1 << 20), b''):
            h.update(b)
    return h.hexdigest()


def main():
    weights, out = sys.argv[1], sys.argv[2]
    os.makedirs(out, exist_ok=True)
    state = torch.load(weights, map_location='cpu', weights_only=True)
    state = state.get('params', state)
    net = NAFNet()
    missing, unexpected = net.load_state_dict(state, strict=True) if False else (None, None)
    net.load_state_dict(state, strict=True)
    net.eval()
    print('parameters:', sum(p.numel() for p in net.parameters()))

    x = torch.rand(1, 3, 256, 256)
    f32 = os.path.join(out, 'nafnet-sidd-width32.onnx')
    torch.onnx.export(net, x, f32, input_names=['input'], output_names=['output'], opset_version=17,
                      dynamic_axes={'input': {2: 'h', 3: 'w'}, 'output': {2: 'h', 3: 'w'}}, do_constant_folding=True, dynamo=False)

    import onnx, onnxruntime as ort
    from onnxconverter_common import float16
    m = onnx.load(f32)
    onnx.checker.check_model(m)
    m16 = float16.convert_float_to_float16(m, keep_io_types=True)
    f16 = os.path.join(out, 'nafnet-sidd-width32-fp16.onnx')
    onnx.save(m16, f16)

    torch.manual_seed(1)
    for name, path in (('fp32', f32), ('fp16', f16)):
        s = ort.InferenceSession(path, providers=['CPUExecutionProvider'])
        worst = 0.0
        for shape in ((1, 3, 256, 256), (1, 3, 384, 512)):
            t = torch.rand(*shape) * 0.8 + 0.1 + torch.randn(*shape) * 0.05
            with torch.no_grad():
                ref = net(t).numpy()
            got = s.run(None, {'input': t.numpy()})[0]
            worst = max(worst, float(np.abs(ref - got).max()))
        print(name, os.path.getsize(path), 'bytes, sha256', sha(path), 'max difference from PyTorch', worst)
    print('ops:', sorted({n.op_type for n in m.graph.node}))


main()
