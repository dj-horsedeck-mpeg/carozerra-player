import ExpoModulesCore
import Foundation

public final class BackupExclusionModule: Module {
  private func resolveAppOwnedURL(_ value: String) throws -> URL {
    let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else {
      throw NSError(
        domain: "BackupExclusion",
        code: 1,
        userInfo: [NSLocalizedDescriptionKey: "Directory URI is empty."]
      )
    }
    let url: URL?
    if trimmed.lowercased().hasPrefix("file://") {
      url = URL(string: trimmed)
    } else {
      url = URL(fileURLWithPath: trimmed, isDirectory: true)
    }
    guard let candidate = url?.standardizedFileURL else {
      throw NSError(
        domain: "BackupExclusion",
        code: 2,
        userInfo: [NSLocalizedDescriptionKey: "Invalid directory URI."]
      )
    }

    let home = URL(fileURLWithPath: NSHomeDirectory(), isDirectory: true).standardizedFileURL
    let homePath = home.path.hasSuffix("/") ? home.path : home.path + "/"
    let candidatePath = candidate.path
    guard candidatePath == home.path || candidatePath.hasPrefix(homePath) else {
      throw NSError(
        domain: "BackupExclusion",
        code: 3,
        userInfo: [NSLocalizedDescriptionKey: "Refusing to modify a path outside the app container."]
      )
    }
    return candidate
  }

  public func definition() -> ModuleDefinition {
    Name("BackupExclusion")

    AsyncFunction("setExcluded") { (uri: String) throws -> Bool in
      let url = try self.resolveAppOwnedURL(uri)
      var target = url
      var isDirectory: ObjCBool = false
      guard FileManager.default.fileExists(atPath: target.path, isDirectory: &isDirectory) else {
        throw NSError(
          domain: "BackupExclusion",
          code: 4,
          userInfo: [NSLocalizedDescriptionKey: "Saved-library directory does not exist."]
        )
      }
      var values = URLResourceValues()
      values.isExcludedFromBackup = true
      try target.setResourceValues(values)
      return true
    }

    AsyncFunction("isExcluded") { (uri: String) throws -> Bool in
      let url = try self.resolveAppOwnedURL(uri)
      let values = try url.resourceValues(forKeys: [.isExcludedFromBackupKey])
      return values.isExcludedFromBackup == true
    }
  }
}
