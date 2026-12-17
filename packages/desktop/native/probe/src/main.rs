//! ess-probe: Windows process probe for the easyscreenshare audio mixer.
//!
//! Cross-compiled from Linux (`x86_64-pc-windows-gnu`) and bundled into the
//! Windows build's resources; the app starts it once per share
//! (packages/desktop/src/probe.ts). One request per stdin line, one JSON line
//! back; stdin EOF (the app went away) exits.
//!
//! ```text
//! snap            → {"procs":[{"ProcessId","ParentProcessId","Created","Name"}],
//!                    "windowed":[pid], "audible":["pid:state"]}
//! window "<json>" → {"Id","ProcessName"} of the process whose main window has
//!                   exactly that title, or null
//! ```
//!
//! A snapshot is a toolhelp process list, one EnumWindows pass and the Core
//! Audio sessions of every active render endpoint: a few ms, no WMI.

#[cfg(windows)]
mod win;

#[cfg(windows)]
fn main() {
    win::run();
}

#[cfg(not(windows))]
fn main() {
    eprintln!("ess-probe only runs on Windows");
    std::process::exit(1);
}
