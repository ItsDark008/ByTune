import AuthenticationServices
import Foundation
import SwiftRs
import Tauri
import UIKit
import WebKit

private struct OAuthAuthorizeArgs: Decodable {
  let url: String
  let callbackScheme: String
  let state: String
}

private struct MintPoTokenArgs: Decodable {
  let visitorData: String
}

private final class OAuthAnchorProvider: NSObject, ASWebAuthenticationPresentationContextProviding {
  weak var anchorWindow: UIWindow?

  init(window: UIWindow?) {
    self.anchorWindow = window
  }

  func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
    if let win = anchorWindow, win.windowScene != nil {
      return win
    }
    let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
    let preferredScene =
      scenes.first(where: { $0.activationState == .foregroundActive }) ?? scenes.first
    if let scene = preferredScene {
      if let key = scene.windows.first(where: { $0.isKeyWindow }) {
        return key
      }
      if let firstWin = scene.windows.first {
        return firstWin
      }
      return UIWindow(windowScene: scene)
    }
    return ASPresentationAnchor()
  }
}

private final class CookieLoginViewController: UIViewController, WKNavigationDelegate {
  private let startURL: URL
  private let targetCookieName: String
  private let targetDomainSubstring: String
  private let resultKey: String
  private let onFinish: (String?) -> Void
  private var webView: WKWebView!
  private var finished = false

  init(
    title: String,
    startURL: URL,
    cookieName: String,
    domainSubstring: String,
    resultKey: String,
    onFinish: @escaping (String?) -> Void
  ) {
    self.startURL = startURL
    self.targetCookieName = cookieName
    self.targetDomainSubstring = domainSubstring
    self.resultKey = resultKey
    self.onFinish = onFinish
    super.init(nibName: nil, bundle: nil)
    self.title = title
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .systemBackground
    navigationItem.leftBarButtonItem = UIBarButtonItem(
      barButtonSystemItem: .cancel,
      target: self,
      action: #selector(handleCancel)
    )

    let config = WKWebViewConfiguration()
    config.websiteDataStore = .nonPersistent()
    webView = WKWebView(frame: view.bounds, configuration: config)
    webView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    webView.navigationDelegate = self
    view.addSubview(webView)
    webView.load(URLRequest(url: startURL))
  }

  @objc private func handleCancel() {
    complete(with: nil)
  }

  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    checkCookies()
  }

  func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
    decisionHandler(.allow)
    checkCookies()
  }

  private func checkCookies() {
    guard !finished else { return }
    webView.configuration.websiteDataStore.httpCookieStore.getAllCookies { [weak self] cookies in
      guard let self = self, !self.finished else { return }
      if let hit = cookies.first(where: {
        $0.name == self.targetCookieName &&
        $0.domain.lowercased().contains(self.targetDomainSubstring) &&
        !$0.value.isEmpty
      }) {
        self.complete(with: hit.value)
      }
    }
  }

  private func complete(with value: String?) {
    guard !finished else { return }
    finished = true
    DispatchQueue.main.async { [weak self] in
      guard let self = self else { return }
      self.dismiss(animated: true) {
        self.onFinish(value)
      }
    }
  }
}

public final class ByTuneAuthPlugin: Plugin {
  private var authSession: ASWebAuthenticationSession?
  private var anchorProvider: OAuthAnchorProvider?
  private var poWebView: WKWebView?
  private var cachedPoToken: String?
  private var cachedVisitorData: String?

  // MARK: - Google OAuth PKCE via ASWebAuthenticationSession

  @objc public func oauthAuthorize(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(OAuthAuthorizeArgs.self)
    var settled = false
    let resolveOnce: ([String: String]) -> Void = { payload in
      guard !settled else { return }
      settled = true
      invoke.resolve(payload)
    }
    let rejectOnce: (String) -> Void = { message in
      guard !settled else { return }
      settled = true
      invoke.reject(message)
    }

    guard let authURL = URL(string: args.url) else {
      resolveOnce(["error": "invalid_url"])
      return
    }

    DispatchQueue.main.async { [weak self] in
      guard let self = self else {
        resolveOnce(["error": "deallocated"])
        return
      }
      self.authSession?.cancel()
      let anchor = OAuthAnchorProvider(window: self.manager.viewController?.view.window)
      self.anchorProvider = anchor

      let session = ASWebAuthenticationSession(
        url: authURL,
        callbackURLScheme: args.callbackScheme
      ) { [weak self] callbackURL, error in
        defer {
          self?.authSession = nil
          self?.anchorProvider = nil
        }
        if let err = error as? ASWebAuthenticationSessionError, err.code == .canceledLogin {
          resolveOnce(["error": "access_denied"])
          return
        }
        if let error = error {
          rejectOnce(error.localizedDescription)
          return
        }
        guard let url = callbackURL,
              let comps = URLComponents(url: url, resolvingAgainstBaseURL: false)
        else {
          resolveOnce(["error": "missing_callback"])
          return
        }
        let items = comps.queryItems ?? []
        if let oauthErr = items.first(where: { $0.name == "error" })?.value {
          resolveOnce(["error": oauthErr])
          return
        }
        let returnedState = items.first(where: { $0.name == "state" })?.value ?? ""
        if !args.state.isEmpty && returnedState != args.state {
          resolveOnce(["error": "state_mismatch"])
          return
        }
        let code = items.first(where: { $0.name == "code" })?.value ?? ""
        if code.isEmpty {
          resolveOnce(["error": "missing_code"])
          return
        }
        resolveOnce([
          "code": code,
          "redirect": "\(args.callbackScheme):/oauth2redirect"
        ])
      }
      session.presentationContextProvider = anchor
      session.prefersEphemeralWebBrowserSession = false
      self.authSession = session
      if !session.start() {
        self.authSession = nil
        self.anchorProvider = nil
        resolveOnce(["error": "session_start_failed"])
      }
    }
  }

  @objc public func oauthCancel(_ invoke: Invoke) {
    DispatchQueue.main.async { [weak self] in
      self?.authSession?.cancel()
      self?.authSession = nil
      self?.anchorProvider = nil
      invoke.resolve()
    }
  }

  // MARK: - Offscreen WKWebView PO-Token Minter

  @objc public func mintPoToken(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(MintPoTokenArgs.self)
    if let cached = cachedPoToken, cachedVisitorData == args.visitorData {
      invoke.resolve(["token": cached])
      return
    }

    DispatchQueue.main.async { [weak self] in
      guard let self = self else {
        invoke.resolve(["token": NSNull()])
        return
      }
      if self.poWebView == nil {
        let cfg = WKWebViewConfiguration()
        cfg.websiteDataStore = .nonPersistent()
        let wv = WKWebView(frame: CGRect(x: 0, y: 0, width: 1, height: 1), configuration: cfg)
        wv.isHidden = true
        self.manager.viewController?.view.addSubview(wv)
        self.poWebView = wv
        if let yt = URL(string: "https://www.youtube.com/") {
          wv.load(URLRequest(url: yt))
        }
      }
      guard let wv = self.poWebView else {
        invoke.resolve(["token": NSNull()])
        return
      }

      var settled = false
      let finish: (String?) -> Void = { token in
        guard !settled else { return }
        settled = true
        if let tok = token, !tok.isEmpty {
          self.cachedPoToken = tok
          self.cachedVisitorData = args.visitorData
          invoke.resolve(["token": tok])
        } else {
          invoke.resolve(["token": NSNull()])
        }
      }

      // Best-effort BotGuard read; times out cleanly to nil so playback never blocks.
      DispatchQueue.main.asyncAfter(deadline: .now() + 8.0) {
        finish(nil)
      }

      let safeVisitor = args.visitorData
        .replacingOccurrences(of: "\\", with: "\\\\")
        .replacingOccurrences(of: "'", with: "\\'")
      let script = """
      (async () => {
        try {
          if (window.__BYTUNE_PO_TOKEN__ && window.__BYTUNE_PO_VISITOR__ === '\(safeVisitor)') {
            return String(window.__BYTUNE_PO_TOKEN__);
          }
          const cfg = window.ytcfg && window.ytcfg.get ? window.ytcfg.get('WEB_PLAYER_CONTEXT_CONFIGS') : null;
          if (!cfg) return null;
          return null;
        } catch (e) {
          return null;
        }
      })()
      """
      wv.evaluateJavaScript(script) { result, _ in
        if let str = result as? String, !str.isEmpty {
          finish(str)
        } else {
          finish(nil)
        }
      }
    }
  }

  @objc public func invalidatePoToken(_ invoke: Invoke) {
    DispatchQueue.main.async { [weak self] in
      self?.cachedPoToken = nil
      self?.cachedVisitorData = nil
      if let wv = self?.poWebView {
        wv.removeFromSuperview()
        self?.poWebView = nil
      }
      invoke.resolve()
    }
  }

  // MARK: - Ephemeral Cookie Login Sheets (Spotify / Apple Music)

  @objc public func spotifyConnect(_ invoke: Invoke) {
    presentCookieLogin(
      invoke,
      title: "Sign in to Spotify",
      urlString: "https://accounts.spotify.com/login",
      cookieName: "sp_dc",
      domainSubstring: "spotify.com",
      resultKey: "cookie"
    )
  }

  @objc public func appleConnect(_ invoke: Invoke) {
    presentCookieLogin(
      invoke,
      title: "Sign in to Apple Music",
      urlString: "https://music.apple.com/",
      cookieName: "media-user-token",
      domainSubstring: "apple.com",
      resultKey: "token"
    )
  }

  @objc public func clearAuthCookies(_ invoke: Invoke) {
    DispatchQueue.main.async {
      let store = WKWebsiteDataStore.default()
      let types = WKWebsiteDataStore.allWebsiteDataTypes()
      store.removeData(ofTypes: types, modifiedSince: .distantPast) {
        invoke.resolve()
      }
    }
  }

  private func presentCookieLogin(
    _ invoke: Invoke,
    title: String,
    urlString: String,
    cookieName: String,
    domainSubstring: String,
    resultKey: String
  ) {
    guard let url = URL(string: urlString) else {
      invoke.reject("Invalid auth URL")
      return
    }
    DispatchQueue.main.async { [weak self] in
      guard let presenter = self?.manager.viewController else {
        invoke.reject("No active view controller")
        return
      }
      let vc = CookieLoginViewController(
        title: title,
        startURL: url,
        cookieName: cookieName,
        domainSubstring: domainSubstring,
        resultKey: resultKey
      ) { value in
        if let value = value, !value.isEmpty {
          invoke.resolve([resultKey: value])
        } else {
          invoke.resolve(["cancelled": true])
        }
      }
      let nav = UINavigationController(rootViewController: vc)
      nav.modalPresentationStyle = .pageSheet
      presenter.present(nav, animated: true)
    }
  }
}

@_cdecl("init_plugin_bytune_auth")
public func initPlugin() -> Plugin {
  return ByTuneAuthPlugin()
}
