import AVFoundation
import AudioToolbox
import Foundation

/// Progressive HTTP -> `AVAudioPCMBuffer` streamer driving a single `AVAudioPlayerNode`.
///
/// Two decoding paths:
/// 1. Compressed HTTP streams (M4A/AAC, MP3, FLAC, WAV) via `AudioToolbox` `AudioFileStream`
///    + `AVAudioConverter` -> double-buffered float32 PCM slices with HTTP `Range` seek.
/// 2. Rust `symphonia` progressive PCM WAV streams (`/?lid=<id>&pcm=1&seek=<sec>`) for
///    containers iOS AudioToolbox cannot decode natively (`.ogg`, `.opus`, `.webm`).
final class AudioStreamDecoder: NSObject, URLSessionDataDelegate {
  let deckId: Int
  let playerNode: AVAudioPlayerNode
  let canonicalFormat: AVAudioFormat

  var onState: ((String) -> Void)?
  var onError: ((Int, String) -> Void)?
  var onEnded: (() -> Void)?
  var onMetadata: ((Double) -> Void)?

  private let queue = DispatchQueue(label: "com.bytune.audio.decoder")
  private var urlSession: URLSession?
  private var dataTask: URLSessionDataTask?
  private var audioFileStream: AudioFileStreamID?

  private var sourceURL: URL?
  private var isPcmWavMode = false
  private var wavHeaderBuffer = Data()
  private var wavHeaderParsed = false
  private var wavSampleRate: Double = 44_100
  private var wavChannels: AVAudioChannelCount = 2
  private var wavResidualByte: Data = Data()
  private var wavConverter: AVAudioConverter?
  private var wavConverterSampleRate: Double = 0
  private var wavConverterChannels: AVAudioChannelCount = 0
  private var pausedPositionSec: Double = 0

  private var sourceASBD = AudioStreamBasicDescription()
  private var sourceFormat: AVAudioFormat?
  private var converter: AVAudioConverter?
  private var dataOffset: Int64 = 0
  private var contentLength: Int64 = 0
  private var bytesReceived: Int64 = 0

  private var seekBaseSeconds: Double = 0
  private var framesScheduled: AVAudioFramePosition = 0
  private var inFlightBuffers: Int = 0
  private let maxInFlightBuffers: Int = 6
  private let bufferSemaphore = DispatchSemaphore(value: 6)
  private var streamFinished = false
  private var isPlaying = false
  private var playingStateEmitted = false
  private var isCancelled = false
  private var streamGeneration: Int = 0
  private var pendingSeekRequest = false
  private var knownDuration: Double = 0
  private var lastBufferedFraction: Double = 0

  init(deckId: Int, playerNode: AVAudioPlayerNode, canonicalFormat: AVAudioFormat) {
    self.deckId = deckId
    self.playerNode = playerNode
    self.canonicalFormat = canonicalFormat
    super.init()
    let config = URLSessionConfiguration.ephemeral
    config.timeoutIntervalForRequest = 20
    config.timeoutIntervalForResource = 0
    config.requestCachePolicy = .reloadIgnoringLocalCacheData
    self.urlSession = URLSession(configuration: config, delegate: self, delegateQueue: nil)
  }

  deinit {
    cancelInternal()
    urlSession?.invalidateAndCancel()
  }

  // MARK: - Public Control

  func load(urlString: String, startAt seekSec: Double = 0) {
    queue.async { [weak self] in
      guard let self = self else { return }
      self.cancelInternal()
      guard let url = URL(string: urlString) else {
        self.onError?(4, "Invalid stream URL")
        return
      }
      self.sourceURL = url
      self.isPcmWavMode = urlString.contains("pcm=1")
      self.seekBaseSeconds = max(0, seekSec)
      self.pausedPositionSec = max(0, seekSec)
      self.knownDuration = 0
      self.lastBufferedFraction = 0
      self.streamFinished = false
      self.playingStateEmitted = false
      self.isCancelled = false
      self.streamGeneration += 1
      self.startRequest(url: url, byteOffset: nil, seekSeconds: seekSec)
    }
  }

  func play() {
    queue.async { [weak self] in
      guard let self = self else { return }
      self.isPlaying = true
      if !self.playerNode.isPlaying {
        self.playerNode.play()
      }
      // Never emit "playing" before real PCM frames are scheduled, or audio.ts
      // resets consecutiveFailures and loops infinitely across unplayable tracks.
      if self.framesScheduled > 0 && !self.playingStateEmitted {
        self.playingStateEmitted = true
        self.onState?("playing")
      }
    }
  }

  func pause() {
    queue.async { [weak self] in
      guard let self = self else { return }
      self.pausedPositionSec = self.currentPosition()
      self.isPlaying = false
      self.playingStateEmitted = false
      self.playerNode.pause()
      self.onState?("paused")
    }
  }

  func seek(to seconds: Double) {
    queue.async { [weak self] in
      guard let self = self, let url = self.sourceURL else { return }
      let target = max(0, seconds)
      let wasPlaying = self.isPlaying
      self.streamGeneration += 1
      self.cancelTaskAndFlushPlayer()
      self.seekBaseSeconds = target
      self.pausedPositionSec = target
      self.framesScheduled = 0
      self.streamFinished = false
      self.playingStateEmitted = false
      self.isCancelled = false

      if self.isPcmWavMode {
        let seekUrl = self.replacingSeekQuery(in: url, seconds: target)
        self.wavHeaderBuffer.removeAll(keepingCapacity: true)
        self.wavHeaderParsed = false
        self.wavResidualByte.removeAll(keepingCapacity: true)
        self.startRequest(url: seekUrl, byteOffset: nil, seekSeconds: target)
      } else if let streamID = self.audioFileStream, self.sourceASBD.mSampleRate > 0 {
        let framesPerPacket = max(1.0, Double(self.sourceASBD.mFramesPerPacket))
        let packetOffset = Int64((target * self.sourceASBD.mSampleRate) / framesPerPacket)
        var byteOffset: Int64 = 0
        var ioFlags = AudioFileStreamSeekFlags(rawValue: 0)
        let status = AudioFileStreamSeek(streamID, packetOffset, &byteOffset, &ioFlags)
        if status == noErr && byteOffset >= 0 {
          self.startRequest(url: url, byteOffset: self.dataOffset + byteOffset, seekSeconds: target)
        } else {
          // Fallback: reopen from start if container doesn't support packet seek.
          self.closeAudioFileStream()
          self.startRequest(url: url, byteOffset: nil, seekSeconds: 0)
          self.seekBaseSeconds = 0
        }
      } else {
        self.startRequest(url: url, byteOffset: nil, seekSeconds: target)
      }

      if wasPlaying {
        self.isPlaying = true
        if !self.playerNode.isPlaying {
          self.playerNode.play()
        }
      }
    }
  }

  func clear() {
    queue.async { [weak self] in
      self?.cancelInternal()
      self?.sourceURL = nil
      self?.knownDuration = 0
      self?.seekBaseSeconds = 0
    }
  }

  func currentPosition() -> Double {
    if !isPlaying {
      return knownDuration > 0 ? min(pausedPositionSec, knownDuration) : pausedPositionSec
    }
    guard let nodeTime = playerNode.lastRenderTime,
          let playerTime = playerNode.playerTime(forNodeTime: nodeTime),
          playerTime.sampleRate > 0
    else {
      return knownDuration > 0 ? min(seekBaseSeconds, knownDuration) : seekBaseSeconds
    }
    let elapsed = Double(playerTime.sampleTime) / playerTime.sampleRate
    let raw = max(0, seekBaseSeconds + max(0, elapsed))
    return knownDuration > 0 ? min(raw, knownDuration) : raw
  }

  func durationSeconds() -> Double {
    return knownDuration
  }

  func bufferedFraction() -> Double {
    return lastBufferedFraction
  }

  // MARK: - Internal Helpers

  private func replacingSeekQuery(in url: URL, seconds: Double) -> URL {
    guard var comps = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return url }
    var items = (comps.queryItems ?? []).filter { $0.name != "seek" }
    items.append(URLQueryItem(name: "seek", value: String(format: "%.3f", max(0, seconds))))
    comps.queryItems = items
    return comps.url ?? url
  }

  private func cancelTaskAndFlushPlayer() {
    dataTask?.cancel()
    dataTask = nil
    playerNode.stop()
    framesScheduled = 0
    resetBufferSemaphore()
  }

  private func cancelInternal() {
    isCancelled = true
    isPlaying = false
    playingStateEmitted = false
    streamGeneration += 1
    cancelTaskAndFlushPlayer()
    closeAudioFileStream()
    wavHeaderBuffer.removeAll(keepingCapacity: false)
    wavResidualByte.removeAll(keepingCapacity: false)
    wavHeaderParsed = false
    sourceFormat = nil
    converter = nil
    wavConverter = nil
    wavConverterSampleRate = 0
    wavConverterChannels = 0
    pausedPositionSec = 0
  }

  private func resetBufferSemaphore() {
    while inFlightBuffers > 0 {
      inFlightBuffers -= 1
      bufferSemaphore.signal()
    }
  }

  private func closeAudioFileStream() {
    if let streamID = audioFileStream {
      AudioFileStreamClose(streamID)
      audioFileStream = nil
    }
  }

  private func startRequest(url: URL, byteOffset: Int64?, seekSeconds: Double) {
    bytesReceived = 0
    contentLength = 0
    var request = URLRequest(url: url)
    request.cachePolicy = .reloadIgnoringLocalCacheData
    if let byteOffset = byteOffset, byteOffset > 0 {
      request.setValue("bytes=\(byteOffset)-", forHTTPHeaderField: "Range")
    } else if isPcmWavMode && seekSeconds > 0 && !(url.query?.contains("seek=") ?? false) {
      let seekUrl = replacingSeekQuery(in: url, seconds: seekSeconds)
      request = URLRequest(url: seekUrl)
      request.cachePolicy = .reloadIgnoringLocalCacheData
    }

    if !isPcmWavMode && audioFileStream == nil {
      var streamID: AudioFileStreamID?
      let clientData = Unmanaged.passUnretained(self).toOpaque()
      let status = AudioFileStreamOpen(
        clientData,
        bytuneAudioFileStreamPropertyListener,
        bytuneAudioFileStreamPacketsProc,
        0,
        &streamID
      )
      if status == noErr, let streamID = streamID {
        self.audioFileStream = streamID
      } else {
        onError?(3, "AudioFileStreamOpen failed (\(status))")
        return
      }
    }

    onState?("waiting")
    let task = urlSession?.dataTask(with: request)
    self.dataTask = task
    task?.resume()
  }

  // MARK: - URLSessionDataDelegate

  func urlSession(
    _ session: URLSession,
    dataTask: URLSessionDataTask,
    didReceive response: URLResponse,
    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
  ) {
    queue.async { [weak self] in
      guard let self = self, dataTask == self.dataTask, !self.isCancelled else {
        completionHandler(.cancel)
        return
      }
      if let http = response as? HTTPURLResponse {
        if http.statusCode >= 400 {
          self.onError?(2, "HTTP \(http.statusCode)")
          completionHandler(.cancel)
          return
        }
        if let mime = http.value(forHTTPHeaderField: "Content-Type")?.lowercased(),
           mime.contains("audio/wav") && self.isPcmWavMode {
          if let srHeader = http.value(forHTTPHeaderField: "X-ByTune-Sample-Rate"),
             let sr = Double(srHeader), sr > 0 {
            self.wavSampleRate = sr
          }
          if let chHeader = http.value(forHTTPHeaderField: "X-ByTune-Channels"),
             let ch = AVAudioChannelCount(chHeader), ch > 0 {
            self.wavChannels = ch
          }
          if let durHeader = http.value(forHTTPHeaderField: "X-ByTune-Duration"),
             let dur = Double(durHeader), dur.isFinite && dur > 0 {
            self.knownDuration = dur
            self.onMetadata?(dur)
          }
        }
        if http.expectedContentLength > 0 {
          self.contentLength = http.expectedContentLength
        }
      }
      completionHandler(.allow)
    }
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    let gen = streamGeneration
    queue.async { [weak self] in
      guard let self = self, dataTask == self.dataTask, !self.isCancelled, gen == self.streamGeneration else {
        return
      }
      self.bytesReceived += Int64(data.count)
      if self.contentLength > 0 {
        self.lastBufferedFraction = min(1.0, Double(self.bytesReceived) / Double(self.contentLength))
      }

      if self.isPcmWavMode {
        self.consumeWavPcmData(data, generation: gen)
      } else {
        self.parseCompressedData(data, generation: gen)
      }
    }
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    queue.async { [weak self] in
      guard let self = self, task == self.dataTask, !self.isCancelled else { return }
      if let err = error as NSError? {
        if err.domain == NSURLErrorDomain && err.code == NSURLErrorCancelled {
          return
        }
        self.onError?(2, err.localizedDescription)
        return
      }
      self.streamFinished = true
      if self.inFlightBuffers == 0 {
        self.onEnded?()
      }
    }
  }

  // MARK: - Path A: AudioFileStream (M4A/AAC, MP3, FLAC, WAV)

  private func parseCompressedData(_ data: Data, generation: Int) {
    guard let streamID = audioFileStream else { return }
    let flags: AudioFileStreamParseFlags = pendingSeekRequest ? .discontinuity : []
    pendingSeekRequest = false
    data.withUnsafeBytes { rawBuffer in
      guard let baseAddress = rawBuffer.baseAddress, rawBuffer.count > 0 else { return }
      let status = AudioFileStreamParseBytes(streamID, UInt32(rawBuffer.count), baseAddress, flags)
      if status != noErr && status != kAudioFileStreamError_UnsupportedFileType {
        // Ignore non-fatal partial-frame notices during progressive delivery.
      }
    }
  }

  fileprivate func handleStreamProperty(_ propertyID: AudioFileStreamPropertyID) {
    guard let streamID = audioFileStream else { return }
    switch propertyID {
    case kAudioFileStreamProperty_DataFormat:
      var asbd = AudioStreamBasicDescription()
      var size = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
      if AudioFileStreamGetProperty(streamID, propertyID, &size, &asbd) == noErr {
        sourceASBD = asbd
        if let srcFmt = AVAudioFormat(streamDescription: &asbd) {
          sourceFormat = srcFmt
          converter = AVAudioConverter(from: srcFmt, to: canonicalFormat)
          onState?("ready")
        }
      }
    case kAudioFileStreamProperty_DataOffset:
      var offset: Int64 = 0
      var size = UInt32(MemoryLayout<Int64>.size)
      if AudioFileStreamGetProperty(streamID, propertyID, &size, &offset) == noErr {
        dataOffset = offset
      }
    case kAudioFileStreamProperty_AudioDataByteCount:
      var byteCount: UInt64 = 0
      var size = UInt32(MemoryLayout<UInt64>.size)
      if AudioFileStreamGetProperty(streamID, propertyID, &size, &byteCount) == noErr,
         sourceASBD.mBytesPerPacket > 0,
         sourceASBD.mFramesPerPacket > 0,
         sourceASBD.mSampleRate > 0 {
        let packets = Double(byteCount) / Double(sourceASBD.mBytesPerPacket)
        let dur = (packets * Double(sourceASBD.mFramesPerPacket)) / sourceASBD.mSampleRate
        if dur.isFinite && dur > 0 {
          knownDuration = dur
          onMetadata?(dur)
        }
      }
    case kAudioFileStreamProperty_BitRate:
      var bitRate: UInt32 = 0
      var size = UInt32(MemoryLayout<UInt32>.size)
      if AudioFileStreamGetProperty(streamID, propertyID, &size, &bitRate) == noErr,
         bitRate > 0,
         contentLength > 0,
         knownDuration <= 0 {
        let dur = (Double(contentLength) * 8.0) / Double(bitRate)
        if dur.isFinite && dur > 0 {
          knownDuration = dur
          onMetadata?(dur)
        }
      }
    default:
      break
    }
  }

  fileprivate func handleStreamPackets(
    numberBytes: UInt32,
    numberPackets: UInt32,
    inputData: UnsafeRawPointer,
    packetDescriptions: UnsafeMutablePointer<AudioStreamPacketDescription>?
  ) {
    guard !isCancelled,
          let srcFmt = sourceFormat,
          let converter = converter,
          numberPackets > 0,
          numberBytes > 0
    else { return }

    let compressed = AVAudioCompressedBuffer(
      format: srcFmt,
      packetCapacity: numberPackets,
      maximumPacketSize: Int(max(1, numberBytes))
    )
    compressed.packetCount = numberPackets
    compressed.byteLength = numberBytes
    memcpy(compressed.data, inputData, Int(numberBytes))

    if let descs = packetDescriptions, let dstDescs = compressed.packetDescriptions {
      dstDescs.update(from: descs, count: Int(numberPackets))
    }

    let framesPerPacket = max(1, sourceASBD.mFramesPerPacket)
    let estimatedInputFrames = Double(numberPackets) * Double(framesPerPacket)
    let rateRatio = canonicalFormat.sampleRate / max(1.0, srcFmt.sampleRate)
    let outputCapacity = AVAudioFrameCount(max(512, Int(ceil(estimatedInputFrames * rateRatio)) + 64))

    guard let pcmBuffer = AVAudioPCMBuffer(pcmFormat: canonicalFormat, frameCapacity: outputCapacity) else {
      return
    }

    var fed = false
    var convError: NSError?
    let status = converter.convert(to: pcmBuffer, error: &convError) { _, outStatus in
      if fed {
        outStatus.pointee = .noDataNow
        return nil
      }
      fed = true
      outStatus.pointee = .haveData
      return compressed
    }

    if (status == .haveData || status == .inputRanDry) && pcmBuffer.frameLength > 0 {
      schedulePcmBuffer(pcmBuffer, generation: streamGeneration)
    }
  }

  // MARK: - Path B: Rust `symphonia` Progressive WAV PCM

  private func consumeWavPcmData(_ chunk: Data, generation: Int) {
    var payload = chunk
    if !wavHeaderParsed {
      wavHeaderBuffer.append(chunk)
      if wavHeaderBuffer.count < 44 {
        return
      }
      let hdr = [UInt8](wavHeaderBuffer.prefix(44))
      if hdr.count >= 44 && hdr[0] == 0x52 && hdr[1] == 0x49 && hdr[2] == 0x46 && hdr[3] == 0x46 {
        let ch = UInt16(hdr[22]) | (UInt16(hdr[23]) << 8)
        let sr = UInt32(hdr[24]) | (UInt32(hdr[25]) << 8) | (UInt32(hdr[26]) << 16) | (UInt32(hdr[27]) << 24)
        if ch > 0 { wavChannels = AVAudioChannelCount(ch) }
        if sr >= 8000 { wavSampleRate = Double(sr) }
      }
      wavHeaderParsed = true
      payload = wavHeaderBuffer.subdata(in: 44..<wavHeaderBuffer.count)
      wavHeaderBuffer.removeAll(keepingCapacity: false)
      onState?("ready")
    }

    guard !payload.isEmpty else { return }
    if !wavResidualByte.isEmpty {
      var combined = Data()
      combined.append(wavResidualByte)
      combined.append(payload)
      wavResidualByte.removeAll(keepingCapacity: true)
      payload = combined
    }

    let bytesPerFrame = max(2, Int(wavChannels) * 2)
    let usableBytes = (payload.count / bytesPerFrame) * bytesPerFrame
    if usableBytes < payload.count {
      wavResidualByte = payload.subdata(in: usableBytes..<payload.count)
    }
    let frameCount = usableBytes / bytesPerFrame
    guard frameCount > 0 else { return }

    guard let srcFmt = AVAudioFormat(
      commonFormat: .pcmFormatFloat32,
      sampleRate: wavSampleRate,
      channels: wavChannels,
      interleaved: false
    ),
    let srcBuf = AVAudioPCMBuffer(pcmFormat: srcFmt, frameCapacity: AVAudioFrameCount(frameCount)),
    let channelData = srcBuf.floatChannelData
    else { return }

    srcBuf.frameLength = AVAudioFrameCount(frameCount)
    payload.withUnsafeBytes { raw in
      guard let int16Ptr = raw.baseAddress?.assumingMemoryBound(to: Int16.self) else { return }
      let chCount = Int(wavChannels)
      let scale: Float = 1.0 / 32768.0
      for frame in 0..<frameCount {
        for ch in 0..<chCount {
          channelData[ch][frame] = Float(Int16(littleEndian: int16Ptr[frame * chCount + ch])) * scale
        }
      }
    }

    if srcFmt.sampleRate == canonicalFormat.sampleRate && srcFmt.channelCount == canonicalFormat.channelCount {
      schedulePcmBuffer(srcBuf, generation: generation)
    } else {
      if wavConverter == nil || wavConverterSampleRate != srcFmt.sampleRate || wavConverterChannels != srcFmt.channelCount {
        wavConverter = AVAudioConverter(from: srcFmt, to: canonicalFormat)
        wavConverterSampleRate = srcFmt.sampleRate
        wavConverterChannels = srcFmt.channelCount
      }
      if let conv = wavConverter {
        let ratio = canonicalFormat.sampleRate / max(1.0, srcFmt.sampleRate)
        let cap = AVAudioFrameCount(max(64, Int(ceil(Double(frameCount) * ratio)) + 32))
        if let outBuf = AVAudioPCMBuffer(pcmFormat: canonicalFormat, frameCapacity: cap) {
          var fed = false
          var err: NSError?
          conv.convert(to: outBuf, error: &err) { _, outStatus in
            if fed {
              outStatus.pointee = .noDataNow
              return nil
            }
            fed = true
            outStatus.pointee = .haveData
            return srcBuf
          }
          if outBuf.frameLength > 0 {
            schedulePcmBuffer(outBuf, generation: generation)
          }
        }
      }
    }
  }

  // MARK: - Double-Buffered Scheduling

  private func schedulePcmBuffer(_ buffer: AVAudioPCMBuffer, generation: Int) {
    guard !isCancelled, generation == streamGeneration else { return }
    // Backpressure: block producer queue briefly if 6 PCM slices are already queued.
    _ = bufferSemaphore.wait(timeout: .now() + 2.0)
    guard !isCancelled, generation == streamGeneration else {
      bufferSemaphore.signal()
      return
    }
    inFlightBuffers += 1
    framesScheduled += AVAudioFramePosition(buffer.frameLength)
    playerNode.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
      guard let self = self else { return }
      self.queue.async {
        guard generation == self.streamGeneration else { return }
        if self.inFlightBuffers > 0 {
          self.inFlightBuffers -= 1
          self.bufferSemaphore.signal()
        }
        if self.streamFinished && self.inFlightBuffers == 0 && !self.isCancelled {
          self.onEnded?()
        }
      }
    }
    if isPlaying && !playerNode.isPlaying {
      playerNode.play()
    }
    if isPlaying && !playingStateEmitted {
      playingStateEmitted = true
      onState?("playing")
    }
  }
}

// MARK: - C Callbacks for AudioFileStream (ZERO capturing closures!)

private func bytuneAudioFileStreamPropertyListener(
  _ inClientData: UnsafeMutableRawPointer,
  _ inAudioFileStream: AudioFileStreamID,
  _ inPropertyID: AudioFileStreamPropertyID,
  _ ioFlags: UnsafeMutablePointer<AudioFileStreamPropertyFlags>
) {
  let decoder = Unmanaged<AudioStreamDecoder>.fromOpaque(inClientData).takeUnretainedValue()
  decoder.handleStreamProperty(inPropertyID)
}

private func bytuneAudioFileStreamPacketsProc(
  _ inClientData: UnsafeMutableRawPointer,
  _ inNumberBytes: UInt32,
  _ inNumberPackets: UInt32,
  _ inInputData: UnsafeRawPointer,
  _ inPacketDescriptions: UnsafeMutablePointer<AudioStreamPacketDescription>?
) {
  let decoder = Unmanaged<AudioStreamDecoder>.fromOpaque(inClientData).takeUnretainedValue()
  decoder.handleStreamPackets(
    numberBytes: inNumberBytes,
    numberPackets: inNumberPackets,
    inputData: inInputData,
    packetDescriptions: inPacketDescriptions
  )
}
