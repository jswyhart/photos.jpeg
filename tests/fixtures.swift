// photos.jpeg — makes the test pictures and clips for tests/run.sh (the same ones tests/run.ps1 draws on Windows).
//   fixtures <folder>
import Foundation
import CoreGraphics
import ImageIO
import AVFoundation
import UniformTypeIdentifiers

struct LCG { var s: UInt64; mutating func next(_ n: Int) -> Int { s = s &* 6364136223846793005 &+ 1442695040888963407; return Int((s >> 33) % UInt64(max(1, n))) }
    mutating func next(_ a: Int, _ b: Int) -> Int { a + next(b - a) } }
func rgb(_ r: Int, _ g: Int, _ b: Int) -> CGColor { CGColor(srgbRed: CGFloat(r) / 255, green: CGFloat(g) / 255, blue: CGFloat(b) / 255, alpha: 1) }
let srgb = CGColorSpace(name: CGColorSpace.sRGB)!

/// A top-left-origin drawing surface, saved as JPEG or PNG by the file's extension.
func picture(_ path: String, _ w: Int, _ h: Int, _ draw: (CGContext) -> Void) {
    let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0, space: srgb, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
    ctx.translateBy(x: 0, y: CGFloat(h)); ctx.scaleBy(x: 1, y: -1)
    draw(ctx)
    let url = URL(fileURLWithPath: path), type: UTType = path.hasSuffix(".png") ? .png : .jpeg
    let dest = CGImageDestinationCreateWithURL(url as CFURL, type.identifier as CFString, 1, nil)!
    CGImageDestinationAddImage(dest, ctx.makeImage()!, [kCGImageDestinationLossyCompressionQuality: 0.92] as CFDictionary)
    CGImageDestinationFinalize(dest)
}
func fill(_ c: CGContext, _ color: CGColor, _ x: Int, _ y: Int, _ w: Int, _ h: Int) { c.setFillColor(color); c.fill(CGRect(x: x, y: y, width: w, height: h)) }

let dir = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "."
try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)

picture(dir + "/gradient.jpg", 3000, 2000) { c in
    let g = CGGradient(colorsSpace: srgb, colors: [rgb(255, 140, 0), rgb(70, 130, 180)] as CFArray, locations: [0, 1])!
    c.drawLinearGradient(g, start: .zero, end: CGPoint(x: 3000, y: 2000), options: [])
    var r = LCG(s: 1)
    for _ in 0..<900 {
        c.setStrokeColor(rgb(r.next(256), r.next(256), r.next(256))); c.setLineWidth(CGFloat(r.next(1, 5)))
        c.strokeEllipse(in: CGRect(x: r.next(3000), y: r.next(2000), width: r.next(20, 300), height: r.next(20, 300)))
    }
}
picture(dir + "/building.jpg", 2400, 1600) { c in
    fill(c, rgb(150, 170, 200), 0, 0, 2400, 1600)
    var r = LCG(s: 3)
    fill(c, rgb(222, 184, 135), 300, 200, 1800, 1400)
    for x in 0...12 { fill(c, rgb(139, 69, 19), 300 + x * 150, 200, 14, 1400) }
    for y in 0...8 { fill(c, rgb(160, 82, 45), 300, 200 + y * 170, 1800, 10) }
    for x in 0...11 { for y in 0...7 { fill(c, rgb(r.next(40, 110), r.next(60, 130), r.next(90, 170)), 340 + x * 150, 240 + y * 170, 84, 110) } }
}
picture(dir + "/flat.png", 800, 600) { c in
    fill(c, rgb(120, 140, 90), 0, 0, 800, 600)
    c.setFillColor(rgb(178, 34, 34)); c.fillEllipse(in: CGRect(x: 250, y: 150, width: 300, height: 300))
}

/// A moving test pattern, with a 440 Hz tone when `tone` is set.
func clip(_ path: String, codec: AVVideoCodecType, fileType: AVFileType, fps: Int32, seconds: Int, tone: Bool) {
    let url = URL(fileURLWithPath: path); try? FileManager.default.removeItem(at: url)
    let w = 1280, h = 720
    guard let writer = try? AVAssetWriter(outputURL: url, fileType: fileType) else { return }
    let vin = AVAssetWriterInput(mediaType: .video, outputSettings: [AVVideoCodecKey: codec, AVVideoWidthKey: w, AVVideoHeightKey: h])
    let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: vin, sourcePixelBufferAttributes: [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA, kCVPixelBufferWidthKey as String: w, kCVPixelBufferHeightKey as String: h])
    writer.add(vin)
    var ain: AVAssetWriterInput?
    if tone {
        let a = AVAssetWriterInput(mediaType: .audio, outputSettings: [AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: 48000, AVNumberOfChannelsKey: 1, AVEncoderBitRateKey: 96000])
        writer.add(a); ain = a
    }
    guard writer.startWriting() else { return }
    writer.startSession(atSourceTime: .zero)
    var fmt: CMAudioFormatDescription?
    if tone {
        var asbd = AudioStreamBasicDescription(mSampleRate: 48000, mFormatID: kAudioFormatLinearPCM, mFormatFlags: kLinearPCMFormatFlagIsSignedInteger | kLinearPCMFormatFlagIsPacked,
                                               mBytesPerPacket: 2, mFramesPerPacket: 1, mBytesPerFrame: 2, mChannelsPerFrame: 1, mBitsPerChannel: 16, mReserved: 0)
        CMAudioFormatDescriptionCreate(allocator: nil, asbd: &asbd, layoutSize: 0, layout: nil, magicCookieSize: 0, magicCookie: nil, extensions: nil, formatDescriptionOut: &fmt)
    }
    /// The tone for one frame's worth of time: sound and picture are written side by side, as the writer wants them.
    func sound(_ a: AVAssetWriterInput, from at: Int, count n: Int) {
        var samples = [Int16](repeating: 0, count: n)
        for k in 0..<n { samples[k] = Int16(9000 * sin(2 * Double.pi * 440 * Double(at + k) / 48000)) }
        var block: CMBlockBuffer?
        CMBlockBufferCreateWithMemoryBlock(allocator: nil, memoryBlock: nil, blockLength: n * 2, blockAllocator: nil, customBlockSource: nil, offsetToData: 0, dataLength: n * 2, flags: 0, blockBufferOut: &block)
        samples.withUnsafeBytes { _ = CMBlockBufferReplaceDataBytes(with: $0.baseAddress!, blockBuffer: block!, offsetIntoDestination: 0, dataLength: n * 2) }
        var sb: CMSampleBuffer?
        CMAudioSampleBufferCreateReadyWithPacketDescriptions(allocator: nil, dataBuffer: block!, formatDescription: fmt!, sampleCount: n,
                                                             presentationTimeStamp: CMTime(value: CMTimeValue(at), timescale: 48000), packetDescriptions: nil, sampleBufferOut: &sb)
        var waited = 0
        while !a.isReadyForMoreMediaData && waited < 2000 { usleep(2000); waited += 1 }
        a.append(sb!)
    }
    let perFrame = 48000 / Int(fps)
    let bars = [rgb(255, 255, 255), rgb(255, 255, 0), rgb(0, 255, 255), rgb(0, 255, 0), rgb(255, 0, 255), rgb(255, 0, 0), rgb(0, 0, 255), rgb(30, 30, 30)]
    for i in 0..<Int(fps) * seconds {
        var pb: CVPixelBuffer?
        CVPixelBufferPoolCreatePixelBuffer(nil, adaptor.pixelBufferPool!, &pb)
        guard let buf = pb else { break }
        CVPixelBufferLockBaseAddress(buf, [])
        let c = CGContext(data: CVPixelBufferGetBaseAddress(buf), width: w, height: h, bitsPerComponent: 8, bytesPerRow: CVPixelBufferGetBytesPerRow(buf), space: srgb,
                          bitmapInfo: CGImageAlphaInfo.noneSkipFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue)!
        for (k, col) in bars.enumerated() { c.setFillColor(col); c.fill(CGRect(x: k * w / 8, y: 0, width: w / 8, height: h)) }
        c.setFillColor(rgb(20, 20, 20)); c.fill(CGRect(x: (i * 12) % w, y: h / 2 - 60, width: 120, height: 120))      // something that moves
        c.setFillColor(rgb(128, 128, 128)); c.fill(CGRect(x: 0, y: 0, width: w, height: 90))
        CVPixelBufferUnlockBaseAddress(buf, [])
        var waited = 0
        while !vin.isReadyForMoreMediaData && waited < 2000 { usleep(2000); waited += 1 }
        adaptor.append(buf, withPresentationTime: CMTime(value: CMTimeValue(i), timescale: fps))
        if let a = ain { sound(a, from: i * perFrame, count: perFrame) }
    }
    vin.markAsFinished()
    ain?.markAsFinished()
    let done = DispatchSemaphore(value: 0)
    writer.finishWriting { done.signal() }
    done.wait()
}
clip(dir + "/clip.mp4", codec: .h264, fileType: .mp4, fps: 30, seconds: 3, tone: true)
clip(dir + "/prores.mov", codec: .proRes422Proxy, fileType: .mov, fps: 24, seconds: 2, tone: false)
