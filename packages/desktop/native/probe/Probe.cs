// ess-probe: Windows process probe for the easyscreenshare audio mixer.
//
// Built at package time with the C# compiler that ships with Windows
// (.NET Framework 4.x csc — see scripts/build-probe.mjs) and bundled into the
// Windows build's resources. The app starts it once per share and talks over
// stdin/stdout (protocol on Main). One snapshot = toolhelp process list +
// EnumWindows main windows + Core Audio sessions: a few ms, no WMI.
// C# 5 only (that compiler's language level).
using System;
using System.Diagnostics;
using System.IO;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
namespace EssProbe {
  [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDeviceEnumerator {
    int EnumAudioEndpoints(int dataFlow, int stateMask, out IMMDeviceCollection devices);
  }
  [ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDeviceCollection {
    int GetCount(out int count);
    int Item(int index, out IMMDevice device);
  }
  [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDevice {
    int Activate(ref Guid iid, int clsCtx, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object iface);
  }
  [ComImport, Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioSessionManager2 {
    int GetAudioSessionControl(IntPtr a, int b, out IntPtr c);
    int GetSimpleAudioVolume(IntPtr a, int b, out IntPtr c);
    int GetSessionEnumerator(out IAudioSessionEnumerator sessions);
  }
  [ComImport, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioSessionEnumerator {
    int GetCount(out int count);
    int GetSession(int index, out IAudioSessionControl2 session);
  }
  [ComImport, Guid("bfb7ff88-7239-4fc9-8fa2-07c950be9c6d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioSessionControl2 {
    int GetState(out int state);
    int GetDisplayName(out IntPtr name);
    int SetDisplayName(IntPtr a, IntPtr b);
    int GetIconPath(out IntPtr path);
    int SetIconPath(IntPtr a, IntPtr b);
    int GetGroupingParam(out Guid g);
    int SetGroupingParam(IntPtr a, IntPtr b);
    int RegisterAudioSessionNotification(IntPtr a);
    int UnregisterAudioSessionNotification(IntPtr a);
    int GetSessionIdentifier(out IntPtr id);
    int GetSessionInstanceIdentifier(out IntPtr id);
    int GetProcessId(out uint pid);
  }
  [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
  class MMDeviceEnumerator { }

  public static class Probe {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct PROCESSENTRY32W {
      public uint dwSize; public uint cntUsage; public uint th32ProcessID; public IntPtr th32DefaultHeapID;
      public uint th32ModuleID; public uint cntThreads; public uint th32ParentProcessID; public int pcPriClassBase;
      public uint dwFlags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szExeFile;
    }
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32FirstW(IntPtr snap, ref PROCESSENTRY32W e);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32NextW(IntPtr snap, ref PROCESSENTRY32W e);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
    [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll")] static extern bool GetProcessTimes(IntPtr h, out long creation, out long exit, out long kernel, out long user);
    delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr lParam);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr hwnd, uint cmd);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr hwnd, StringBuilder sb, int max);
    [DllImport("user32.dll")] static extern int GetWindowTextLengthW(IntPtr hwnd);

    static void Str(StringBuilder sb, string s) {
      sb.Append('"');
      foreach (char c in s) {
        if (c == '"' || c == '\\') sb.Append('\\').Append(c);
        else if (c < 0x20) sb.AppendFormat("\\u{0:x4}", (int)c);
        else sb.Append(c);
      }
      sb.Append('"');
    }

    /** Creation time in ms since 1601 (0 = unknown: protected/system
     * process). Lets the caller spot a ParentProcessId that was reused by a
     * newer, unrelated process. */
    static long CreatedMs(uint pid) {
      if (pid == 0) return 0;
      IntPtr h = OpenProcess(0x1000, false, pid); // PROCESS_QUERY_LIMITED_INFORMATION
      if (h == IntPtr.Zero) return 0;
      try {
        long c, e, k, u;
        return GetProcessTimes(h, out c, out e, out k, out u) ? c / 10000 : 0;
      } finally { CloseHandle(h); }
    }

    /** pid → main window, by .NET Framework's Process.MainWindowHandle rule:
     * the first visible, unowned top-level window in z-order. */
    static Dictionary<uint, IntPtr> MainWindows() {
      var map = new Dictionary<uint, IntPtr>();
      EnumWindows((h, l) => {
        if (IsWindowVisible(h) && GetWindow(h, 4) == IntPtr.Zero) { // GW_OWNER
          uint pid; GetWindowThreadProcessId(h, out pid);
          if (pid != 0 && !map.ContainsKey(pid)) map[pid] = h;
        }
        return true;
      }, IntPtr.Zero);
      return map;
    }

    /** Every non-expired session on every active render endpoint. */
    static List<string> Sessions() {
      var found = new List<string>();
      try {
        var en = (IMMDeviceEnumerator)new MMDeviceEnumerator();
        IMMDeviceCollection devs;
        if (en.EnumAudioEndpoints(0, 1, out devs) != 0) return found; // eRender, ACTIVE
        int n; devs.GetCount(out n);
        Guid iid = typeof(IAudioSessionManager2).GUID;
        for (int i = 0; i < n; i++) {
          try {
            IMMDevice dev; devs.Item(i, out dev);
            object o; dev.Activate(ref iid, 23, IntPtr.Zero, out o); // CLSCTX_ALL
            IAudioSessionEnumerator se; ((IAudioSessionManager2)o).GetSessionEnumerator(out se);
            int c; se.GetCount(out c);
            for (int j = 0; j < c; j++) {
              try {
                IAudioSessionControl2 s; se.GetSession(j, out s);
                uint pid; s.GetProcessId(out pid);
                int st; s.GetState(out st);
                if (pid != 0 && st != 2) found.Add(pid + ":" + st); // 2 = expired
              } catch { }
            }
          } catch { }
        }
      } catch { }
      return found;
    }

    public static string Snapshot() {
      IntPtr snap = CreateToolhelp32Snapshot(2, 0); // TH32CS_SNAPPROCESS
      if (snap == new IntPtr(-1)) throw new Exception("toolhelp snapshot failed");
      var sb = new StringBuilder("{\"procs\":[");
      try {
        var e = new PROCESSENTRY32W();
        e.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32W));
        bool first = true;
        for (bool ok = Process32FirstW(snap, ref e); ok; ok = Process32NextW(snap, ref e)) {
          if (!first) sb.Append(',');
          first = false;
          sb.Append("{\"ProcessId\":").Append(e.th32ProcessID)
            .Append(",\"ParentProcessId\":").Append(e.th32ParentProcessID)
            .Append(",\"Created\":").Append(CreatedMs(e.th32ProcessID))
            .Append(",\"Name\":");
          Str(sb, e.szExeFile);
          sb.Append('}');
        }
      } finally { CloseHandle(snap); }
      sb.Append("],\"windowed\":[");
      bool f = true;
      foreach (var pid in MainWindows().Keys) { if (!f) sb.Append(','); f = false; sb.Append(pid); }
      sb.Append("],\"audible\":[");
      f = true;
      foreach (var s in Sessions()) { if (!f) sb.Append(','); f = false; Str(sb, s); }
      sb.Append("]}");
      return sb.ToString();
    }

    public static string WindowByTitle(string title) {
      foreach (var kv in MainWindows()) {
        var b = new StringBuilder(GetWindowTextLengthW(kv.Value) + 1);
        GetWindowTextW(kv.Value, b, b.Capacity);
        if (b.ToString() != title) continue;
        string name;
        try { name = System.Diagnostics.Process.GetProcessById((int)kv.Key).ProcessName; } catch { continue; }
        var sb = new StringBuilder("{\"Id\":").Append(kv.Key).Append(",\"ProcessName\":");
        Str(sb, name);
        return sb.Append('}').ToString();
      }
      return "null";
    }
      /** One request per stdin line, one JSON line back; EOF (parent gone) exits.
     *   snap          → {"procs":[{ProcessId,ParentProcessId,Created,Name}],"windowed":[pid],"audible":["pid:state"]}
     *   window <b64>  → {"Id","ProcessName"} for the main window titled <utf-8 title>, or null */
    public static int Main() {
      // A game must always win the CPU over us.
      try { Process.GetCurrentProcess().PriorityClass = ProcessPriorityClass.BelowNormal; } catch { }
      var utf8 = new UTF8Encoding(false);
      var stdin = new StreamReader(Console.OpenStandardInput(), utf8);
      var stdout = new StreamWriter(Console.OpenStandardOutput(), utf8);
      stdout.NewLine = "\n";
      string line;
      while ((line = stdin.ReadLine()) != null) {
        string reply = "null";
        try {
          if (line == "snap") reply = Snapshot();
          else if (line.StartsWith("window ", StringComparison.Ordinal))
            reply = WindowByTitle(utf8.GetString(Convert.FromBase64String(line.Substring(7))));
        } catch { }
        stdout.WriteLine(reply);
        stdout.Flush();
      }
      return 0;
    }
  }
}
