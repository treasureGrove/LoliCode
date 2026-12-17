use crate::error::AppError;
use auto_launch::{AutoLaunch, AutoLaunchBuilder};
#[cfg(target_os = "windows")]
use std::{io::ErrorKind, path::Path};

#[cfg(target_os = "windows")]
const WINDOWS_RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";

/// 获取 macOS 上的 .app bundle 路径
/// 将 `/path/to/TAI Switch.app/Contents/MacOS/TAI Switch` 转换为 `/path/to/TAI Switch.app`
#[cfg(target_os = "macos")]
fn get_macos_app_bundle_path(exe_path: &std::path::Path) -> Option<std::path::PathBuf> {
    let path_str = exe_path.to_string_lossy();
    // 查找 .app/Contents/MacOS/ 模式
    if let Some(app_pos) = path_str.find(".app/Contents/MacOS/") {
        let app_bundle_end = app_pos + 4; // ".app" 的结束位置
        Some(std::path::PathBuf::from(&path_str[..app_bundle_end]))
    } else {
        None
    }
}

fn auto_launch_name() -> &'static str {
    // Preserve the historical stable entry while giving development its own key.
    if crate::channel::is_development() {
        "LoliCode Dev"
    } else {
        "TAI Switch"
    }
}

fn current_app_executable() -> Result<std::path::PathBuf, AppError> {
    std::env::current_exe().map_err(|e| AppError::Message(format!("无法获取应用路径: {e}")))
}

#[cfg(target_os = "windows")]
fn quote_windows_executable(executable: &str) -> String {
    format!("\"{executable}\"")
}

/// 初始化 AutoLaunch 实例
fn get_auto_launch() -> Result<AutoLaunch, AppError> {
    let exe_path = current_app_executable()?;

    // macOS 需要使用 .app bundle 路径，否则 AppleScript login item 会打开终端
    #[cfg(target_os = "macos")]
    let app_path = get_macos_app_bundle_path(&exe_path).unwrap_or(exe_path);

    #[cfg(not(target_os = "macos"))]
    let app_path = exe_path;

    let app_path = app_path.to_string_lossy();
    // auto-launch 0.5 writes the path verbatim as the first token of the Run command.
    #[cfg(target_os = "windows")]
    let app_path = quote_windows_executable(&app_path);

    // 使用 AutoLaunchBuilder 消除平台差异
    // macOS: 使用 AppleScript 方式（默认），需要 .app bundle 路径
    // Windows/Linux: 使用注册表/XDG autostart
    let auto_launch = AutoLaunchBuilder::new()
        .set_app_name(auto_launch_name())
        .set_app_path(&app_path)
        .build()
        .map_err(|e| AppError::Message(format!("创建 AutoLaunch 失败: {e}")))?;

    Ok(auto_launch)
}

#[cfg(target_os = "windows")]
fn legacy_windows_run_replacement(existing: &str, executable: &Path) -> Option<String> {
    let executable = executable.to_str()?;
    // Old releases registered the bare executable and an optional trailing separator.
    (executable.contains([' ', '\t'])
        && existing
            .trim_end_matches([' ', '\t'])
            .eq_ignore_ascii_case(executable))
    .then(|| quote_windows_executable(executable))
}

/// Repair this installation's existing legacy command without changing its startup approval.
#[cfg(target_os = "windows")]
pub fn repair_auto_launch_command() -> Result<(), AppError> {
    use winreg::{
        enums::{RegType::REG_SZ, HKEY_CURRENT_USER, KEY_SET_VALUE},
        types::FromRegValue,
        RegKey,
    };

    let executable = current_app_executable()?;
    let root = RegKey::predef(HKEY_CURRENT_USER);
    let name = auto_launch_name();
    let report = |source| AppError::IoContext {
        context: "修复开机自启注册失败".into(),
        source,
    };
    let existing = match root
        .open_subkey(WINDOWS_RUN_KEY)
        .and_then(|run| run.get_raw_value(name))
    {
        Ok(value) if value.vtype == REG_SZ => value,
        Ok(_) => return Ok(()),
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(report(error)),
    };
    let existing = String::from_reg_value(&existing).map_err(report)?;
    if let Some(replacement) = legacy_windows_run_replacement(&existing, &executable) {
        root.open_subkey_with_flags(WINDOWS_RUN_KEY, KEY_SET_VALUE)
            .and_then(|run| run.set_value(name, &replacement))
            .map_err(report)?;
    }
    Ok(())
}

/// 启用开机自启
pub fn enable_auto_launch() -> Result<(), AppError> {
    let auto_launch = get_auto_launch()?;
    auto_launch
        .enable()
        .map_err(|e| AppError::Message(format!("启用开机自启失败: {e}")))?;
    log::info!("已启用开机自启");
    Ok(())
}

/// 禁用开机自启
pub fn disable_auto_launch() -> Result<(), AppError> {
    let auto_launch = get_auto_launch()?;
    match auto_launch.disable() {
        Ok(()) => {}
        #[cfg(target_os = "windows")]
        Err(auto_launch::Error::Io(error)) if error.kind() == ErrorKind::NotFound => {}
        Err(error) => return Err(AppError::Message(format!("禁用开机自启失败: {error}"))),
    }
    log::info!("已禁用开机自启");
    Ok(())
}

/// 检查是否已启用开机自启
pub fn is_auto_launch_enabled() -> Result<bool, AppError> {
    let auto_launch = get_auto_launch()?;
    auto_launch
        .is_enabled()
        .map_err(|e| AppError::Message(format!("检查开机自启状态失败: {e}")))
}

#[cfg(test)]
mod tests {
    #[allow(unused_imports)]
    use super::*;

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_run_command_quotes_the_complete_executable() {
        for path in [
            r"C:\Program Files\LoliCode 软件\LoliCode.exe",
            r"D:\LoliCode\LoliCode.exe",
        ] {
            assert_eq!(quote_windows_executable(path), format!("\"{path}\""));
        }
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_repair_only_replaces_the_current_bare_executable() {
        let path = r"C:\Program Files\LoliCode\LoliCode.exe";
        let exe = Path::new(path);
        assert_eq!(
            legacy_windows_run_replacement(&format!("{path} "), exe),
            Some(quote_windows_executable(path))
        );
        for other in [
            quote_windows_executable(path),
            format!("{path} --other-argument"),
            r"D:\Another Install\LoliCode.exe".into(),
            String::new(),
        ] {
            assert_eq!(legacy_windows_run_replacement(&other, exe), None);
        }
        let no_space = r"D:\LoliCode\LoliCode.exe";
        assert_eq!(
            legacy_windows_run_replacement(no_space, Path::new(no_space)),
            None
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn test_get_macos_app_bundle_path_valid() {
        let exe_path =
            std::path::Path::new("/Applications/TAI Switch.app/Contents/MacOS/TAI Switch");
        let result = get_macos_app_bundle_path(exe_path);
        assert_eq!(
            result,
            Some(std::path::PathBuf::from("/Applications/TAI Switch.app"))
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn test_get_macos_app_bundle_path_with_spaces() {
        let exe_path =
            std::path::Path::new("/Users/test/My Apps/TAI Switch.app/Contents/MacOS/TAI Switch");
        let result = get_macos_app_bundle_path(exe_path);
        assert_eq!(
            result,
            Some(std::path::PathBuf::from(
                "/Users/test/My Apps/TAI Switch.app"
            ))
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn test_get_macos_app_bundle_path_not_in_bundle() {
        let exe_path = std::path::Path::new("/usr/local/bin/cc-switch");
        let result = get_macos_app_bundle_path(exe_path);
        assert_eq!(result, None);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn test_get_macos_app_bundle_path_dev_build() {
        // 开发环境下的路径通常不在 .app bundle 内
        let exe_path = std::path::Path::new("/Users/dev/project/target/debug/cc-switch");
        let result = get_macos_app_bundle_path(exe_path);
        assert_eq!(result, None);
    }
}
