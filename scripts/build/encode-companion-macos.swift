import AVFoundation
import CoreVideo
import VideoToolbox
let args=CommandLine.arguments
let width=Int(args[2])!, height=Int(args[3])!, fps=Int32(args[4])!
let data=try Data(contentsOf:URL(fileURLWithPath:args[1]))
let url=URL(fileURLWithPath:args[5]); try? FileManager.default.removeItem(at:url)
let writer=try AVAssetWriter(outputURL:url,fileType:.mov)
let input=AVAssetWriterInput(mediaType:.video,outputSettings:[AVVideoCodecKey:AVVideoCodecType.hevcWithAlpha, AVVideoWidthKey:width,AVVideoHeightKey:height,AVVideoCompressionPropertiesKey:[AVVideoQualityKey:0.8,kVTCompressionPropertyKey_TargetQualityForAlpha as String:1.0]])
let adaptor=AVAssetWriterInputPixelBufferAdaptor(assetWriterInput:input,sourcePixelBufferAttributes:[kCVPixelBufferPixelFormatTypeKey as String:kCVPixelFormatType_32BGRA,kCVPixelBufferWidthKey as String:width,kCVPixelBufferHeightKey as String:height])
writer.add(input); writer.startWriting(); writer.startSession(atSourceTime:.zero)
let frameSize=width*height*4
for frame in 0..<(data.count/frameSize) {
 while !input.isReadyForMoreMediaData { if writer.status == .failed {fatalError("\(writer.error!)")}; Thread.sleep(forTimeInterval:0.002) }
 var optional:CVPixelBuffer?; CVPixelBufferPoolCreatePixelBuffer(nil,adaptor.pixelBufferPool!,&optional)
 let buffer=optional!; CVPixelBufferLockBaseAddress(buffer,[])
 let dest=CVPixelBufferGetBaseAddress(buffer)!, stride=CVPixelBufferGetBytesPerRow(buffer)
 data.withUnsafeBytes { raw in
  for y in 0..<height { memcpy(dest.advanced(by:y*stride),raw.baseAddress!.advanced(by:frame*frameSize+y*width*4),width*4) }
 }
 CVBufferSetAttachment(buffer,kCVImageBufferAlphaChannelModeKey,kCVImageBufferAlphaChannelMode_StraightAlpha,.shouldPropagate)
 CVPixelBufferUnlockBaseAddress(buffer,[])
 if !adaptor.append(buffer,withPresentationTime:CMTime(value:Int64(frame),timescale:fps)) {fatalError("\(writer.error!)")}
}
input.markAsFinished(); let semaphore=DispatchSemaphore(value:0)
writer.finishWriting {semaphore.signal()}; semaphore.wait()
if writer.status != .completed {fatalError("\(writer.error!)")}
print("Encoded \(data.count/frameSize) transparent frames to \(args[5])")
// Validate decoded pixels, not only the container's alpha-channel flag.
let asset = AVURLAsset(url: url)
let reader = try AVAssetReader(asset: asset)
let output = AVAssetReaderTrackOutput(track: asset.tracks(withMediaType: .video)[0], outputSettings: [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA])
reader.add(output); reader.startReading()
var checked = 0
while let sample = output.copyNextSampleBuffer(), let buffer = CMSampleBufferGetImageBuffer(sample) {
    CVPixelBufferLockBaseAddress(buffer, .readOnly)
    let pixels = CVPixelBufferGetBaseAddress(buffer)!.assumingMemoryBound(to: UInt8.self)
    let stride = CVPixelBufferGetBytesPerRow(buffer)
    var transparent = false, visible = false
    for y in 0..<height { for x in 0..<width {
        let alpha = pixels[y * stride + x * 4 + 3]
        if alpha == 0 { transparent = true }
        if alpha > 200 { visible = true }
    } }
    CVPixelBufferUnlockBaseAddress(buffer, .readOnly)
    guard transparent && visible else { fatalError("Frame \(checked) lost transparency or character content") }
    checked += 1
}
guard reader.status == .completed && checked == data.count / frameSize else { fatalError("Incomplete decode validation") }
print("Verified transparency and visible content in all \(checked) frames")
