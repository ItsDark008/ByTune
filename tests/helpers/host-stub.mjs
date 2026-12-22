/**
 * Converts a test's mock host capabilities into the `backend/host.ts` module shape
 * (`hostApp`, `hostSafeStorage`, `hostShell`, `hostDialog`, `hostNativeImage`, `hostSession`).
 */
export function hostModuleStub(stubs = {}) {
  return {
    hostApp: stubs.app ?? {},
    hostSafeStorage: stubs.safeStorage ?? {},
    hostShell: stubs.shell ?? {},
    hostDialog: stubs.dialog ?? {},
    hostNativeImage: stubs.nativeImage ?? {
      createFromBuffer: () => ({
        isEmpty: () => true,
        getSize: () => ({ width: 0, height: 0 }),
        resize: () => ({ toJPEG: () => Buffer.alloc(0) }),
        toJPEG: () => Buffer.alloc(0),
      }),
    },
    hostSession: stubs.session ?? {
      fromPartition: () => ({ clearStorageData: async () => {} }),
    },
    callHost: async () => undefined,
    emitEvent: () => undefined,
    getHostPath: (name) => stubs.app?.getPath?.(name) ?? "",
    hostConfig: () => ({
      paths: { userData: stubs.app?.getPath?.("userData") ?? "", appData: "", downloads: "", music: "", appPath: "" },
      isPackaged: Boolean(stubs.app?.isPackaged),
      version: stubs.app?.getVersion?.() ?? "1.3.1",
      locale: stubs.app?.getLocale?.() ?? "en-US",
      countryCode: stubs.app?.getLocaleCountryCode?.() ?? "",
    }),
    configureHost: () => undefined,
    isEncryptionAvailable: () => Boolean(stubs.safeStorage?.isEncryptionAvailable?.()),
    encryptBuffer: (s) => stubs.safeStorage.encryptString(s),
    decryptBuffer: (b) => stubs.safeStorage.decryptString(b),
  };
}
