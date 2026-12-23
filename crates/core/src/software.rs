//! `KINETOGRAPH_SKIA_CPU=1`: Skia draws on the CPU, and on Linux and Windows no GPU driver of the machine is opened
//! either. wgpu, which the compositor's passes run on, then uses SwiftShader, the software Vulkan driver in the platform
//! package's `angle/` folder (`vulkan.rs`), and so does ANGLE (`angle_select.rs`). macOS keeps Metal.

#[cfg(not(target_os = "macos"))]
pub mod vulkan;

/// Whether `KINETOGRAPH_SKIA_CPU` is set (not empty, not `0`).
pub fn cpu_forced() -> bool {
    std::env::var("KINETOGRAPH_SKIA_CPU").is_ok_and(|v| !v.is_empty() && v != "0")
}

/// Whether wgpu opens SwiftShader: on the CPU by request, unless `WGPU_BACKEND` or `WGPU_ADAPTER_NAME` names something
/// else to open.
#[cfg(any(test, not(target_os = "macos")))]
pub fn opens_swiftshader(os: crate::angle_select::Os, cpu: bool, backend: Option<&str>, adapter: Option<&str>) -> bool {
    cpu && os != crate::angle_select::Os::Mac && backend.is_none() && adapter.is_none_or(str::is_empty)
}

#[cfg(test)]
mod tests {
    use super::opens_swiftshader;
    use crate::angle_select::Os;

    #[test]
    fn cpu_mode_opens_swiftshader_where_there_is_vulkan() {
        assert!(opens_swiftshader(Os::Windows, true, None, None));
        assert!(opens_swiftshader(Os::Linux, true, None, Some("")));
        assert!(!opens_swiftshader(Os::Mac, true, None, None));
        assert!(!opens_swiftshader(Os::Windows, false, None, None));
    }

    #[test]
    fn a_named_backend_or_adapter_decides() {
        for os in [Os::Windows, Os::Linux] {
            assert!(!opens_swiftshader(os, true, Some("dx12"), None));
            assert!(!opens_swiftshader(os, true, None, Some("UHD")));
        }
    }
}
