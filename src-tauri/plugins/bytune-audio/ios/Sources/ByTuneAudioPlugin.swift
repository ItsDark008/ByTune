import AVFoundation
import AVKit
import AudioToolbox
import Foundation
import MediaPlayer
import SwiftRs
import Tauri
import UIKit

// MARK: - Decodable Args

private struct LoadDeckArgs: Decodable {
  let deck: Int
  let url: String
}

private struct DeckArgs: Decodable {
  let deck: Int
}

private struct SeekDeckArgs: Decodable {
  let deck: Int
  let position: Double
}

private struct SetDeckVolumeArgs: Decodable {
  let deck: Int
  let volume: Double
}

private struct SetDeckRateArgs: Decodable {
  let deck: Int
  let rate: Double
}

private struct SetEqArgs: Decodable {
  let enabled: Bool
  let gains: [Double]
  let headroomDb: Double
  let autoHeadroom: Bool
}

private struct SetHeadroomArgs: Decodable {
  let headroomDb: Double
}

private struct NowPlayingMetaArgs: Decodable {
  let title: String
  let artist: String
  let album: String
  let thumb: String
  let duration: Double
  let position: Double
  let rate: Double
  let playing: Bool
}

private struct SetNowPlayingArgs: Decodable {
  let meta: NowPlayingMetaArgs?
}

private struct PreArmPayloadArgs: Decodable {
  let deck: Int
  let url: String
  let trackId: String
  let title: String
  let artist: String
  let album: String
  let thumb: String
  let duration: Double
  let lufs: Double?
  let seekSec: Double?
}

private struct PreArmArgs: Decodable {
  let next: PreArmPayloadArgs?
}

private struct QueueWindowItemArgs: Decodable {
  let id: String
  let title: String
  let artist: String
  let album: String?
  let thumb: String?
  let duration: Double
  let url: String
}

private struct SetQueueWindowArgs: Decodable {
  let items: [QueueWindowItemArgs]
  let currentIndex: Int
}

// MARK: - Encodable Event Envelopes (uses Plugin.trigger<T: Encodable>)

private struct NativeEventEnvelope<P: Encodable>: Encodable {
  let event: String
  let payload: P
}

private struct TimeUpdateEvent: Encodable {
  let deck: Int
  let currentTime: Double
  let duration: Double
  let bufferedFraction: Double
}

private struct DeckStateEvent: Encodable {
  let deck: Int
  let state: String
}

private struct DeckErrorEvent: Encodable {
  let deck: Int
  let code: Int
  let message: String
}

private struct RemoteCommandEvent: Encodable {
  let action: String
  let seekTime: Double?
}

private struct InterruptionEvent: Encodable {
  let phase: String
  let shouldResume: Bool
}

private struct BackgroundAdvancedEvent: Encodable {
  let trackId: String
  let index: Int?
  let deck: Int
}

private struct EmptyPayload: Encodable {}

// MARK: - Plugin

private let eqFrequencies: [Float] = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000]

public final class ByTuneAudioPlugin: Plugin {
  private let engine = AVAudioEngine()
  private let canonicalFormat = AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 2)!

  private let deckPlayers = [AVAudioPlayerNode(), AVAudioPlayerNode()]
  private let deckTimePitch = [AVAudioUnitTimePitch(), AVAudioUnitTimePitch()]
  private let deckMixers = [AVAudioMixerNode(), AVAudioMixerNode()]

  private let preEqMixer = AVAudioMixerNode()
  private let eqNode = AVAudioUnitEQ(numberOfBands: 10)
  private let headroomMixer = AVAudioMixerNode()
  private let limiterEffect = AVAudioUnitEffect(
    audioComponentDescription: AudioComponentDescription(
      componentType: kAudioUnitType_Effect,
      componentSubType: kAudioUnitSubType_DynamicsProcessor,
      componentManufacturer: kAudioUnitManufacturer_Apple,
      componentFlags: 0,
      componentFlagsMask: 0
    )
  )

  private var avDecks: [AVPlayerDeck] = []
  private var decoders: [AudioStreamDecoder] = []
  private var deckUsesAVPlayer: [Bool] = [true, true]
  private var deckVolumes: [Float] = [1.0, 0.0]
  private var deckRates: [Float] = [1.0, 1.0]
  /// PCM decks asked to play (an AVPlayer deck knows by itself).
  private var pcmWantsPlay = [false, false]
  private var activeDeckIndex = 0
  private var preArmedNext: PreArmPayloadArgs?
  private var queueWindow: [QueueWindowItemArgs] = []
  private var queueWindowIndex = 0
  private var cachedArtworkURL: String?
  private var cachedArtwork: MPMediaItemArtwork?
  private var progressTimer: Timer?
  private var engineReady = false

  public override init() {
    super.init()
    configureAudioSession()
    configureGraph()
    configureDecoders()
    configureRemoteCommands()
    configureObservers()
    startProgressTimer()
  }

  deinit {
    progressTimer?.invalidate()
    NotificationCenter.default.removeObserver(self)
    engine.stop()
  }

  // MARK: - Audio Graph Setup

  private func configureAudioSession() {
    let session = AVAudioSession.sharedInstance()
    do {
      try session.setCategory(.playback, mode: .default, options: [])
      try session.setActive(true)
    } catch {
      NSLog("[bytune-audio] AVAudioSession setup failed: \(error.localizedDescription)")
    }
  }

  private func configureGraph() {
    for i in 0..<2 {
      engine.attach(deckPlayers[i])
      engine.attach(deckTimePitch[i])
      engine.attach(deckMixers[i])
    }
    engine.attach(preEqMixer)
    engine.attach(eqNode)
    engine.attach(headroomMixer)
    engine.attach(limiterEffect)

    // Configure 10-band EQ (32Hz lowShelf, 64..8kHz parametric, 16kHz highShelf).
    for (idx, freq) in eqFrequencies.enumerated() {
      let band = eqNode.bands[idx]
      band.frequency = freq
      band.gain = 0
      band.bypass = false
      if idx == 0 {
        band.filterType = .lowShelf
      } else if idx == eqFrequencies.count - 1 {
        band.filterType = .highShelf
      } else {
        band.filterType = .parametric
        band.bandwidth = 1.0
      }
    }
    eqNode.bypass = true

    // Configure dynamics processor as a clean safety limiter (iOS has no AVAudioUnitDynamicsCompressor class).
    let unit = limiterEffect.audioUnit
    AudioUnitSetParameter(unit, kDynamicsProcessorParam_Threshold, kAudioUnitScope_Global, 0, -1.0, 0)
    AudioUnitSetParameter(unit, kDynamicsProcessorParam_HeadRoom, kAudioUnitScope_Global, 0, 2.0, 0)
    AudioUnitSetParameter(unit, kDynamicsProcessorParam_AttackTime, kAudioUnitScope_Global, 0, 0.002, 0)
    AudioUnitSetParameter(unit, kDynamicsProcessorParam_ReleaseTime, kAudioUnitScope_Global, 0, 0.08, 0)

    // Dual-deck graph: player -> timePitch -> deckMixer -> preEqMixer -> eqNode -> headroomMixer -> limiterEffect -> mainMixerNode
    // Summing both decks through preEqMixer is required because AVAudioUnitEQ has a single input bus.
    for i in 0..<2 {
      engine.connect(deckPlayers[i], to: deckTimePitch[i], format: canonicalFormat)
      engine.connect(deckTimePitch[i], to: deckMixers[i], format: canonicalFormat)
      engine.connect(deckMixers[i], to: preEqMixer, format: canonicalFormat)
    }
    engine.connect(preEqMixer, to: eqNode, format: canonicalFormat)
    engine.connect(eqNode, to: headroomMixer, format: canonicalFormat)
    engine.connect(headroomMixer, to: limiterEffect, format: canonicalFormat)
    engine.connect(limiterEffect, to: engine.mainMixerNode, format: canonicalFormat)

    deckMixers[0].outputVolume = 1.0
    deckMixers[1].outputVolume = 0.0
    headroomMixer.outputVolume = 1.0

    startEngineIfNeeded()
  }

  private func startEngineIfNeeded() {
    guard !engine.isRunning else {
      engineReady = true
      return
    }
    do {
      engine.prepare()
      try engine.start()
      engineReady = true
    } catch {
      engineReady = false
      NSLog("[bytune-audio] AVAudioEngine start failed: \(error.localizedDescription)")
    }
  }

  private func configureDecoders() {
    avDecks = (0..<2).map { deckIdx in
      let av = AVPlayerDeck(deckId: deckIdx)
      av.setVolume(deckVolumes[deckIdx])
      av.setRate(deckRates[deckIdx])
      av.onState = { [weak self] state in
        guard let self = self, self.deckUsesAVPlayer[deckIdx] else { return }
        if state == "playing" { self.syncNowPlayingState(from: deckIdx) }
        self.emit("bytune-audio://state", DeckStateEvent(deck: deckIdx, state: state))
      }
      av.onError = { [weak self] code, message in
        guard let self = self, self.deckUsesAVPlayer[deckIdx] else { return }
        self.syncNowPlayingState(from: deckIdx)
        self.emit("bytune-audio://error", DeckErrorEvent(deck: deckIdx, code: code, message: message))
      }
      av.onEnded = { [weak self] in
        guard let self = self, self.deckUsesAVPlayer[deckIdx] else { return }
        self.handleDeckEnded(deckIdx)
      }
      av.onMetadata = { [weak self] duration in
        guard let self = self, self.deckUsesAVPlayer[deckIdx] else { return }
        self.emit(
          "bytune-audio://timeupdate",
          TimeUpdateEvent(
            deck: deckIdx,
            currentTime: av.currentPosition(),
            duration: duration,
            bufferedFraction: av.bufferedFraction()
          )
        )
      }
      return av
    }

    decoders = (0..<2).map { deckIdx in
      let dec = AudioStreamDecoder(deckId: deckIdx, playerNode: deckPlayers[deckIdx], canonicalFormat: canonicalFormat)
      dec.onState = { [weak self] state in
        DispatchQueue.main.async { [weak self] in
          guard let self = self, !self.deckUsesAVPlayer[deckIdx] else { return }
          self.emit("bytune-audio://state", DeckStateEvent(deck: deckIdx, state: state))
        }
      }
      dec.onError = { [weak self] code, message in
        DispatchQueue.main.async { [weak self] in
          guard let self = self, !self.deckUsesAVPlayer[deckIdx] else { return }
          self.pcmWantsPlay[deckIdx] = false
          self.syncNowPlayingState(from: deckIdx)
          self.emit("bytune-audio://error", DeckErrorEvent(deck: deckIdx, code: code, message: message))
        }
      }
      dec.onEnded = { [weak self] in
        DispatchQueue.main.async { [weak self] in
          guard let self = self, !self.deckUsesAVPlayer[deckIdx] else { return }
          self.handleDeckEnded(deckIdx)
        }
      }
      dec.onMetadata = { [weak self] duration in
        DispatchQueue.main.async { [weak self] in
          guard let self = self, !self.deckUsesAVPlayer[deckIdx] else { return }
          let decRef = self.decoders[deckIdx]
          self.emit(
            "bytune-audio://timeupdate",
            TimeUpdateEvent(
              deck: deckIdx,
              currentTime: decRef.currentPosition(),
              duration: duration,
              bufferedFraction: decRef.bufferedFraction()
            )
          )
        }
      }
      return dec
    }
  }

  private func loadDeckInternal(_ idx: Int, urlString: String, startAt seekSec: Double = 0) {
    let useAV = !urlString.contains("pcm=1")
    deckUsesAVPlayer[idx] = useAV
    pcmWantsPlay[idx] = false
    if useAV {
      decoders[idx].clear()
      deckMixers[idx].outputVolume = 0.0
      avDecks[idx].setVolume(deckVolumes[idx])
      avDecks[idx].setRate(deckRates[idx])
      avDecks[idx].load(urlString: urlString, startAt: seekSec)
    } else {
      avDecks[idx].clear()
      deckMixers[idx].outputVolume = deckVolumes[idx]
      deckTimePitch[idx].rate = deckRates[idx]
      deckTimePitch[idx].pitch = 0
      startEngineIfNeeded()
      decoders[idx].load(urlString: urlString, startAt: seekSec)
    }
  }

  private func playDeckInternal(_ idx: Int) {
    configureAudioSession()
    if deckUsesAVPlayer[idx] {
      avDecks[idx].setVolume(deckVolumes[idx])
      avDecks[idx].setRate(deckRates[idx])
      avDecks[idx].play()
    } else {
      startEngineIfNeeded()
      pcmWantsPlay[idx] = true
      decoders[idx].play()
    }
    syncNowPlayingState(from: idx)
  }

  private func deckWantsPlay(_ idx: Int) -> Bool {
    return deckUsesAVPlayer[idx] ? avDecks[idx].wantsPlay : pcmWantsPlay[idx]
  }

  /// Makes the system's controls (Lock Screen, Home Screen, Control Center) show what the decks really
  /// do. Swift can't leave this to the web view: iOS may have suspended it when a call, an unplugged
  /// headset or the end of the queue stops the music, and the controls would go on showing it playing.
  private func syncNowPlayingState(from idx: Int) {
    let center = MPNowPlayingInfoCenter.default()
    guard var info = center.nowPlayingInfo else { return }
    let playing = [idx, 1 - idx].first(where: { deckWantsPlay($0) })
    let deck = playing ?? idx
    info[MPNowPlayingInfoPropertyPlaybackRate] = playing == nil ? 0.0 : Double(deckRates[deck])
    info[MPNowPlayingInfoPropertyElapsedPlaybackTime] =
      deckUsesAVPlayer[deck] ? avDecks[deck].currentPosition() : decoders[deck].currentPosition()
    center.nowPlayingInfo = info
  }

  private func pauseDeckInternal(_ idx: Int) {
    // Pausing an idle deck says nothing about the song shown.
    let wasPlaying = deckWantsPlay(idx)
    pcmWantsPlay[idx] = false
    if deckUsesAVPlayer[idx] {
      avDecks[idx].pause()
    } else {
      decoders[idx].pause()
    }
    if wasPlaying { syncNowPlayingState(from: idx) }
  }

  private func clearDeckInternal(_ idx: Int) {
    pcmWantsPlay[idx] = false
    avDecks[idx].clear()
    decoders[idx].clear()
  }

  private func applyDeckVolume(_ idx: Int, volume: Float) {
    let clamped = min(1.0, max(0.0, volume))
    deckVolumes[idx] = clamped
    avDecks[idx].setVolume(clamped)
    deckMixers[idx].outputVolume = deckUsesAVPlayer[idx] ? 0.0 : clamped
  }

  private func applyDeckRate(_ idx: Int, rate: Float) {
    let clamped = min(2.0, max(0.5, rate))
    deckRates[idx] = clamped
    avDecks[idx].setRate(clamped)
    deckTimePitch[idx].rate = clamped
    deckTimePitch[idx].pitch = 0
  }

  private func handleDeckEnded(_ deckIdx: Int) {
    pcmWantsPlay[deckIdx] = false
    // Locked-screen autonomous queue advance: if WKWebView is sleeping after 2-3 tracks,
    // promote the pre-armed next deck or next item in queueWindow directly inside Swift.
    if deckIdx == activeDeckIndex {
      if let next = preArmedNext {
        let targetDeck = max(0, min(1, next.deck))
        activeDeckIndex = targetDeck
        preArmedNext = nil
        applyDeckVolume(targetDeck, volume: 1.0)
        applyDeckVolume(targetDeck == 0 ? 1 : 0, volume: 0.0)
        playDeckInternal(targetDeck)
        updateNowPlayingInfo(
          title: next.title,
          artist: next.artist,
          album: next.album,
          thumb: next.thumb,
          duration: next.duration,
          position: next.seekSec ?? 0,
          rate: Double(deckRates[targetDeck]),
          playing: true
        )
        let matchedIdx = queueWindow.firstIndex(where: { $0.id == next.trackId })
        if let mi = matchedIdx {
          queueWindowIndex = mi
          preArmFromWindow(after: mi, deck: targetDeck == 0 ? 1 : 0)
        }
        emit(
          "bytune-audio://background-advanced",
          BackgroundAdvancedEvent(trackId: next.trackId, index: matchedIdx, deck: targetDeck)
        )
        return
      }
      let nextIdx = queueWindowIndex + 1
      if nextIdx >= 0 && nextIdx < queueWindow.count {
        let item = queueWindow[nextIdx]
        queueWindowIndex = nextIdx
        let targetDeck = activeDeckIndex == 0 ? 1 : 0
        activeDeckIndex = targetDeck
        applyDeckVolume(targetDeck, volume: 1.0)
        applyDeckVolume(targetDeck == 0 ? 1 : 0, volume: 0.0)
        loadDeckInternal(targetDeck, urlString: item.url, startAt: 0)
        playDeckInternal(targetDeck)
        updateNowPlayingInfo(
          title: item.title,
          artist: item.artist,
          album: item.album ?? "ByTune",
          thumb: item.thumb ?? "",
          duration: item.duration,
          position: 0,
          rate: Double(deckRates[targetDeck]),
          playing: true
        )
        preArmFromWindow(after: nextIdx, deck: targetDeck == 0 ? 1 : 0)
        emit(
          "bytune-audio://background-advanced",
          BackgroundAdvancedEvent(trackId: item.id, index: nextIdx, deck: targetDeck)
        )
        return
      }
    }
    syncNowPlayingState(from: deckIdx)
    emit("bytune-audio://state", DeckStateEvent(deck: deckIdx, state: "ended"))
  }

  private func urlWithDurationHint(_ urlString: String, duration: Double) -> String {
    guard duration.isFinite && duration > 0, !urlString.contains("dur=") else {
      return urlString
    }
    let sep = urlString.contains("?") ? "&" : "?"
    return "\(urlString)\(sep)dur=\(String(format: "%.1f", duration))"
  }

  private func preArmFromWindow(after idx: Int, deck: Int) {
    let nextIdx = idx + 1
    guard nextIdx >= 0 && nextIdx < queueWindow.count else { return }
    let item = queueWindow[nextIdx]
    let hintedUrl = urlWithDurationHint(item.url, duration: item.duration)
    preArmedNext = PreArmPayloadArgs(
      deck: deck,
      url: hintedUrl,
      trackId: item.id,
      title: item.title,
      artist: item.artist,
      album: item.album ?? "ByTune",
      thumb: item.thumb ?? "",
      duration: item.duration,
      lufs: nil,
      seekSec: 0
    )
    loadDeckInternal(deck, urlString: hintedUrl, startAt: 0)
  }

  // MARK: - Remote Commands & Session Observers

  private func configureRemoteCommands() {
    let rc = MPRemoteCommandCenter.shared()
    rc.playCommand.isEnabled = true
    rc.playCommand.addTarget { [weak self] _ in
      self?.emit("bytune-audio://remote-command", RemoteCommandEvent(action: "play", seekTime: nil))
      return .success
    }
    rc.pauseCommand.isEnabled = true
    rc.pauseCommand.addTarget { [weak self] _ in
      self?.emit("bytune-audio://remote-command", RemoteCommandEvent(action: "pause", seekTime: nil))
      return .success
    }
    rc.togglePlayPauseCommand.isEnabled = true
    rc.togglePlayPauseCommand.addTarget { [weak self] _ in
      self?.emit("bytune-audio://remote-command", RemoteCommandEvent(action: "toggle", seekTime: nil))
      return .success
    }
    rc.nextTrackCommand.isEnabled = true
    rc.nextTrackCommand.addTarget { [weak self] _ in
      self?.emit("bytune-audio://remote-command", RemoteCommandEvent(action: "next", seekTime: nil))
      return .success
    }
    rc.previousTrackCommand.isEnabled = true
    rc.previousTrackCommand.addTarget { [weak self] _ in
      self?.emit("bytune-audio://remote-command", RemoteCommandEvent(action: "previous", seekTime: nil))
      return .success
    }
    rc.changePlaybackPositionCommand.isEnabled = true
    rc.changePlaybackPositionCommand.addTarget { [weak self] event in
      guard let posEvent = event as? MPChangePlaybackPositionCommandEvent else {
        return .commandFailed
      }
      self?.emit("bytune-audio://remote-command", RemoteCommandEvent(action: "seek", seekTime: posEvent.positionTime))
      return .success
    }
  }

  private func configureObservers() {
    let nc = NotificationCenter.default
    nc.addObserver(
      self,
      selector: #selector(handleRouteChange(_:)),
      name: AVAudioSession.routeChangeNotification,
      object: nil
    )
    nc.addObserver(
      self,
      selector: #selector(handleInterruption(_:)),
      name: AVAudioSession.interruptionNotification,
      object: nil
    )
    nc.addObserver(
      self,
      selector: #selector(handleEngineConfigChange(_:)),
      name: .AVAudioEngineConfigurationChange,
      object: engine
    )
  }

  @objc private func handleRouteChange(_ note: Notification) {
    guard let reasonRaw = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
          let reason = AVAudioSession.RouteChangeReason(rawValue: reasonRaw)
    else { return }
    if reason == .oldDeviceUnavailable {
      DispatchQueue.main.async { [weak self] in
        guard let self = self else { return }
        self.pauseDeckInternal(0)
        self.pauseDeckInternal(1)
        self.emit("bytune-audio://route-unplug", EmptyPayload())
      }
    }
  }

  @objc private func handleInterruption(_ note: Notification) {
    guard let typeRaw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
          let type = AVAudioSession.InterruptionType(rawValue: typeRaw)
    else { return }
    switch type {
    case .began:
      DispatchQueue.main.async { [weak self] in
        guard let self = self else { return }
        self.pauseDeckInternal(0)
        self.pauseDeckInternal(1)
        self.emit("bytune-audio://interruption", InterruptionEvent(phase: "began", shouldResume: false))
      }
    case .ended:
      let optsRaw = note.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0
      let opts = AVAudioSession.InterruptionOptions(rawValue: optsRaw)
      let shouldResume = opts.contains(.shouldResume)
      DispatchQueue.main.async { [weak self] in
        guard let self = self else { return }
        if shouldResume {
          self.configureAudioSession()
          self.startEngineIfNeeded()
        }
        self.emit("bytune-audio://interruption", InterruptionEvent(phase: "ended", shouldResume: shouldResume))
      }
    @unknown default:
      break
    }
  }

  @objc private func handleEngineConfigChange(_ note: Notification) {
    DispatchQueue.main.async { [weak self] in
      self?.startEngineIfNeeded()
    }
  }

  private func startProgressTimer() {
    DispatchQueue.main.async { [weak self] in
      self?.progressTimer?.invalidate()
      self?.progressTimer = Timer.scheduledTimer(withTimeInterval: 0.25, repeats: true) { [weak self] _ in
        guard let self = self else { return }
        let idx = self.activeDeckIndex
        if self.deckUsesAVPlayer[idx] {
          let av = self.avDecks[idx]
          av.checkSyntheticEndIfNeeded()
          guard av.isPlaying() else { return }
          self.emit(
            "bytune-audio://timeupdate",
            TimeUpdateEvent(
              deck: idx,
              currentTime: av.currentPosition(),
              duration: av.durationSeconds(),
              bufferedFraction: av.bufferedFraction()
            )
          )
        } else {
          guard self.engineReady, self.deckPlayers[idx].isPlaying else { return }
          let dec = self.decoders[idx]
          self.emit(
            "bytune-audio://timeupdate",
            TimeUpdateEvent(
              deck: idx,
              currentTime: dec.currentPosition(),
              duration: dec.durationSeconds(),
              bufferedFraction: dec.bufferedFraction()
            )
          )
        }
      }
    }
  }

  private func emit<P: Encodable>(_ eventName: String, _ payload: P) {
    try? self.trigger("bytune-event", data: NativeEventEnvelope(event: eventName, payload: payload))
  }

  private func updateNowPlayingInfo(
    title: String,
    artist: String,
    album: String,
    thumb: String,
    duration: Double,
    position: Double,
    rate: Double,
    playing: Bool
  ) {
    var info: [String: Any] = [
      MPMediaItemPropertyTitle: title,
      MPMediaItemPropertyArtist: artist,
      MPMediaItemPropertyAlbumTitle: album,
      MPNowPlayingInfoPropertyElapsedPlaybackTime: max(0, position),
      MPNowPlayingInfoPropertyPlaybackRate: playing ? rate : 0.0,
    ]
    if duration > 0 && duration.isFinite {
      info[MPMediaItemPropertyPlaybackDuration] = duration
    }
    if thumb == cachedArtworkURL, let artwork = cachedArtwork {
      info[MPMediaItemPropertyArtwork] = artwork
    }
    MPNowPlayingInfoCenter.default().nowPlayingInfo = info

    guard !thumb.isEmpty, thumb != cachedArtworkURL, let artUrl = URL(string: thumb) else { return }
    cachedArtworkURL = thumb
    URLSession.shared.dataTask(with: artUrl) { [weak self] data, _, _ in
      guard let self = self, let data = data, let image = UIImage(data: data) else { return }
      let artwork = MPMediaItemArtwork(boundsSize: image.size) { _ in image }
      DispatchQueue.main.async {
        guard self.cachedArtworkURL == thumb else { return }
        self.cachedArtwork = artwork
        var current = MPNowPlayingInfoCenter.default().nowPlayingInfo ?? info
        current[MPMediaItemPropertyArtwork] = artwork
        MPNowPlayingInfoCenter.default().nowPlayingInfo = current
      }
    }.resume()
  }

  private func clampDeck(_ d: Int) -> Int {
    return d == 1 ? 1 : 0
  }

  // MARK: - Tauri Commands (serialized FIFO on MainActor/main queue; Rust uses run_mobile_plugin_async)

  @objc public func loadDeck(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(LoadDeckArgs.self)
    DispatchQueue.main.async { [weak self] in
      guard let self = self else {
        invoke.resolve()
        return
      }
      let idx = self.clampDeck(args.deck)
      self.activeDeckIndex = idx
      self.loadDeckInternal(idx, urlString: args.url)
      invoke.resolve()
    }
  }

  @objc public func playDeck(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(DeckArgs.self)
    DispatchQueue.main.async { [weak self] in
      guard let self = self else {
        invoke.resolve()
        return
      }
      let idx = self.clampDeck(args.deck)
      self.playDeckInternal(idx)
      invoke.resolve()
    }
  }

  @objc public func pauseDeck(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(DeckArgs.self)
    DispatchQueue.main.async { [weak self] in
      self?.pauseDeckInternal(self?.clampDeck(args.deck) ?? 0)
      invoke.resolve()
    }
  }

  @objc public func seekDeck(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(SeekDeckArgs.self)
    DispatchQueue.main.async { [weak self] in
      guard let self = self else {
        invoke.resolve()
        return
      }
      let idx = self.clampDeck(args.deck)
      if self.deckUsesAVPlayer[idx] {
        self.avDecks[idx].seek(to: args.position)
      } else {
        self.decoders[idx].seek(to: args.position)
      }
      invoke.resolve()
    }
  }

  @objc public func setDeckVolume(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(SetDeckVolumeArgs.self)
    DispatchQueue.main.async { [weak self] in
      guard let self = self else {
        invoke.resolve()
        return
      }
      self.applyDeckVolume(self.clampDeck(args.deck), volume: Float(args.volume))
      invoke.resolve()
    }
  }

  @objc public func setDeckRate(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(SetDeckRateArgs.self)
    DispatchQueue.main.async { [weak self] in
      guard let self = self else {
        invoke.resolve()
        return
      }
      self.applyDeckRate(self.clampDeck(args.deck), rate: Float(args.rate))
      invoke.resolve()
    }
  }

  @objc public func clearDeck(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(DeckArgs.self)
    DispatchQueue.main.async { [weak self] in
      guard let self = self else {
        invoke.resolve()
        return
      }
      self.clearDeckInternal(self.clampDeck(args.deck))
      invoke.resolve()
    }
  }

  @objc public func setEq(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(SetEqArgs.self)
    DispatchQueue.main.async { [weak self] in
      guard let self = self else {
        invoke.resolve()
        return
      }
      self.eqNode.bypass = !args.enabled
      for idx in 0..<self.eqNode.bands.count {
        let g = idx < args.gains.count ? Float(args.gains[idx]) : 0
        self.eqNode.bands[idx].gain = max(-12.0, min(12.0, args.enabled ? g : 0))
      }
      let db = args.autoHeadroom ? max(0.0, args.headroomDb) : 0.0
      self.headroomMixer.outputVolume = Float(pow(10.0, -db / 20.0))
      invoke.resolve()
    }
  }

  @objc public func setHeadroom(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(SetHeadroomArgs.self)
    DispatchQueue.main.async { [weak self] in
      guard let self = self else {
        invoke.resolve()
        return
      }
      let db = max(0.0, args.headroomDb)
      self.headroomMixer.outputVolume = Float(pow(10.0, -db / 20.0))
      invoke.resolve()
    }
  }

  @objc public func setNowPlaying(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(SetNowPlayingArgs.self)
    DispatchQueue.main.async { [weak self] in
      guard let self = self else {
        invoke.resolve()
        return
      }
      if let m = args.meta {
        self.updateNowPlayingInfo(
          title: m.title,
          artist: m.artist,
          album: m.album,
          thumb: m.thumb,
          duration: m.duration,
          position: m.position,
          rate: m.rate,
          // The web view's word can be late: never "playing" with both decks stopped.
          // A song about to start is shown playing by playDeckInternal.
          playing: m.playing && (self.deckWantsPlay(0) || self.deckWantsPlay(1))
        )
      } else {
        self.cachedArtworkURL = nil
        self.cachedArtwork = nil
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
      }
      invoke.resolve()
    }
  }

  @objc public func preArmNext(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(PreArmArgs.self)
    DispatchQueue.main.async { [weak self] in
      guard let self = self else {
        invoke.resolve()
        return
      }
      self.preArmedNext = args.next
      if let next = args.next {
        let idx = self.clampDeck(next.deck)
        let hintedUrl = self.urlWithDurationHint(next.url, duration: next.duration)
        self.loadDeckInternal(idx, urlString: hintedUrl, startAt: next.seekSec ?? 0)
      }
      invoke.resolve()
    }
  }

  @objc public func setQueueWindow(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(SetQueueWindowArgs.self)
    DispatchQueue.main.async { [weak self] in
      guard let self = self else {
        invoke.resolve()
        return
      }
      self.queueWindow = args.items
      self.queueWindowIndex = max(0, min(args.currentIndex, max(0, args.items.count - 1)))
      invoke.resolve()
    }
  }

  @objc public func openRoutePicker(_ invoke: Invoke) {
    DispatchQueue.main.async { [weak self] in
      guard let self = self else {
        invoke.resolve()
        return
      }
      let picker = AVRoutePickerView(frame: .zero)
      picker.prioritizesVideoDevices = false
      if let rootView = self.manager.viewController?.view {
        picker.alpha = 0.01
        rootView.addSubview(picker)
        for subview in picker.subviews {
          if let button = subview as? UIButton {
            button.sendActions(for: .touchUpInside)
            break
          }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
          picker.removeFromSuperview()
        }
      }
      invoke.resolve()
    }
  }
}

@_cdecl("init_plugin_bytune_audio")
public func initPlugin() -> Plugin {
  return ByTuneAudioPlugin()
}
