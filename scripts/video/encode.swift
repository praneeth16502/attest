// Encodes the frames scripts/video.ts wrote into an MP4: H.264 at a constant
// frame rate, each frame drawn above a subtitle band, then the narration muxed
// in as AAC. Built-in macOS frameworks only, no ffmpeg.
//
//   swiftc -O scripts/video/encode.swift -o dist-video/encode
//   dist-video/encode dist-video attest-demo.mp4 [video bit rate, default 3500000]
//
// The default keeps a 2-minute video under GitHub's 10 MB upload limit for READMEs.

import AVFoundation
import AppKit
import CoreText

struct Frame: Decodable { let file: String; let ms: Double }
struct Subtitle: Decodable { let start: Double; let end: Double; let text: String }
struct Manifest: Decodable {
  let width: Int; let height: Int; let pageHeight: Double; let fps: Int
  let frames: [Frame]; let subtitles: [Subtitle]; let audio: String
}

func fail(_ msg: String) -> Never { FileHandle.standardError.write((msg + "\n").data(using: .utf8)!); exit(1) }

let args = CommandLine.arguments
guard args.count == 3 || args.count == 4 else { fail("usage: encode <work dir> <out.mp4> [bit rate]") }
let bitRate = args.count == 4 ? Int(args[3]) ?? 3_500_000 : 3_500_000
let work = URL(fileURLWithPath: args[1])
let outURL = URL(fileURLWithPath: args[2])
let m = try JSONDecoder().decode(Manifest.self, from: Data(contentsOf: work.appendingPathComponent("manifest.json")))

let W = m.width, H = m.height
let band = CGFloat(H) - CGFloat(m.pageHeight)
let silentURL = work.appendingPathComponent("silent.mp4")
try? FileManager.default.removeItem(at: silentURL)
try? FileManager.default.removeItem(at: outURL)

// ------------------------------------------------------------------ video
let writer = try AVAssetWriter(outputURL: silentURL, fileType: .mp4)
let input = AVAssetWriterInput(mediaType: .video, outputSettings: [
  AVVideoCodecKey: AVVideoCodecType.h264,
  AVVideoWidthKey: W, AVVideoHeightKey: H,
  AVVideoCompressionPropertiesKey: [
    AVVideoAverageBitRateKey: bitRate,
    AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel,
    AVVideoMaxKeyFrameIntervalKey: m.fps * 10, // mostly still screens: keyframes dominate the size
  ],
])
input.expectsMediaDataInRealTime = false
let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: [
  kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
  kCVPixelBufferWidthKey as String: W, kCVPixelBufferHeightKey as String: H,
])
writer.add(input)
writer.startWriting()
writer.startSession(atSourceTime: .zero)

let ink = CGColor(red: 0x18 / 255, green: 0x21 / 255, blue: 0x2b / 255, alpha: 1)
let font = CTFontCreateUIFontForLanguage(.system, 34, nil)!

func image(_ file: String) -> CGImage {
  guard let src = CGImageSourceCreateWithURL(work.appendingPathComponent(file) as CFURL, nil),
        let img = CGImageSourceCreateImageAtIndex(src, 0, nil) else { fail("can't read \(file)") }
  return img
}

/** One output frame: the page on top, the subtitle centred in the band below (wrapping to two lines). */
func render(_ img: CGImage, _ text: String?) -> CVPixelBuffer {
  var pb: CVPixelBuffer?
  CVPixelBufferPoolCreatePixelBuffer(nil, adaptor.pixelBufferPool!, &pb)
  guard let buf = pb else { fail("no pixel buffer") }
  CVPixelBufferLockBaseAddress(buf, [])
  defer { CVPixelBufferUnlockBaseAddress(buf, []) }
  let ctx = CGContext(data: CVPixelBufferGetBaseAddress(buf), width: W, height: H, bitsPerComponent: 8,
                      bytesPerRow: CVPixelBufferGetBytesPerRow(buf), space: CGColorSpace(name: CGColorSpace.sRGB)!,
                      bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue)!
  ctx.setFillColor(ink)
  ctx.fill(CGRect(x: 0, y: 0, width: W, height: H))
  // CoreGraphics' origin is bottom-left: the page sits above the band.
  ctx.draw(img, in: CGRect(x: 0, y: band, width: CGFloat(W), height: CGFloat(m.pageHeight)))
  if let text, !text.isEmpty {
    let para = NSMutableParagraphStyle()
    para.alignment = .center
    para.lineSpacing = 2
    let attr = NSAttributedString(string: text, attributes: [
      .font: font, .foregroundColor: CGColor(gray: 1, alpha: 1), .paragraphStyle: para,
    ])
    let setter = CTFramesetterCreateWithAttributedString(attr)
    let maxW = CGFloat(W) - 240
    let size = CTFramesetterSuggestFrameSizeWithConstraints(setter, CFRange(), nil, CGSize(width: maxW, height: band), nil)
    let rect = CGRect(x: 120, y: (band - size.height) / 2, width: maxW, height: ceil(size.height))
    CTFrameDraw(CTFramesetterCreateFrame(setter, CFRange(), CGPath(rect: rect, transform: nil), nil), ctx)
  }
  return buf
}

let total = m.frames.reduce(0) { $0 + $1.ms }
let count = Int(ceil(total / 1000 * Double(m.fps)))
var frameIdx = 0, frameEnd = m.frames[0].ms
var current = image(m.frames[0].file)
var lastKey = ""
var lastBuf: CVPixelBuffer?
for i in 0..<count {
  let t = Double(i) * 1000 / Double(m.fps)
  while t >= frameEnd && frameIdx < m.frames.count - 1 {
    frameIdx += 1
    frameEnd += m.frames[frameIdx].ms
    current = image(m.frames[frameIdx].file)
  }
  let sub = m.subtitles.first { t >= $0.start && t < $0.end }?.text
  let key = "\(frameIdx)|\(sub ?? "")"
  if key != lastKey || lastBuf == nil { lastBuf = render(current, sub); lastKey = key }
  while !input.isReadyForMoreMediaData { Thread.sleep(forTimeInterval: 0.005) }
  adaptor.append(lastBuf!, withPresentationTime: CMTime(value: CMTimeValue(i), timescale: CMTimeScale(m.fps)))
}
input.markAsFinished()
let done = DispatchSemaphore(value: 0)
writer.finishWriting { done.signal() }
done.wait()
guard writer.status == .completed else { fail("video: \(writer.error?.localizedDescription ?? "failed")") }

// ------------------------------------------------------------------ narration
let aacURL = work.appendingPathComponent("narration.m4a")
try? FileManager.default.removeItem(at: aacURL)
let conv = Process()
conv.executableURL = URL(fileURLWithPath: "/usr/bin/afconvert")
conv.arguments = ["-f", "m4af", "-d", "aac", "-b", "128000", work.appendingPathComponent(m.audio).path, aacURL.path]
try conv.run()
conv.waitUntilExit()
guard conv.terminationStatus == 0 else { fail("afconvert failed") }

let comp = AVMutableComposition()
let videoAsset = AVURLAsset(url: silentURL)
let audioAsset = AVURLAsset(url: aacURL)
let vTrack = try await videoAsset.loadTracks(withMediaType: .video)[0]
let aTrack = try await audioAsset.loadTracks(withMediaType: .audio)[0]
let vDur = try await videoAsset.load(.duration)
let aDur = try await audioAsset.load(.duration)
try comp.addMutableTrack(withMediaType: .video, preferredTrackID: kCMPersistentTrackID_Invalid)!
  .insertTimeRange(CMTimeRange(start: .zero, duration: vDur), of: vTrack, at: .zero)
try comp.addMutableTrack(withMediaType: .audio, preferredTrackID: kCMPersistentTrackID_Invalid)!
  .insertTimeRange(CMTimeRange(start: .zero, duration: CMTimeMinimum(vDur, aDur)), of: aTrack, at: .zero)

guard let export = AVAssetExportSession(asset: comp, presetName: AVAssetExportPresetPassthrough) else { fail("no export session") }
export.outputURL = outURL
export.outputFileType = .mp4
export.shouldOptimizeForNetworkUse = true
await export.export()
guard export.status == .completed else { fail("export: \(export.error?.localizedDescription ?? "failed")") }
print("wrote \(outURL.path): \(String(format: "%.1f", vDur.seconds)) s, \(W)×\(H), \(count) frames")
