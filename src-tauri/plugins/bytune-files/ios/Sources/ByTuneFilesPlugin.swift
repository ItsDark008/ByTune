import Foundation
import Photos
import Security
import SwiftRs
import Tauri
import UIKit
import UniformTypeIdentifiers

private struct KeychainKeyArgs: Decodable {
  let key: String
}

private struct KeychainSetArgs: Decodable {
  let key: String
  let value: String
}

private struct ShareTextArgs: Decodable {
  let text: String
  let title: String?
}

private struct ImageArgs: Decodable {
  let pngBase64: String
  let name: String?
}

private struct HapticArgs: Decodable {
  let style: String
}

private let keychainService = "com.bytune.app"
private let bookmarksDefaultsKey = "bytune.securityBookmarks"

private final class DocumentPickerDelegateProxy: NSObject, UIDocumentPickerDelegate {
  private let completion: ([URL]?) -> Void

  init(completion: @escaping ([URL]?) -> Void) {
    self.completion = completion
  }

  func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
    completion(urls)
  }

  func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
    completion(nil)
  }
}

public final class ByTuneFilesPlugin: Plugin {
  private var activePickerDelegate: DocumentPickerDelegateProxy?
  private var activeScopedURLs: [URL] = []

  deinit {
    for url in activeScopedURLs {
      url.stopAccessingSecurityScopedResource()
    }
  }

  // MARK: - Document Picker & Security-Scoped Bookmarks

  @objc public func pickFolder(_ invoke: Invoke) {
    presentPicker(invoke, types: [UTType.folder], multiple: false) { urls in
      guard let url = urls?.first else {
        invoke.resolve(["path": NSNull(), "cancelled": true])
        return
      }
      self.persistBookmark(for: url)
      invoke.resolve(["path": url.path, "cancelled": false])
    }
  }

  @objc public func pickAudioFiles(_ invoke: Invoke) {
    let types: [UTType] = [UTType.audio, UTType.mp3, UTType.mpeg4Audio, UTType.wav]
    presentPicker(invoke, types: types, multiple: true) { urls in
      guard let urls = urls, !urls.isEmpty else {
        invoke.resolve(["paths": [String](), "cancelled": true])
        return
      }
      var paths: [String] = []
      for url in urls {
        self.persistBookmark(for: url)
        paths.append(url.path)
      }
      invoke.resolve(["paths": paths, "cancelled": false])
    }
  }

  @objc public func resolveBookmarks(_ invoke: Invoke) {
    let stored = UserDefaults.standard.array(forKey: bookmarksDefaultsKey) as? [Data] ?? []
    var activePaths: [String] = []
    var refreshed: [Data] = []
    for data in stored {
      var isStale = false
      if let url = try? URL(
        resolvingBookmarkData: data,
        options: .withoutUI,
        relativeTo: nil,
        bookmarkDataIsStale: &isStale
      ) {
        if url.startAccessingSecurityScopedResource() {
          activeScopedURLs.append(url)
        }
        activePaths.append(url.path)
        if isStale, let fresh = try? url.bookmarkData(
          options: .minimalBookmark,
          includingResourceValuesForKeys: nil,
          relativeTo: nil
        ) {
          refreshed.append(fresh)
        } else {
          refreshed.append(data)
        }
      }
    }
    UserDefaults.standard.set(refreshed, forKey: bookmarksDefaultsKey)
    invoke.resolve(["paths": activePaths])
  }

  private func presentPicker(
    _ invoke: Invoke,
    types: [UTType],
    multiple: Bool,
    completion: @escaping ([URL]?) -> Void
  ) {
    DispatchQueue.main.async { [weak self] in
      guard let self = self, let presenter = self.manager.viewController else {
        invoke.reject("No active view controller")
        return
      }
      let picker = UIDocumentPickerViewController(forOpeningContentTypes: types, asCopy: false)
      picker.allowsMultipleSelection = multiple
      let delegate = DocumentPickerDelegateProxy { [weak self] urls in
        self?.activePickerDelegate = nil
        completion(urls)
      }
      self.activePickerDelegate = delegate
      picker.delegate = delegate
      presenter.present(picker, animated: true)
    }
  }

  private func persistBookmark(for url: URL) {
    if url.startAccessingSecurityScopedResource() {
      activeScopedURLs.append(url)
    }
    guard let data = try? url.bookmarkData(
      options: .minimalBookmark,
      includingResourceValuesForKeys: nil,
      relativeTo: nil
    ) else { return }
    var existing = UserDefaults.standard.array(forKey: bookmarksDefaultsKey) as? [Data] ?? []
    if !existing.contains(data) {
      existing.append(data)
      UserDefaults.standard.set(existing, forKey: bookmarksDefaultsKey)
    }
  }

  // MARK: - Keychain (SecItem*)

  @objc public func keychainGet(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(KeychainKeyArgs.self)
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: keychainService,
      kSecAttrAccount as String: args.key,
      kSecReturnData as String: true,
      kSecMatchLimit as String: kSecMatchLimitOne,
    ]
    var item: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &item)
    if status == errSecSuccess, let data = item as? Data, let value = String(data: data, encoding: .utf8) {
      invoke.resolve(["value": value])
    } else if status == errSecItemNotFound {
      invoke.resolve(["value": NSNull()])
    } else {
      invoke.reject("Keychain read failed (\(status))")
    }
  }

  @objc public func keychainSet(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(KeychainSetArgs.self)
    let data = Data(args.value.utf8)
    let match: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: keychainService,
      kSecAttrAccount as String: args.key,
    ]
    let update: [String: Any] = [
      kSecValueData as String: data,
      kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
    ]
    var status = SecItemUpdate(match as CFDictionary, update as CFDictionary)
    if status == errSecItemNotFound {
      var add = match
      add[kSecValueData as String] = data
      add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
      status = SecItemAdd(add as CFDictionary, nil)
    }
    if status == errSecSuccess {
      invoke.resolve()
    } else {
      invoke.reject("Keychain write failed (\(status))")
    }
  }

  @objc public func keychainDelete(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(KeychainKeyArgs.self)
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: keychainService,
      kSecAttrAccount as String: args.key,
    ]
    let status = SecItemDelete(query as CFDictionary)
    if status == errSecSuccess || status == errSecItemNotFound {
      invoke.resolve()
    } else {
      invoke.reject("Keychain delete failed (\(status))")
    }
  }

  // MARK: - Share Sheet (iPad-safe Popover), Photos & Clipboard

  @objc public func shareText(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(ShareTextArgs.self)
    DispatchQueue.main.async { [weak self] in
      guard let presenter = self?.manager.viewController else {
        invoke.reject("No active view controller")
        return
      }
      var items: [Any] = [args.text]
      if let title = args.title, !title.isEmpty {
        items = [title, args.text]
      }
      let activity = UIActivityViewController(activityItems: items, applicationActivities: nil)
      if let pop = activity.popoverPresentationController {
        pop.sourceView = presenter.view
        pop.sourceRect = CGRect(x: presenter.view.bounds.midX, y: presenter.view.bounds.midY, width: 1, height: 1)
        pop.permittedArrowDirections = []
      }
      presenter.present(activity, animated: true)
      invoke.resolve()
    }
  }

  @objc public func shareImage(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(ImageArgs.self)
    guard let data = Data(base64Encoded: args.pngBase64), let image = UIImage(data: data) else {
      invoke.reject("Invalid image data")
      return
    }
    DispatchQueue.main.async { [weak self] in
      guard let presenter = self?.manager.viewController else {
        invoke.reject("No active view controller")
        return
      }
      let activity = UIActivityViewController(activityItems: [image], applicationActivities: nil)
      if let pop = activity.popoverPresentationController {
        pop.sourceView = presenter.view
        pop.sourceRect = CGRect(x: presenter.view.bounds.midX, y: presenter.view.bounds.midY, width: 1, height: 1)
        pop.permittedArrowDirections = []
      }
      presenter.present(activity, animated: true)
      invoke.resolve()
    }
  }

  @objc public func saveImageToPhotos(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(ImageArgs.self)
    var settled = false
    let finish: (Result<[String: Any], String>) -> Void = { outcome in
      guard !settled else { return }
      settled = true
      switch outcome {
      case .success(let payload):
        invoke.resolve(payload)
      case .failure(let message):
        invoke.reject(message)
      }
    }
    guard let data = Data(base64Encoded: args.pngBase64), let image = UIImage(data: data) else {
      finish(.failure("Invalid PNG image data"))
      return
    }
    PHPhotoLibrary.requestAuthorization(for: .addOnly) { status in
      guard status == .authorized || status == .limited else {
        finish(.success(["path": NSNull(), "cancelled": true]))
        return
      }
      PHPhotoLibrary.shared().performChanges({
        PHAssetChangeRequest.creationRequestForAsset(from: image)
      }) { success, error in
        if success {
          finish(.success(["path": "photos://saved", "cancelled": false]))
        } else {
          finish(.failure(error?.localizedDescription ?? "Failed to save image to Photos"))
        }
      }
    }
  }

  @objc public func copyImage(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(ImageArgs.self)
    guard let data = Data(base64Encoded: args.pngBase64), let image = UIImage(data: data) else {
      invoke.resolve(["ok": false])
      return
    }
    DispatchQueue.main.async {
      UIPasteboard.general.image = image
      invoke.resolve(["ok": true])
    }
  }

  // MARK: - Haptics

  @objc public func triggerHaptic(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(HapticArgs.self)
    DispatchQueue.main.async {
      switch args.style {
      case "light":
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
      case "medium":
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
      case "heavy":
        UIImpactFeedbackGenerator(style: .heavy).impactOccurred()
      case "selection":
        UISelectionFeedbackGenerator().selectionChanged()
      case "success":
        UINotificationFeedbackGenerator().notificationOccurred(.success)
      case "warning":
        UINotificationFeedbackGenerator().notificationOccurred(.warning)
      case "error":
        UINotificationFeedbackGenerator().notificationOccurred(.error)
      default:
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
      }
      invoke.resolve()
    }
  }
}

@_cdecl("init_plugin_bytune_files")
public func initPlugin() -> Plugin {
  return ByTuneFilesPlugin()
}
