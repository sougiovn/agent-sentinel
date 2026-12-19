use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

pub const THEME_SABLE: &str = "sable";
pub const THEME_BLACK_AND_TAN: &str = "black-and-tan";

const THEME_STATE_FILE: &str = "desktop-theme.json";
/// Standard macOS Finder custom-icon file written inside a `.app` bundle directory
/// by `NSWorkspace.setIcon(_:forFile:options:)`.
const MACOS_CUSTOM_ICON_FILE: &str = "Icon\r";

static LAST_APPLIED_BUNDLE_THEME: Mutex<Option<&'static str>> = Mutex::new(None);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PersistedThemeState {
    /// User preference: `"system"`, `"light"`, or `"dark"`.
    pub preference: String,
    /// Last resolved theme: `"sable"` or `"black-and-tan"`.
    pub resolved: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BundleIconAction {
    /// The `.app` bundle on disk already matches the desired theme icon.
    NoOp,
    /// Apply the dark (Black-and-Tan) custom icon to the `.app` bundle.
    SetCustomDark,
    /// Clear the custom bundle icon so macOS uses the built-in light (Sable) `icon.icns`.
    ResetToDefaultLight,
}

pub fn resolved_theme_name(dark: bool) -> &'static str {
    if dark {
        THEME_BLACK_AND_TAN
    } else {
        THEME_SABLE
    }
}

pub fn read_theme_state(home: &Path) -> Option<PersistedThemeState> {
    let raw = std::fs::read_to_string(home.join(THEME_STATE_FILE)).ok()?;
    serde_json::from_str(&raw).ok()
}

pub fn write_theme_state(home: &Path, state: &PersistedThemeState) {
    if read_theme_state(home).as_ref() == Some(state) {
        return;
    }
    let _ = std::fs::create_dir_all(home);
    if let Ok(json) = serde_json::to_string_pretty(state) {
        let _ = std::fs::write(home.join(THEME_STATE_FILE), format!("{json}\n"));
    }
}

/// Resolves whether the app should start in dark mode before the webview loads `localStorage`.
pub fn resolve_startup_dark(state: Option<&PersistedThemeState>, system_dark: bool) -> bool {
    match state.map(|s| s.preference.as_str()) {
        Some("dark") => true,
        Some("light") => false,
        _ => system_dark,
    }
}

/// Returns the explicit native window theme to apply on startup, or `None` to follow the OS.
pub fn startup_native_theme(state: Option<&PersistedThemeState>) -> Option<tauri::Theme> {
    match state.map(|s| s.preference.as_str()) {
        Some("dark") => Some(tauri::Theme::Dark),
        Some("light") => Some(tauri::Theme::Light),
        _ => None,
    }
}

/// Returns `Some(path)` only when `candidate` is an actual macOS `.app` bundle directory
/// (avoiding filesystem writes during `cargo tauri dev`, where `bundlePath` is `target/debug`).
pub fn app_bundle_path(candidate: &Path) -> Option<PathBuf> {
    let is_app = candidate
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("app"));
    if is_app && candidate.join("Contents").is_dir() {
        Some(candidate.to_path_buf())
    } else {
        None
    }
}

/// Decides whether the `.app` bundle's on-disk custom icon needs to be updated.
///
/// The bundle ships with `icon.icns` = Sable (light). Dark (Black-and-Tan) is persisted by
/// attaching a custom Finder icon (`Icon\r`) via `NSWorkspace.setIcon`, and switching back to
/// Sable clears it. Checking `Icon\r` directly also detects reinstalls (e.g. `mise run install`)
/// that replace `/Applications/Leash.app` with a fresh copy.
pub fn decide_bundle_icon_action(
    bundle_path: &Path,
    desired_dark: bool,
    previous_applied: Option<&str>,
) -> BundleIconAction {
    let has_custom_icon = bundle_path.join(MACOS_CUSTOM_ICON_FILE).exists();
    if desired_dark {
        if has_custom_icon && previous_applied == Some(THEME_BLACK_AND_TAN) {
            BundleIconAction::NoOp
        } else {
            BundleIconAction::SetCustomDark
        }
    } else if has_custom_icon {
        BundleIconAction::ResetToDefaultLight
    } else {
        BundleIconAction::NoOp
    }
}

fn effective_previous_applied(persisted_resolved: Option<&str>) -> Option<String> {
    if let Ok(guard) = LAST_APPLIED_BUNDLE_THEME.lock()
        && let Some(applied) = *guard
    {
        return Some(applied.to_string());
    }
    persisted_resolved.map(String::from)
}

fn record_applied_bundle_theme(theme: &'static str) {
    if let Ok(mut guard) = LAST_APPLIED_BUNDLE_THEME.lock() {
        *guard = Some(theme);
    }
}

/// Applies the runtime Dock icon and persists the matching `.app` bundle icon on macOS.
/// Must be called on the main thread.
#[cfg(target_os = "macos")]
pub fn sync_macos_app_icon(dark: bool, persisted_resolved: Option<&str>) {
    use objc2::{AnyThread, MainThreadMarker};
    use objc2_app_kit::{NSApplication, NSImage, NSWorkspace, NSWorkspaceIconCreationOptions};
    use objc2_foundation::{NSBundle, NSData, NSString};

    const SABLE_ICON_ICNS: &[u8] = include_bytes!("../icons/sable.icns");
    const BLACK_AND_TAN_ICON_ICNS: &[u8] = include_bytes!("../icons/black-and-tan.icns");

    let Some(mtm) = MainThreadMarker::new() else {
        return;
    };

    let bytes = if dark {
        BLACK_AND_TAN_ICON_ICNS
    } else {
        SABLE_ICON_ICNS
    };
    let data = NSData::with_bytes(bytes);
    let Some(image) = NSImage::initWithData(NSImage::alloc(), &data) else {
        return;
    };

    let ns_app = NSApplication::sharedApplication(mtm);
    unsafe {
        ns_app.setApplicationIconImage(Some(&image));
    }

    let raw_bundle_path = NSBundle::mainBundle().bundlePath().to_string();
    let Some(bundle_path) = app_bundle_path(Path::new(&raw_bundle_path)) else {
        return;
    };

    let previous = effective_previous_applied(persisted_resolved);
    let action = decide_bundle_icon_action(&bundle_path, dark, previous.as_deref());
    if action == BundleIconAction::NoOp {
        record_applied_bundle_theme(resolved_theme_name(dark));
        return;
    }

    let workspace = NSWorkspace::sharedWorkspace();
    let ns_path = NSString::from_str(&bundle_path.to_string_lossy());
    let icon_to_apply = match action {
        BundleIconAction::SetCustomDark => Some(&*image),
        BundleIconAction::ResetToDefaultLight => None,
        BundleIconAction::NoOp => unreachable!(),
    };

    let ok = workspace.setIcon_forFile_options(
        icon_to_apply,
        &ns_path,
        NSWorkspaceIconCreationOptions::empty(),
    );
    if ok {
        record_applied_bundle_theme(resolved_theme_name(dark));
        workspace.noteFileSystemChanged_(&ns_path);
        refresh_launch_services(&bundle_path);
    }
}

/// Nudges LaunchServices to re-read bundle metadata (Spotlight, Notification Center, Finder)
/// without restarting the Dock.
#[cfg(target_os = "macos")]
fn refresh_launch_services(bundle_path: &Path) {
    use std::process::{Command, Stdio};

    const LSREGISTER: &str = "/System/Library/Frameworks/CoreServices.framework/Versions/A/Frameworks/LaunchServices.framework/Versions/A/Support/lsregister";
    if !Path::new(LSREGISTER).is_file() {
        return;
    }
    let path = bundle_path.to_path_buf();
    std::thread::spawn(move || {
        let _ = Command::new(LSREGISTER)
            .args(["-f"])
            .arg(&path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    });
}

#[cfg(not(target_os = "macos"))]
pub fn sync_macos_app_icon(_dark: bool, _persisted_resolved: Option<&str>) {}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static COUNTER: AtomicUsize = AtomicUsize::new(0);

    fn temp_dir(label: &str) -> PathBuf {
        let n = COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "leash-desktop-icon-test-{}-{}-{n}",
            std::process::id(),
            label
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    fn make_fake_bundle(parent: &Path) -> PathBuf {
        let bundle = parent.join("Leash.app");
        std::fs::create_dir_all(bundle.join("Contents")).expect("create fake bundle Contents");
        bundle
    }

    #[test]
    fn theme_state_round_trip() {
        let dir = temp_dir("state");
        assert_eq!(read_theme_state(&dir), None);

        let state = PersistedThemeState {
            preference: "dark".into(),
            resolved: THEME_BLACK_AND_TAN.into(),
        };
        write_theme_state(&dir, &state);
        assert_eq!(read_theme_state(&dir), Some(state));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn resolve_startup_dark_respects_preference_over_os() {
        let dark_pref = PersistedThemeState {
            preference: "dark".into(),
            resolved: THEME_BLACK_AND_TAN.into(),
        };
        let light_pref = PersistedThemeState {
            preference: "light".into(),
            resolved: THEME_SABLE.into(),
        };
        let system_pref = PersistedThemeState {
            preference: "system".into(),
            resolved: THEME_SABLE.into(),
        };

        assert!(resolve_startup_dark(Some(&dark_pref), false));
        assert!(!resolve_startup_dark(Some(&light_pref), true));
        assert!(resolve_startup_dark(Some(&system_pref), true));
        assert!(!resolve_startup_dark(Some(&system_pref), false));
        assert!(resolve_startup_dark(None, true));
        assert!(!resolve_startup_dark(None, false));
    }

    #[test]
    fn startup_native_theme_matches_explicit_preference_only() {
        let dark_pref = PersistedThemeState {
            preference: "dark".into(),
            resolved: THEME_BLACK_AND_TAN.into(),
        };
        let light_pref = PersistedThemeState {
            preference: "light".into(),
            resolved: THEME_SABLE.into(),
        };
        let system_pref = PersistedThemeState {
            preference: "system".into(),
            resolved: THEME_BLACK_AND_TAN.into(),
        };

        assert_eq!(startup_native_theme(Some(&dark_pref)), Some(tauri::Theme::Dark));
        assert_eq!(startup_native_theme(Some(&light_pref)), Some(tauri::Theme::Light));
        assert_eq!(startup_native_theme(Some(&system_pref)), None);
        assert_eq!(startup_native_theme(None), None);
    }

    #[test]
    fn app_bundle_path_accepts_only_real_app_bundles() {
        let dir = temp_dir("bundle-detect");
        let bundle = make_fake_bundle(&dir);
        assert_eq!(app_bundle_path(&bundle), Some(bundle.clone()));

        // Dev build output directory (no `.app` extension, no Contents/)
        let dev_dir = dir.join("target").join("debug");
        std::fs::create_dir_all(&dev_dir).unwrap();
        assert_eq!(app_bundle_path(&dev_dir), None);

        // Directory ending in `.app` without a `Contents/` folder
        let empty_app = dir.join("NotABundle.app");
        std::fs::create_dir_all(&empty_app).unwrap();
        assert_eq!(app_bundle_path(&empty_app), None);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn decide_bundle_icon_action_handles_transitions_and_reinstalls() {
        let dir = temp_dir("decisions");
        let bundle = make_fake_bundle(&dir);
        let custom_icon = bundle.join(MACOS_CUSTOM_ICON_FILE);

        // Fresh install, light desired -> no custom icon needed.
        assert_eq!(
            decide_bundle_icon_action(&bundle, false, None),
            BundleIconAction::NoOp
        );
        // Fresh install, dark desired -> apply custom dark icon.
        assert_eq!(
            decide_bundle_icon_action(&bundle, true, None),
            BundleIconAction::SetCustomDark
        );
        // Reinstall wiped Icon\r even though saved state says black-and-tan -> re-apply!
        assert_eq!(
            decide_bundle_icon_action(&bundle, true, Some(THEME_BLACK_AND_TAN)),
            BundleIconAction::SetCustomDark
        );

        // Simulate Icon\r written by NSWorkspace.setIcon.
        std::fs::write(&custom_icon, b"icon").unwrap();

        // Already dark and Icon\r present -> no redundant write.
        assert_eq!(
            decide_bundle_icon_action(&bundle, true, Some(THEME_BLACK_AND_TAN)),
            BundleIconAction::NoOp
        );
        // Icon\r present from unknown prior state, dark desired -> refresh to be sure it matches.
        assert_eq!(
            decide_bundle_icon_action(&bundle, true, Some(THEME_SABLE)),
            BundleIconAction::SetCustomDark
        );
        // Switching back to light while Icon\r exists -> clear custom icon.
        assert_eq!(
            decide_bundle_icon_action(&bundle, false, Some(THEME_BLACK_AND_TAN)),
            BundleIconAction::ResetToDefaultLight
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn bundled_icns_files_decode_as_nsimage() {
        use objc2::AnyThread;
        use objc2_app_kit::NSImage;
        use objc2_foundation::NSData;

        for bytes in [
            include_bytes!("../icons/sable.icns").as_slice(),
            include_bytes!("../icons/black-and-tan.icns").as_slice(),
        ] {
            let data = NSData::with_bytes(bytes);
            let image = NSImage::initWithData(NSImage::alloc(), &data)
                .expect("bundled .icns decodes into NSImage");
            let size = image.size();
            assert!(size.width > 0.0 && size.height > 0.0);
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn nsworkspace_set_icon_persists_and_clears_custom_icon_on_temp_bundle() {
        use objc2::AnyThread;
        use objc2_app_kit::{NSImage, NSWorkspace, NSWorkspaceIconCreationOptions};
        use objc2_foundation::{NSData, NSString};

        let dir = temp_dir("nsworkspace");
        let bundle = make_fake_bundle(&dir);
        let custom_icon = bundle.join(MACOS_CUSTOM_ICON_FILE);
        assert!(!custom_icon.exists());

        let data = NSData::with_bytes(include_bytes!("../icons/black-and-tan.icns"));
        let image = NSImage::initWithData(NSImage::alloc(), &data).expect("valid dark icns");
        let workspace = NSWorkspace::sharedWorkspace();
        let ns_path = NSString::from_str(&bundle.to_string_lossy());

        assert!(
            workspace.setIcon_forFile_options(
                Some(&image),
                &ns_path,
                NSWorkspaceIconCreationOptions::empty(),
            ),
            "NSWorkspace.setIcon should succeed on writable temp bundle"
        );
        assert!(
            custom_icon.exists(),
            "NSWorkspace.setIcon should create Icon\\r inside the bundle"
        );
        assert_eq!(
            decide_bundle_icon_action(&bundle, true, Some(THEME_BLACK_AND_TAN)),
            BundleIconAction::NoOp
        );

        assert!(
            workspace.setIcon_forFile_options(
                None,
                &ns_path,
                NSWorkspaceIconCreationOptions::empty(),
            ),
            "NSWorkspace.setIcon(None) should clear the custom icon"
        );
        assert!(
            !custom_icon.exists(),
            "NSWorkspace.setIcon(None) should remove Icon\\r"
        );
        assert_eq!(
            decide_bundle_icon_action(&bundle, false, Some(THEME_SABLE)),
            BundleIconAction::NoOp
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}
