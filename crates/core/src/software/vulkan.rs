//! A wgpu instance on SwiftShader and nothing else. The driver file is opened directly, not through the Vulkan loader:
//! the loader opens every installed driver and implicit layer (overlays) unless its environment variables say otherwise,
//! and it ignores `VK_DRIVER_FILES` in an elevated process (the loader's LoaderInterfaceArchitecture.md). So nothing in
//! the environment changes, for this process or its children.

use std::ffi::CStr;
use std::sync::OnceLock;

use ash::vk;
use wgpu::hal::api::Vulkan;
use wgpu::hal::vulkan::Instance;

/// SwiftShader's entry points, opened once per process and never closed: its threads may outlive an instance.
fn entry() -> Result<ash::Entry, String> {
    static ENTRY: OnceLock<Result<ash::Entry, String>> = OnceLock::new();
    ENTRY
        .get_or_init(|| {
            let driver = crate::angle::swiftshader_driver()?;
            // SAFETY: opening a shared library runs its initialisers, SwiftShader's own. The path is absolute, so no
            // search path decides which file it is. The library exports `vkGetInstanceProcAddr`.
            unsafe { ash::Entry::load_from(&driver) }.map_err(|e| format!("{}: {e}", driver.display()))
        })
        .clone()
}

/// The instance, or why there is none (no SwiftShader files, or it would not start).
pub fn instance() -> Result<wgpu::Instance, String> {
    let entry = entry()?;
    let flags = wgpu::InstanceFlags::from_build_config().with_env();
    // SAFETY: `entry` is a loaded Vulkan implementation, and is kept for the life of the process.
    let version = unsafe { entry.try_enumerate_instance_version() }
        .map_err(|e| format!("vkEnumerateInstanceVersion: {e}"))?
        .unwrap_or(vk::API_VERSION_1_0);
    let extensions = Instance::desired_extensions(&entry, version, flags).map_err(|e| e.to_string())?;
    let names: Vec<_> = extensions.iter().map(|name: &&'static CStr| name.as_ptr()).collect();
    // 1.3 is the highest version wgpu-hal 30 asks for.
    let app = vk::ApplicationInfo::default().api_version(version.min(vk::API_VERSION_1_3));
    let info = vk::InstanceCreateInfo::default().application_info(&app).enabled_extension_names(&names);
    // SAFETY: `info` and what it points to outlive the call. The instance is made from `entry` with exactly the version,
    // extensions and flags given to `from_raw`, which takes ownership of it (no drop callback).
    unsafe {
        let raw = entry.create_instance(&info, None).map_err(|e| format!("vkCreateInstance: {e}"))?;
        let instance = Instance::from_raw(entry, raw, version, 0, None, extensions, flags, wgpu::MemoryBudgetThresholds::default(), false, None)
            .map_err(|e| e.to_string())?;
        Ok(wgpu::Instance::from_hal::<Vulkan>(instance))
    }
}
