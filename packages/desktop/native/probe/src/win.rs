use std::collections::HashMap;
use std::io::{BufRead, Write};

use serde_json::{json, Value};
use windows::core::{Interface, BOOL};
use windows::Win32::Foundation::{CloseHandle, FILETIME, HWND, LPARAM};
use windows::Win32::Media::Audio::{
    eRender, AudioSessionStateExpired, IAudioSessionControl2, IAudioSessionManager2,
    IMMDeviceEnumerator, MMDeviceEnumerator, DEVICE_STATE_ACTIVE,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CLSCTX_ALL, COINIT_MULTITHREADED,
};
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows::Win32::System::Threading::{
    GetCurrentProcess, GetProcessTimes, OpenProcess, SetPriorityClass, BELOW_NORMAL_PRIORITY_CLASS,
    PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetWindow, GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId,
    IsWindowVisible, GW_OWNER,
};

pub fn run() {
    unsafe {
        // A game must always win the CPU over us.
        let _ = SetPriorityClass(GetCurrentProcess(), BELOW_NORMAL_PRIORITY_CLASS);
        // MTA: COM objects need no message pump on this blocking thread.
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
    }
    let stdin = std::io::stdin();
    let mut out = std::io::stdout().lock();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        // A failing request answers null; it never takes the probe down.
        let reply = std::panic::catch_unwind(|| handle(&line)).unwrap_or(Value::Null);
        if writeln!(out, "{reply}").and_then(|_| out.flush()).is_err() {
            break;
        }
    }
}

fn handle(line: &str) -> Value {
    if line == "snap" {
        return snapshot().unwrap_or(Value::Null);
    }
    if let Some(arg) = line.strip_prefix("window ") {
        if let Ok(title) = serde_json::from_str::<String>(arg) {
            return window_by_title(&title);
        }
    }
    Value::Null
}

struct Proc {
    pid: u32,
    ppid: u32,
    name: String,
}

fn processes() -> Option<Vec<Proc>> {
    let mut procs = Vec::new();
    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0).ok()?;
        let mut e = PROCESSENTRY32W {
            dwSize: size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        let mut ok = Process32FirstW(snap, &mut e).is_ok();
        while ok {
            let len = e
                .szExeFile
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(e.szExeFile.len());
            procs.push(Proc {
                pid: e.th32ProcessID,
                ppid: e.th32ParentProcessID,
                name: String::from_utf16_lossy(&e.szExeFile[..len]),
            });
            ok = Process32NextW(snap, &mut e).is_ok();
        }
        let _ = CloseHandle(snap);
    }
    Some(procs)
}

/// Creation time in ms since 1601; 0 = unknown (protected/system process).
/// Lets the app spot a ParentProcessId reused by a newer, unrelated process.
fn created_ms(pid: u32) -> u64 {
    if pid == 0 {
        return 0;
    }
    unsafe {
        let Ok(h) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
            return 0;
        };
        let (mut c, mut x, mut k, mut u) = Default::default();
        let ok = GetProcessTimes(h, &mut c, &mut x, &mut k, &mut u).is_ok();
        let _ = CloseHandle(h);
        if ok {
            filetime(c) / 10_000
        } else {
            0
        }
    }
}

fn filetime(t: FILETIME) -> u64 {
    (u64::from(t.dwHighDateTime) << 32) | u64::from(t.dwLowDateTime)
}

/// pid → main window, by .NET's Process.MainWindowHandle rule (what the app
/// matched before): the first visible, unowned top-level window in z-order.
fn main_windows() -> Vec<(u32, HWND)> {
    unsafe extern "system" fn visit(hwnd: HWND, lp: LPARAM) -> BOOL {
        let found = &mut *(lp.0 as *mut Vec<(u32, HWND)>);
        let unowned = GetWindow(hwnd, GW_OWNER).map_or(true, |o| o.is_invalid());
        if IsWindowVisible(hwnd).as_bool() && unowned {
            let mut pid = 0u32;
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
            if pid != 0 && !found.iter().any(|(p, _)| *p == pid) {
                found.push((pid, hwnd));
            }
        }
        true.into()
    }
    let mut found: Vec<(u32, HWND)> = Vec::new();
    unsafe {
        let _ = EnumWindows(Some(visit), LPARAM(&mut found as *mut _ as isize));
    }
    found
}

/// "pid:state" for every non-expired session on every active render endpoint
/// (the Windows Volume Mixer's list). Empty if Core Audio is unavailable.
fn audio_sessions() -> Vec<String> {
    let mut out = Vec::new();
    unsafe {
        let Ok(en) =
            CoCreateInstance::<_, IMMDeviceEnumerator>(&MMDeviceEnumerator, None, CLSCTX_ALL)
        else {
            return out;
        };
        let Ok(devices) = en.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE) else {
            return out;
        };
        for i in 0..devices.GetCount().unwrap_or(0) {
            let Ok(device) = devices.Item(i) else {
                continue;
            };
            let Ok(manager) = device.Activate::<IAudioSessionManager2>(CLSCTX_ALL, None) else {
                continue;
            };
            let Ok(sessions) = manager.GetSessionEnumerator() else {
                continue;
            };
            for j in 0..sessions.GetCount().unwrap_or(0) {
                let Ok(session) = sessions.GetSession(j) else {
                    continue;
                };
                let Ok(session) = session.cast::<IAudioSessionControl2>() else {
                    continue;
                };
                let (Ok(pid), Ok(state)) = (session.GetProcessId(), session.GetState()) else {
                    continue;
                };
                if pid != 0 && state != AudioSessionStateExpired {
                    out.push(format!("{pid}:{}", state.0));
                }
            }
        }
    }
    out
}

fn snapshot() -> Option<Value> {
    let procs: Vec<Value> = processes()?
        .iter()
        .map(|p| {
            json!({
                "ProcessId": p.pid,
                "ParentProcessId": p.ppid,
                "Created": created_ms(p.pid),
                "Name": p.name,
            })
        })
        .collect();
    let windowed: Vec<u32> = main_windows().iter().map(|(pid, _)| *pid).collect();
    Some(json!({ "procs": procs, "windowed": windowed, "audible": audio_sessions() }))
}

fn window_by_title(title: &str) -> Value {
    let names: HashMap<u32, String> = processes()
        .unwrap_or_default()
        .into_iter()
        .map(|p| (p.pid, p.name))
        .collect();
    for (pid, hwnd) in main_windows() {
        let text = unsafe {
            let mut buf = vec![0u16; GetWindowTextLengthW(hwnd).max(0) as usize + 1];
            let n = GetWindowTextW(hwnd, &mut buf).max(0) as usize;
            String::from_utf16_lossy(&buf[..n])
        };
        if text != title {
            continue;
        }
        let Some(exe) = names.get(&pid) else { continue };
        // .NET's ProcessName: the image name without its extension.
        let name = exe
            .strip_suffix(".exe")
            .or_else(|| exe.strip_suffix(".EXE"))
            .unwrap_or(exe);
        return json!({ "Id": pid, "ProcessName": name });
    }
    Value::Null
}
