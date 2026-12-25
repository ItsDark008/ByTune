import AVFoundation
import CoreMedia
import Foundation

/// Native `AVPlayer` + `AVURLAsset` deck for HTTP MP4/M4A (including YouTube
/// fragmented MP4/DASH) and Apple-supported local containers.
///
/// All methods MUST be invoked on the main thread (serialized by `ByTuneAudioPlugin`).
final class AVPlayerDeck {
  let deckId: Int

  var onState: ((String) -> Void)?
  var onError: ((Int, String) -> Void)?
  var onEnded: (() -> Void)?
  var onMetadata: ((Double) -> Void)?

  private let player = AVPlayer()
  private var currentItem: AVPlayerItem?
  private var generation: Int = 0

  private var statusObservation: NSKeyValueObservation?
  private var durationObservation: NSKeyValueObservation?
  private var loadedRangesObservation: NSKeyValueObservation?
  private var timeControlObservation: NSKeyValueObservation?
  private var endObserver: NSObjectProtocol?
  private var failedEndObserver: NSObjectProtocol?
  private var stalledObserver: NSObjectProtocol?

  private var desiredVolume: Float = 1.0
  private var desiredRate: Float = 1.0
  private(set) var wantsPlay = false
  private var pendingSeekSec: Double = 0
  private var readyEmitted = false
  private var playingEmitted = false
  private var endedEmitted = false
  private var failedEmitted = false
  private var expectedDurationSec: Double = 0
  private var reportedRawDuration: Double = 0
  private var knownDuration: Double = 0
  private var lastBufferedFraction: Double = 0

  init(deckId: Int) {
    self.deckId = deckId
    player.automaticallyWaitsToMinimizeStalling = true
    player.defaultRate = desiredRate
    player.volume = desiredVolume
    observePlayerTimeControl()
  }

  deinit {
    timeControlObservation?.invalidate()
    timeControlObservation = nil
    cleanupItem()
  }

  private func observePlayerTimeControl() {
    timeControlObservation?.invalidate()
    timeControlObservation = player.observe(\.timeControlStatus, options: [.new]) { [weak self] player, _ in
      guard let self = self else { return }
      let gen = self.generation
      DispatchQueue.main.async { [weak self] in
        guard let self = self, gen == self.generation, let item = self.currentItem else { return }
        switch player.timeControlStatus {
        case .playing:
          // Only report "playing" once the item is actually ready and advancing,
          // preventing audio.ts from resetting consecutiveFailures on failed loads.
          if item.status == .readyToPlay && !self.playingEmitted {
            self.playingEmitted = true
            self.onState?("playing")
          }
        case .waitingToPlayAtSpecifiedRate:
          if self.wantsPlay && item.status != .failed {
            // Playing again after a rebuffer has to be reported too.
            self.playingEmitted = false
            self.onState?("waiting")
          }
        case .paused:
          if !self.wantsPlay {
            self.playingEmitted = false
          }
        @unknown default:
          break
        }
      }
    }
  }

  private func cleanupItem() {
    statusObservation?.invalidate()
    statusObservation = nil
    durationObservation?.invalidate()
    durationObservation = nil
    loadedRangesObservation?.invalidate()
    loadedRangesObservation = nil

    if let obs = endObserver {
      NotificationCenter.default.removeObserver(obs)
      endObserver = nil
    }
    if let obs = failedEndObserver {
      NotificationCenter.default.removeObserver(obs)
      failedEndObserver = nil
    }
    if let obs = stalledObserver {
      NotificationCenter.default.removeObserver(obs)
      stalledObserver = nil
    }

    player.pause()
    player.replaceCurrentItem(with: nil)
    currentItem = nil
  }

  func load(urlString: String, startAt seekSec: Double = 0) {
    generation += 1
    let gen = generation
    cleanupItem()

    wantsPlay = false
    pendingSeekSec = max(0, seekSec.isFinite ? seekSec : 0)
    readyEmitted = false
    playingEmitted = false
    endedEmitted = false
    failedEmitted = false
    expectedDurationSec = 0
    reportedRawDuration = 0
    knownDuration = 0
    lastBufferedFraction = 0

    guard let url = URL(string: urlString) else {
      emitErrorOnce(gen: gen, code: 4, message: "Invalid stream URL")
      return
    }

    expectedDurationSec = parseDurationHint(from: url)
    knownDuration = expectedDurationSec
    player.defaultRate = desiredRate

    // Request precise timing metadata for fragmented MP4 streams (YouTube itag 140).
    let asset = AVURLAsset(url: url, options: [AVURLAssetPreferPreciseDurationAndTimingKey: true])
    let item = AVPlayerItem(asset: asset)
    item.preferredForwardBufferDuration = 15
    currentItem = item

    statusObservation = item.observe(\.status, options: [.new, .initial]) { [weak self] item, _ in
      DispatchQueue.main.async { [weak self] in
        guard let self = self, gen == self.generation, item === self.currentItem else { return }
        switch item.status {
        case .readyToPlay:
          self.handleReadyToPlay(item: item, gen: gen)
        case .failed:
          let message = self.formatItemError(item)
          self.emitErrorOnce(gen: gen, code: 2, message: message)
        case .unknown:
          break
        @unknown default:
          break
        }
      }
    }

    durationObservation = item.observe(\.duration, options: [.new]) { [weak self] item, _ in
      DispatchQueue.main.async { [weak self] in
        guard let self = self, gen == self.generation, item === self.currentItem else { return }
        self.applyItemDuration(item)
      }
    }

    loadedRangesObservation = item.observe(\.loadedTimeRanges, options: [.new]) { [weak self] item, _ in
      DispatchQueue.main.async { [weak self] in
        guard let self = self, gen == self.generation, item === self.currentItem else { return }
        self.updateBufferedFraction(item)
      }
    }

    let nc = NotificationCenter.default
    endObserver = nc.addObserver(forName: .AVPlayerItemDidPlayToEndTime, object: item, queue: .main) { [weak self] _ in
      guard let self = self, gen == self.generation, item === self.currentItem else { return }
      guard !self.endedEmitted else { return }
      self.endedEmitted = true
      self.wantsPlay = false
      self.playingEmitted = false
      self.onEnded?()
    }

    failedEndObserver = nc.addObserver(forName: .AVPlayerItemFailedToPlayToEndTime, object: item, queue: .main) { [weak self] note in
      guard let self = self, gen == self.generation, item === self.currentItem else { return }
      let err = note.userInfo?[AVPlayerItemFailedToPlayToEndTimeErrorKey] as? NSError
      let msg = err.map { "\($0.localizedDescription) (\($0.domain) \($0.code))" } ?? self.formatItemError(item)
      self.emitErrorOnce(gen: gen, code: 2, message: msg)
    }

    stalledObserver = nc.addObserver(forName: .AVPlayerItemPlaybackStalled, object: item, queue: .main) { [weak self] _ in
      guard let self = self, gen == self.generation, item === self.currentItem else { return }
      self.onState?("stalled")
    }

    player.volume = desiredVolume
    player.replaceCurrentItem(with: item)
    onState?("waiting")
  }

  func play() {
    wantsPlay = true
    endedEmitted = false
    guard let item = currentItem else { return }
    if item.status == .failed {
      emitErrorOnce(gen: generation, code: 2, message: formatItemError(item))
      return
    }
    if item.status == .readyToPlay {
      startPlayback()
    }
  }

  func pause() {
    wantsPlay = false
    playingEmitted = false
    player.pause()
    onState?("paused")
  }

  func seek(to seconds: Double) {
    let target = max(0, seconds.isFinite ? seconds : 0)
    endedEmitted = false
    playingEmitted = false
    pendingSeekSec = target
    guard let item = currentItem, item.status == .readyToPlay else { return }
    let time = CMTime(seconds: target, preferredTimescale: 600)
    let gen = generation
    pendingSeekSec = 0
    item.seek(to: time, toleranceBefore: .zero, toleranceAfter: .zero) { [weak self] _ in
      DispatchQueue.main.async { [weak self] in
        guard let self = self, gen == self.generation else { return }
        if self.wantsPlay {
          self.startPlayback()
        }
      }
    }
  }

  func setVolume(_ volume: Float) {
    desiredVolume = min(1.0, max(0.0, volume))
    player.volume = desiredVolume
  }

  func setRate(_ rate: Float) {
    let clamped = min(2.0, max(0.5, rate))
    desiredRate = clamped
    player.defaultRate = clamped
    if wantsPlay && currentItem?.status == .readyToPlay && player.timeControlStatus != .paused {
      player.rate = clamped
    }
  }

  func clear() {
    generation += 1
    wantsPlay = false
    playingEmitted = false
    readyEmitted = false
    endedEmitted = false
    failedEmitted = false
    pendingSeekSec = 0
    expectedDurationSec = 0
    reportedRawDuration = 0
    knownDuration = 0
    lastBufferedFraction = 0
    cleanupItem()
  }

  func isPlaying() -> Bool {
    return currentItem?.status == .readyToPlay && player.timeControlStatus == .playing
  }

  func currentPosition() -> Double {
    let t = player.currentTime()
    guard t.isNumeric && !t.isIndefinite else {
      return pendingSeekSec
    }
    let secs = CMTimeGetSeconds(t)
    guard secs.isFinite && secs >= 0 else {
      return pendingSeekSec
    }
    if knownDuration > 0 {
      return min(secs, knownDuration)
    }
    return secs
  }

  /// Safety net for YouTube fMP4 streams whose container reports inflated duration (e.g. 2x).
  /// When raw duration is > 1.35x the authoritative duration hint, stop cleanly at track end.
  func checkSyntheticEndIfNeeded() {
    guard isPlaying(),
          !endedEmitted,
          expectedDurationSec > 0,
          reportedRawDuration > expectedDurationSec * 1.35,
          currentPosition() >= expectedDurationSec - 0.15
    else { return }
    endedEmitted = true
    wantsPlay = false
    playingEmitted = false
    player.pause()
    onEnded?()
  }

  func durationSeconds() -> Double {
    return knownDuration
  }

  func bufferedFraction() -> Double {
    return lastBufferedFraction
  }

  // MARK: - Helpers

  private func parseDurationHint(from url: URL) -> Double {
    guard let comps = URLComponents(url: url, resolvingAgainstBaseURL: false),
          let raw = comps.queryItems?.first(where: { $0.name == "dur" })?.value,
          let val = Double(raw),
          val.isFinite && val > 0
    else { return 0 }
    return val
  }

  private func resolveEffectiveDuration(_ raw: Double) -> Double {
    if expectedDurationSec > 0 && raw > expectedDurationSec * 1.35 {
      return expectedDurationSec
    }
    return raw
  }

  private func applyItemDuration(_ item: AVPlayerItem) {
    let durTime = item.duration
    guard durTime.isNumeric && !durTime.isIndefinite else { return }
    let raw = CMTimeGetSeconds(durTime)
    guard raw.isFinite && raw > 0 else { return }
    reportedRawDuration = raw
    if expectedDurationSec > 0 && raw > expectedDurationSec * 1.35 {
      let cap = CMTime(seconds: expectedDurationSec, preferredTimescale: 600)
      if item.forwardPlaybackEndTime != cap {
        item.forwardPlaybackEndTime = cap
      }
      NSLog(
        "[bytune-audio] AVPlayerDeck(%d) inflated fMP4 duration detected: raw=%.2fs hint=%.2fs -> capped",
        deckId,
        raw,
        expectedDurationSec
      )
    }
    let effective = resolveEffectiveDuration(raw)
    if abs(effective - knownDuration) > 0.05 {
      knownDuration = effective
      onMetadata?(effective)
    }
  }

  private func handleReadyToPlay(item: AVPlayerItem, gen: Int) {
    if !readyEmitted {
      readyEmitted = true
      onState?("ready")
    }
    applyItemDuration(item)
    updateBufferedFraction(item)
    if pendingSeekSec > 0 {
      let target = pendingSeekSec
      pendingSeekSec = 0
      let time = CMTime(seconds: target, preferredTimescale: 600)
      item.seek(to: time, toleranceBefore: .zero, toleranceAfter: .zero) { [weak self] _ in
        DispatchQueue.main.async { [weak self] in
          guard let self = self, gen == self.generation else { return }
          if self.wantsPlay {
            self.startPlayback()
          }
        }
      }
      return
    }
    if wantsPlay {
      startPlayback()
    }
  }

  private func startPlayback() {
    player.volume = desiredVolume
    player.defaultRate = desiredRate
    if player.rate != desiredRate {
      player.rate = desiredRate
    }
  }

  private func updateBufferedFraction(_ item: AVPlayerItem) {
    guard knownDuration > 0,
          let first = item.loadedTimeRanges.first?.timeRangeValue
    else { return }
    let end = CMTimeGetSeconds(CMTimeRangeGetEnd(first))
    if end.isFinite && end >= 0 {
      lastBufferedFraction = min(1.0, max(0.0, end / knownDuration))
    }
  }

  private func formatItemError(_ item: AVPlayerItem) -> String {
    if let err = item.error as NSError? {
      let comment = item.errorLog()?.events.last?.errorComment
      if let comment = comment, !comment.isEmpty {
        return "\(err.localizedDescription) (\(err.domain) \(err.code)): \(comment)"
      }
      return "\(err.localizedDescription) (\(err.domain) \(err.code))"
    }
    if let comment = item.errorLog()?.events.last?.errorComment, !comment.isEmpty {
      return comment
    }
    return "AVPlayerItem failed to load stream"
  }

  private func emitErrorOnce(gen: Int, code: Int, message: String) {
    guard gen == generation, !failedEmitted else { return }
    failedEmitted = true
    wantsPlay = false
    playingEmitted = false
    onError?(code, message)
  }
}
