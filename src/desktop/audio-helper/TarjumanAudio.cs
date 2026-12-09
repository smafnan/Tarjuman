// TarjumanAudio.exe: how the desktop app hears one program on Windows.
//
// Windows can hand over the sound of a single program together with everything that program
// started ("process loopback", Windows 10 version 2004 and newer). A calling app such as Zoom
// is heard this way without a screen share and without a second virtual cable, and Tarjuman's
// own voice is never part of it. Chromium offers this to web pages only for the whole
// computer, so the desktop app starts this small program instead.
//
// The Teams desktop app is the exception: its call reaches neither kind of process loopback
// (measured 2026-12-09 in Teams calls: the call's mixer entry moved, a capture of Teams, of its
// process that owns that entry, and of everything except one program all stayed at zero,
// while the output device's own loopback carried the call). Teams is therefore told to play
// the call on an output nobody listens to, and that output is captured whole: one named
// (--device), or the one the program's mixer entries play on, found while it runs (--follow).
// That output is never muted: Teams plays the call as silence on an output that is muted or
// turned all the way down (measured 2026-12-09 in a Teams call), so the helper only reports it.
//
//   TarjumanAudio apps    [--self PID] [--also a.exe,b.exe] [--state-file FILE]
//       One line of JSON on stdout: the programs that play sound, and those named by --also
//       that run without having played any yet (calling apps before the call).
//   TarjumanAudio capture (--include PID | --exclude PID | --device NAME) [--volume 0.02..1]
//                         [--state-file FILE]
//       The sound of that program (or of everything except it, or of everything that plays
//       on the output device of that name) on stdout, as 16-bit mono PCM at 48 kHz, until
//       stdin closes or says "quit". Events are JSON lines on stderr.
//       With --volume the program itself is turned down in the Windows mixer while it plays
//       ("volume 0.1" on stdin changes it), and gets its volume back when it falls silent and
//       when the capture ends. With --device, a "silenced" event says whenever the output is
//       muted, or turned all the way down, or no longer.
//   TarjumanAudio capture --follow a.exe [--avoid NAME] [--self PID]
//       Like --device, on the output where that program (and what it started) plays now,
//       never on the output named by --avoid nor on one where the process tree of --self
//       plays (Tarjuman's own voice). Sound starts once the program plays somewhere; it moves
//       along when the program moves to another output. An "output" event names the output
//       listened to, or, with "own":true, the avoided one the program plays on instead;
//       "silenced" events as with --device.
//   TarjumanAudio restore --state-file FILE
//       Give back the volume that a capture could not give back itself (it was killed, or
//       the program was closed while it played). Not while a capture is running.
//   TarjumanAudio measure (--include PID | --exclude PID | --device NAME) [--volume 0.02..1] [--seconds N]
//   TarjumanAudio set --include PID [--volume 0..1] [--mute on|off]
//       For checks and tests: the level of what a capture delivers, and the mixer of a program.
//
// Measured on Windows 11 (build 26200): what a capture delivers is the program's sound after
// its own mixer volume and mute, and before the volume of the loudspeakers. A muted program is
// therefore silent for Tarjuman too: it is turned down instead, and what was taken away is
// added back to the captured sound, which arrives as floating point and loses nothing by it.
// Also measured: Windows remembers a program's volume after the program has ended, and a
// volume set on an entry whose program is gone has no effect (the next start of the program
// was still turned down).
//
// Written in C# 5 for the compiler that is part of Windows (.NET Framework 4), like
// Tarjuman.exe before it: building the app needs no further toolchain.

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

// ---------------------------------------------------------------------------------------------
// Windows audio interfaces (only the methods used, in the order of their vtables)
// ---------------------------------------------------------------------------------------------

[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
class MMDeviceEnumerator
{
}

[ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDeviceEnumerator
{
    [PreserveSig]
    int EnumAudioEndpoints(int dataFlow, int stateMask, out IMMDeviceCollection devices);
}

[ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDeviceCollection
{
    [PreserveSig]
    int GetCount(out uint count);

    [PreserveSig]
    int Item(uint index, out IMMDevice device);
}

[ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDevice
{
    [PreserveSig]
    int Activate(ref Guid iid, int context, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object instance);

    [PreserveSig]
    int OpenPropertyStore(int access, out IPropertyStore store);
}

[ComImport, Guid("886d8eeb-8cf2-4446-8d02-cdba1dbdcf99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IPropertyStore
{
    [PreserveSig]
    int GetCount(out int count);

    [PreserveSig]
    int GetAt(int index, out PropertyKey key);

    [PreserveSig]
    int GetValue(ref PropertyKey key, out PropVariant value);
}

[StructLayout(LayoutKind.Sequential)]
struct PropertyKey
{
    public Guid Format;
    public int Id;
}

/// <summary>Only what a string property needs: its type and the pointer to its text.</summary>
[StructLayout(LayoutKind.Explicit, Size = 24)]
struct PropVariant
{
    [FieldOffset(0)] public short Type;
    [FieldOffset(8)] public IntPtr Pointer;
}

[ComImport, Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioEndpointVolume
{
    [PreserveSig] int RegisterControlChangeNotify(IntPtr notify);
    [PreserveSig] int UnregisterControlChangeNotify(IntPtr notify);
    [PreserveSig] int GetChannelCount(out uint count);
    [PreserveSig] int SetMasterVolumeLevel(float level, ref Guid context);
    [PreserveSig] int SetMasterVolumeLevelScalar(float level, ref Guid context);
    [PreserveSig] int GetMasterVolumeLevel(out float level);
    [PreserveSig] int GetMasterVolumeLevelScalar(out float level);
    [PreserveSig] int SetChannelVolumeLevel(uint channel, float level, ref Guid context);
    [PreserveSig] int SetChannelVolumeLevelScalar(uint channel, float level, ref Guid context);
    [PreserveSig] int GetChannelVolumeLevel(uint channel, out float level);
    [PreserveSig] int GetChannelVolumeLevelScalar(uint channel, out float level);
    [PreserveSig] int SetMute([MarshalAs(UnmanagedType.Bool)] bool mute, ref Guid context);
    [PreserveSig] int GetMute([MarshalAs(UnmanagedType.Bool)] out bool mute);
}

[ComImport, Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioSessionManager2
{
    [PreserveSig]
    int GetAudioSessionControl(IntPtr sessionGuid, int streamFlags, out IntPtr control);

    [PreserveSig]
    int GetSimpleAudioVolume(IntPtr sessionGuid, int streamFlags, out IntPtr volume);

    [PreserveSig]
    int GetSessionEnumerator(out IAudioSessionEnumerator sessions);
}

[ComImport, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioSessionEnumerator
{
    [PreserveSig]
    int GetCount(out int count);

    [PreserveSig]
    int GetSession(int index, out IAudioSessionControl2 session);
}

[ComImport, Guid("BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioSessionControl2
{
    [PreserveSig]
    int GetState(out int state);

    [PreserveSig]
    int GetDisplayName([MarshalAs(UnmanagedType.LPWStr)] out string name);

    [PreserveSig]
    int SetDisplayName([MarshalAs(UnmanagedType.LPWStr)] string name, ref Guid context);

    [PreserveSig]
    int GetIconPath([MarshalAs(UnmanagedType.LPWStr)] out string path);

    [PreserveSig]
    int SetIconPath([MarshalAs(UnmanagedType.LPWStr)] string path, ref Guid context);

    [PreserveSig]
    int GetGroupingParam(out Guid grouping);

    [PreserveSig]
    int SetGroupingParam(ref Guid grouping, ref Guid context);

    [PreserveSig]
    int RegisterAudioSessionNotification(IntPtr client);

    [PreserveSig]
    int UnregisterAudioSessionNotification(IntPtr client);

    [PreserveSig]
    int GetSessionIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string id);

    [PreserveSig]
    int GetSessionInstanceIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string id);

    [PreserveSig]
    int GetProcessId(out uint processId);

    [PreserveSig]
    int IsSystemSoundsSession();
}

[ComImport, Guid("87CE5498-68D6-44E5-9215-6DA47EF883D8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface ISimpleAudioVolume
{
    [PreserveSig]
    int SetMasterVolume(float level, ref Guid context);

    [PreserveSig]
    int GetMasterVolume(out float level);

    [PreserveSig]
    int SetMute([MarshalAs(UnmanagedType.Bool)] bool mute, ref Guid context);

    [PreserveSig]
    int GetMute([MarshalAs(UnmanagedType.Bool)] out bool mute);
}

[ComImport, Guid("1CB9AD4C-DBFA-4C32-B178-C2F568A703B2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioClient
{
    [PreserveSig]
    int Initialize(int shareMode, uint streamFlags, long bufferDuration, long periodicity, IntPtr format, IntPtr sessionGuid);

    [PreserveSig]
    int GetBufferSize(out uint frames);

    [PreserveSig]
    int GetStreamLatency(out long latency);

    [PreserveSig]
    int GetCurrentPadding(out uint frames);

    [PreserveSig]
    int IsFormatSupported(int shareMode, IntPtr format, out IntPtr closest);

    [PreserveSig]
    int GetMixFormat(out IntPtr format);

    [PreserveSig]
    int GetDevicePeriod(out long defaultPeriod, out long minimumPeriod);

    [PreserveSig]
    int Start();

    [PreserveSig]
    int Stop();

    [PreserveSig]
    int Reset();

    [PreserveSig]
    int SetEventHandle(IntPtr handle);

    [PreserveSig]
    int GetService(ref Guid iid, [MarshalAs(UnmanagedType.IUnknown)] out object service);
}

[ComImport, Guid("C8ADBD64-E71E-48A0-A4DE-185C395CD317"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioCaptureClient
{
    [PreserveSig]
    int GetBuffer(out IntPtr data, out uint frames, out uint flags, out ulong devicePosition, out ulong clockPosition);

    [PreserveSig]
    int ReleaseBuffer(uint frames);

    [PreserveSig]
    int GetNextPacketSize(out uint frames);
}

[ComImport, Guid("72A22D78-CDE4-431D-B8CC-843A71199B6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IActivateAudioInterfaceAsyncOperation
{
    [PreserveSig]
    int GetActivateResult(out int result, [MarshalAs(UnmanagedType.IUnknown)] out object activated);
}

[ComImport, Guid("41D949AB-9862-444A-80F6-C261334DA5EB"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IActivateAudioInterfaceCompletionHandler
{
    [PreserveSig]
    int ActivateCompleted(IActivateAudioInterfaceAsyncOperation operation);
}

// Windows refuses a completion handler that does not declare itself callable from any thread.
[ComImport, Guid("94EA2B94-E9CC-49E0-C0FF-EE64CA8F5B90"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAgileObject
{
}

[ComVisible(true), ClassInterface(ClassInterfaceType.None)]
sealed class ActivationHandler : IActivateAudioInterfaceCompletionHandler, IAgileObject
{
    public readonly ManualResetEvent Done = new ManualResetEvent(false);

    public int ActivateCompleted(IActivateAudioInterfaceAsyncOperation operation)
    {
        Done.Set();
        return 0;
    }
}

static class Native
{
    [DllImport("Mmdevapi.dll", ExactSpelling = true)]
    public static extern int ActivateAudioInterfaceAsync(
        [MarshalAs(UnmanagedType.LPWStr)] string device,
        ref Guid iid,
        IntPtr activationParams,
        IActivateAudioInterfaceCompletionHandler handler,
        out IActivateAudioInterfaceAsyncOperation operation);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint processId);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, EntryPoint = "Process32FirstW")]
    public static extern bool Process32First(IntPtr snapshot, ref ProcessEntry entry);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, EntryPoint = "Process32NextW")]
    public static extern bool Process32Next(IntPtr snapshot, ref ProcessEntry entry);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern IntPtr OpenProcess(uint access, bool inherit, uint processId);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool CloseHandle(IntPtr handle);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool GetProcessTimes(IntPtr process, out long creation, out long exit, out long kernel, out long user);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode, EntryPoint = "QueryFullProcessImageNameW")]
    public static extern bool QueryFullProcessImageName(IntPtr process, uint flags, StringBuilder name, ref uint size);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);

    [DllImport("ntdll.dll")]
    public static extern int RtlGetVersion(ref OsVersion version);

    public const uint SnapshotProcesses = 0x00000002;
    public const uint QueryLimitedInformation = 0x1000;
    public const uint Synchronize = 0x00100000;
    public static readonly IntPtr InvalidHandle = new IntPtr(-1);
}

[StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
struct ProcessEntry
{
    public uint Size;
    public uint Usage;
    public uint ProcessId;
    public IntPtr DefaultHeap;
    public uint ModuleId;
    public uint Threads;
    public uint ParentProcessId;
    public int Priority;
    public uint Flags;

    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
    public string ExeFile;
}

[StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
struct OsVersion
{
    public int Size;
    public int Major;
    public int Minor;
    public int Build;
    public int Platform;

    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)]
    public string ServicePack;

    public ushort ServicePackMajor;
    public ushort ServicePackMinor;
    public ushort SuiteMask;
    public byte ProductType;
    public byte Reserved;
}

// ---------------------------------------------------------------------------------------------
// Which process belongs to which program
// ---------------------------------------------------------------------------------------------

sealed class ProcessInfo
{
    public uint Id;
    public uint Parent;
    public string Exe;
    public long Created;
    public bool CreatedKnown;
}

/// <summary>The processes of this moment and who started whom.</summary>
sealed class ProcessTree
{
    // What starts programs without being part of them: a program found under one of these is
    // its own root.
    static readonly HashSet<string> Launchers = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        "explorer.exe", "svchost.exe", "services.exe", "sihost.exe", "wininit.exe", "winlogon.exe",
        "userinit.exe", "smss.exe", "csrss.exe", "system", "runtimebroker.exe", "dllhost.exe",
        "taskhostw.exe", "cmd.exe", "powershell.exe", "pwsh.exe", "conhost.exe", "openconsole.exe",
        "windowsterminal.exe", "bash.exe", "sh.exe", "wsl.exe",
    };

    readonly Dictionary<uint, ProcessInfo> processes = new Dictionary<uint, ProcessInfo>();

    public ProcessTree()
    {
        IntPtr snapshot = Native.CreateToolhelp32Snapshot(Native.SnapshotProcesses, 0);
        if (snapshot == Native.InvalidHandle) return;
        try
        {
            ProcessEntry entry = new ProcessEntry();
            entry.Size = (uint)Marshal.SizeOf(typeof(ProcessEntry));
            if (!Native.Process32First(snapshot, ref entry)) return;
            do
            {
                ProcessInfo info = new ProcessInfo();
                info.Id = entry.ProcessId;
                info.Parent = entry.ParentProcessId;
                info.Exe = entry.ExeFile ?? "";
                processes[info.Id] = info;
            }
            while (Native.Process32Next(snapshot, ref entry));
        }
        finally
        {
            Native.CloseHandle(snapshot);
        }
    }

    public IEnumerable<ProcessInfo> All
    {
        get { return processes.Values; }
    }

    public ProcessInfo Find(uint id)
    {
        ProcessInfo info;
        return processes.TryGetValue(id, out info) ? info : null;
    }

    void LoadCreated(ProcessInfo info)
    {
        if (info.CreatedKnown) return;
        info.CreatedKnown = true;
        IntPtr handle = Native.OpenProcess(Native.QueryLimitedInformation, false, info.Id);
        if (handle == IntPtr.Zero) return;
        try
        {
            long created, exit, kernel, user;
            if (Native.GetProcessTimes(handle, out created, out exit, out kernel, out user)) info.Created = created;
        }
        finally
        {
            Native.CloseHandle(handle);
        }
    }

    /// <summary>
    /// The process that started `child`, or null. Windows reuses process numbers: a "parent"
    /// that is younger than its child is another program that inherited the number.
    /// </summary>
    ProcessInfo ParentOf(ProcessInfo child)
    {
        if (child.Parent == 0 || child.Parent == child.Id) return null;
        ProcessInfo parent = Find(child.Parent);
        if (parent == null) return null;
        LoadCreated(child);
        LoadCreated(parent);
        if (child.Created != 0 && parent.Created != 0 && parent.Created > child.Created) return null;
        return parent;
    }

    public bool IsWithin(uint processId, uint root)
    {
        ProcessInfo current = Find(processId);
        for (int depth = 0; current != null && depth < 64; depth++)
        {
            if (current.Id == root) return true;
            current = ParentOf(current);
        }
        return false;
    }

    /// <summary>
    /// The program a process belongs to: its topmost ancestor that is not a launcher. One
    /// program can start another (a browser opens Zoom from a meeting link, an updater starts
    /// Discord): a program named in `programs` is always itself, whoever started it.
    /// </summary>
    public ProcessInfo RootOf(uint processId, ICollection<string> programs)
    {
        ProcessInfo current = Find(processId);
        ProcessInfo program = null;
        for (int depth = 0; current != null && depth < 64; depth++)
        {
            if (programs.Contains(current.Exe)) program = current;
            ProcessInfo parent = ParentOf(current);
            if (parent == null || Launchers.Contains(parent.Exe)) break;
            current = parent;
        }
        return program ?? current;
    }

    /// <summary>The name a person knows the program by, from its file, else its file name.</summary>
    public static string DisplayName(ProcessInfo info)
    {
        string fallback = info.Exe.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)
            ? info.Exe.Substring(0, info.Exe.Length - 4)
            : info.Exe;
        IntPtr handle = Native.OpenProcess(Native.QueryLimitedInformation, false, info.Id);
        if (handle == IntPtr.Zero) return fallback;
        try
        {
            StringBuilder path = new StringBuilder(1024);
            uint size = (uint)path.Capacity;
            if (!Native.QueryFullProcessImageName(handle, 0, path, ref size)) return fallback;
            string description = FileVersionInfo.GetVersionInfo(path.ToString()).FileDescription;
            return string.IsNullOrWhiteSpace(description) ? fallback : description.Trim();
        }
        catch (Exception)
        {
            return fallback;
        }
        finally
        {
            Native.CloseHandle(handle);
        }
    }
}

// ---------------------------------------------------------------------------------------------
// The Windows mixer: one entry per program and output device
// ---------------------------------------------------------------------------------------------

sealed class MixerSession
{
    public uint ProcessId;
    /// <summary>What Windows remembers the volume by: the same for every run of a program on a device.</summary>
    public string Identifier;
    /// <summary>This one entry. A program that runs twice has two with the same identifier.</summary>
    public string Instance;
    public bool Playing;
    public ISimpleAudioVolume Volume;
    /// <summary>The output it plays on, and the name Windows shows for that output.</summary>
    public IMMDevice Device;
    public string DeviceName;
}

static class Mixer
{
    const int Render = 0;
    const int ActiveDevices = 1;
    const int AllContexts = 23;
    const int SessionActive = 1;

    /// <summary>Every program's entry on every output device that is plugged in, without Windows' own sounds.</summary>
    public static List<MixerSession> Sessions()
    {
        List<MixerSession> found = new List<MixerSession>();
        IMMDeviceEnumerator enumerator = (IMMDeviceEnumerator)new MMDeviceEnumerator();
        IMMDeviceCollection devices;
        if (enumerator.EnumAudioEndpoints(Render, ActiveDevices, out devices) != 0) return found;
        uint deviceCount;
        devices.GetCount(out deviceCount);
        Guid managerId = typeof(IAudioSessionManager2).GUID;
        for (uint d = 0; d < deviceCount; d++)
        {
            IMMDevice device;
            if (devices.Item(d, out device) != 0) continue;
            string deviceName = Outputs.NameOf(device);
            object activated;
            if (device.Activate(ref managerId, AllContexts, IntPtr.Zero, out activated) != 0) continue;
            IAudioSessionEnumerator sessions;
            if (((IAudioSessionManager2)activated).GetSessionEnumerator(out sessions) != 0) continue;
            int count;
            sessions.GetCount(out count);
            for (int s = 0; s < count; s++)
            {
                IAudioSessionControl2 control;
                if (sessions.GetSession(s, out control) != 0) continue;
                // 0 = this is the entry of Windows' own sounds.
                if (control.IsSystemSoundsSession() == 0) continue;
                MixerSession session = new MixerSession();
                if (control.GetProcessId(out session.ProcessId) != 0 || session.ProcessId == 0) continue;
                int state;
                control.GetState(out state);
                session.Playing = state == SessionActive;
                control.GetSessionIdentifier(out session.Identifier);
                control.GetSessionInstanceIdentifier(out session.Instance);
                if (session.Instance == null) session.Instance = session.Identifier + "|" + session.ProcessId.ToString(CultureInfo.InvariantCulture);
                session.Volume = control as ISimpleAudioVolume;
                session.Device = device;
                session.DeviceName = deviceName;
                if (session.Volume != null) found.Add(session);
            }
        }
        return found;
    }
}

/// <summary>
/// Turns a program down in the Windows mixer while it plays, and gives it its volume back.
///
/// Windows remembers the volume per program, also after the program has ended, and nothing can
/// change it while the program has no entry in the mixer. So a program is only kept turned
/// down while its entry is playing: the moment it falls silent (the call ended) it gets its
/// volume back, and what could not be given back (the program was closed in the middle of a
/// sentence, or this process was killed) is noted in a file, for `Restore` to give back when
/// the program is seen again.
/// </summary>
sealed class Attenuator
{
    /// <summary>Lower than this, too little of the program is left to hear it by.</summary>
    public const float Lowest = 0.02f;

    sealed class Held
    {
        public string Identifier;
        public ISimpleAudioVolume Volume;
        /// <summary>The program's own volume, to give back.</summary>
        public float Original;
        /// <summary>It is turned down by us right now.</summary>
        public bool Lowered;
        public bool Seen;
    }

    readonly uint root;
    readonly string stateFile;
    /// <summary>The program's mixer entries, each by its own name (`MixerSession.Instance`).</summary>
    readonly Dictionary<string, Held> held = new Dictionary<string, Held>();
    /// <summary>Whether a process belongs to the program. Asked every few moments, and it does not change.</summary>
    readonly Dictionary<uint, bool> within = new Dictionary<uint, bool>();
    Guid context = Guid.Empty;

    public Attenuator(uint root, float level, string stateFile)
    {
        this.root = root;
        this.stateFile = stateFile;
        Level = Clamp(level);
    }

    public float Level { get; private set; }

    /// <summary>The number of mixer entries the program has at the moment.</summary>
    public int Count { get; private set; }

    /// <summary>
    /// True when the person has muted the program in the mixer, so that nothing can be heard
    /// of it: every entry that plays is muted, or, while none plays, every entry there is.
    /// </summary>
    public bool Muted { get; private set; }

    public static float Clamp(float level)
    {
        if (float.IsNaN(level)) return 1f;
        return Math.Max(Lowest, Math.Min(1f, level));
    }

    public void SetLevel(float level)
    {
        Level = Clamp(level);
        Apply();
    }

    bool Within(uint processId, ref ProcessTree tree)
    {
        bool known;
        if (within.TryGetValue(processId, out known)) return known;
        if (tree == null) tree = new ProcessTree();
        known = tree.IsWithin(processId, root);
        within[processId] = known;
        return known;
    }

    /// <summary>
    /// Brings every mixer entry of the program to where it belongs: turned down while it plays,
    /// at its own volume while it is silent. Called every few moments, because entries come
    /// and go: a call opens one when it starts, which can be after the capture did.
    /// </summary>
    public void Apply()
    {
        ProcessTree tree = null;
        int count = 0, playing = 0, muted = 0, playingMuted = 0;
        foreach (Held entry in held.Values) entry.Seen = false;
        foreach (MixerSession session in Mixer.Sessions())
        {
            if (session.Identifier == null || !Within(session.ProcessId, ref tree)) continue;
            count++;
            bool mute;
            if (session.Volume.GetMute(out mute) != 0) mute = false;
            if (mute) muted++;
            if (session.Playing)
            {
                playing++;
                if (mute) playingMuted++;
            }
            float current;
            if (session.Volume.GetMasterVolume(out current) != 0) continue;
            Held entry;
            if (!held.TryGetValue(session.Instance, out entry))
            {
                entry = new Held();
                entry.Identifier = session.Identifier;
                held[session.Instance] = entry;
            }
            entry.Volume = session.Volume;
            entry.Seen = true;
            if (session.Playing)
            {
                if (!entry.Lowered)
                {
                    // Noted before it is touched: if this process dies now, the note remains.
                    entry.Original = Remember(session.Identifier, current);
                    entry.Lowered = true;
                }
                // Also when someone moved the slider in the mixer meanwhile: the captured sound
                // is boosted by exactly what is taken away here, so the two must agree.
                if (Math.Abs(current - Level) > 0.004f) session.Volume.SetMasterVolume(Level, ref context);
            }
            else if (entry.Lowered && session.Volume.SetMasterVolume(entry.Original, ref context) == 0)
            {
                entry.Lowered = false;
                // A program that has just been closed still shows its entry for a moment, and
                // takes the volume without keeping it: its note stays.
                if (Running(session.ProcessId)) ForgetUnlessHeld(session.Identifier);
            }
        }
        // An entry that went while it was turned down: its program was closed, or let go of its
        // sound at once. Asked through what is left of it; whether Windows still listens cannot
        // be told, so the note stays for `Restore`.
        foreach (string instance in new List<string>(held.Keys))
        {
            Held entry = held[instance];
            if (entry.Seen) continue;
            if (entry.Lowered)
            {
                try { entry.Volume.SetMasterVolume(entry.Original, ref context); } catch (Exception) { }
            }
            held.Remove(instance);
        }
        Count = count;
        Muted = playing > 0 ? playingMuted == playing : count > 0 && muted == count;
    }

    /// <summary>
    /// Gives every entry its volume back. Only what can be seen to have it back is no longer
    /// owed: the entries of a running program that all report their own volume again.
    /// </summary>
    public void Release()
    {
        Dictionary<string, float> owed = new Dictionary<string, float>();
        foreach (Held entry in held.Values)
        {
            if (!entry.Lowered) continue;
            try { entry.Volume.SetMasterVolume(entry.Original, ref context); } catch (Exception) { }
            owed[entry.Identifier] = entry.Original;
        }
        held.Clear();
        if (owed.Count == 0) return;
        Dictionary<string, bool> back = new Dictionary<string, bool>();
        foreach (MixerSession session in Mixer.Sessions())
        {
            float original, current;
            if (session.Identifier == null || !owed.TryGetValue(session.Identifier, out original)) continue;
            if (!Running(session.ProcessId)) continue;
            bool own = session.Volume.GetMasterVolume(out current) == 0 && Math.Abs(current - original) <= 0.004f;
            bool before;
            back[session.Identifier] = back.TryGetValue(session.Identifier, out before) ? before && own : own;
        }
        foreach (KeyValuePair<string, bool> pair in back)
        {
            if (pair.Value) Forget(pair.Key);
        }
    }

    static bool Running(uint processId)
    {
        IntPtr handle = Native.OpenProcess(Native.Synchronize, false, processId);
        if (handle == IntPtr.Zero) return false;
        try
        {
            // 0 = the process has ended (its handle is signalled).
            return Native.WaitForSingleObject(handle, 0) != 0;
        }
        finally
        {
            Native.CloseHandle(handle);
        }
    }

    /// <summary>Nothing is owed to the program any more, unless another of its entries is still turned down.</summary>
    void ForgetUnlessHeld(string identifier)
    {
        foreach (Held entry in held.Values)
        {
            if (entry.Lowered && entry.Identifier == identifier) return;
        }
        Forget(identifier);
    }

    static Dictionary<string, float> ReadState(string stateFile)
    {
        Dictionary<string, float> state = new Dictionary<string, float>();
        if (stateFile == null || !File.Exists(stateFile)) return state;
        foreach (string line in File.ReadAllLines(stateFile, Encoding.UTF8))
        {
            int tab = line.IndexOf('\t');
            float original;
            if (tab <= 0 || !float.TryParse(line.Substring(0, tab), NumberStyles.Float, CultureInfo.InvariantCulture, out original)) continue;
            string identifier = line.Substring(tab + 1);
            // The first note of an entry is its true volume; a later one could be our own.
            if (identifier.Length > 0 && !state.ContainsKey(identifier)) state[identifier] = Math.Max(0f, Math.Min(1f, original));
        }
        return state;
    }

    static void WriteState(string stateFile, Dictionary<string, float> state)
    {
        if (state.Count == 0)
        {
            File.Delete(stateFile);
            return;
        }
        List<string> lines = new List<string>();
        foreach (KeyValuePair<string, float> entry in state)
        {
            lines.Add(entry.Value.ToString("R", CultureInfo.InvariantCulture) + "\t" + entry.Key);
        }
        string folder = Path.GetDirectoryName(stateFile);
        if (!string.IsNullOrEmpty(folder)) Directory.CreateDirectory(folder);
        File.WriteAllLines(stateFile, lines.ToArray(), new UTF8Encoding(false));
    }

    /// <summary>The volume to give back to an entry: what was noted for it before, else `current`, which is noted now.</summary>
    float Remember(string identifier, float current)
    {
        if (stateFile == null) return current;
        try
        {
            Dictionary<string, float> state = ReadState(stateFile);
            float noted;
            if (state.TryGetValue(identifier, out noted)) return noted;
            state[identifier] = current;
            WriteState(stateFile, state);
        }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
        return current;
    }

    /// <summary>The entry has its volume back: nothing is owed to it any more.</summary>
    void Forget(string identifier)
    {
        if (stateFile == null) return;
        try
        {
            Dictionary<string, float> state = ReadState(stateFile);
            if (state.Remove(identifier)) WriteState(stateFile, state);
        }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
    }

    /// <summary>
    /// Gives every program noted in the file its volume back, if it has a mixer entry now.
    /// Programs without one stay noted: Windows keeps their volume until they are seen again.
    /// Not to be called while a capture is running: it would undo what that capture holds.
    /// </summary>
    public static void Restore(string stateFile)
    {
        if (stateFile == null || !File.Exists(stateFile)) return;
        try
        {
            Dictionary<string, float> state = ReadState(stateFile);
            if (state.Count > 0)
            {
                Guid context = Guid.Empty;
                HashSet<string> back = new HashSet<string>();
                foreach (MixerSession session in Mixer.Sessions())
                {
                    float original;
                    if (session.Identifier == null || !state.TryGetValue(session.Identifier, out original)) continue;
                    // A program that runs twice has two entries under one note: both get it.
                    if (session.Volume.SetMasterVolume(original, ref context) == 0 && Running(session.ProcessId)) back.Add(session.Identifier);
                }
                foreach (string identifier in back) state.Remove(identifier);
            }
            WriteState(stateFile, state);
        }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
    }
}

// ---------------------------------------------------------------------------------------------
// Output devices, by the name Windows shows for them
// ---------------------------------------------------------------------------------------------

static class Outputs
{
    const int Render = 0;
    const int ActiveDevices = 1;
    static readonly PropertyKey FriendlyName = new PropertyKey
    {
        Format = new Guid("a45c254e-df1c-4efd-8020-67d146a850e0"),
        Id = 14,
    };

    public static string NameOf(IMMDevice device)
    {
        IPropertyStore store;
        if (device.OpenPropertyStore(0, out store) != 0) return null;
        PropertyKey key = FriendlyName;
        PropVariant value;
        if (store.GetValue(ref key, out value) != 0 || value.Pointer == IntPtr.Zero) return null;
        return Marshal.PtrToStringUni(value.Pointer);
    }

    /// <summary>The plugged-in output of that name (the page knows devices by the same name).</summary>
    public static IMMDevice Find(string name)
    {
        IMMDeviceEnumerator enumerator = (IMMDeviceEnumerator)new MMDeviceEnumerator();
        IMMDeviceCollection devices;
        if (enumerator.EnumAudioEndpoints(Render, ActiveDevices, out devices) != 0)
            throw new HelperException("The output devices could not be listed", 0);
        uint count;
        devices.GetCount(out count);
        for (uint i = 0; i < count; i++)
        {
            IMMDevice device;
            if (devices.Item(i, out device) != 0) continue;
            string found = NameOf(device);
            if (found != null && string.Equals(found.Trim(), name.Trim(), StringComparison.OrdinalIgnoreCase)) return device;
        }
        throw new HelperException("The output \"" + name + "\" is not plugged in", 0);
    }

    public static IAudioEndpointVolume Volume(IMMDevice device)
    {
        Guid id = typeof(IAudioEndpointVolume).GUID;
        object activated;
        if (device.Activate(ref id, 1, IntPtr.Zero, out activated) != 0) return null;
        return (IAudioEndpointVolume)activated;
    }
}

/// <summary>
/// Whether an output is muted or turned all the way down. Teams then plays the call there as
/// silence, also to the output's own loopback (measured), so it has to be said.
/// </summary>
sealed class OutputSilence
{
    readonly IAudioEndpointVolume volume;
    bool reported;

    public OutputSilence(IMMDevice device)
    {
        volume = Outputs.Volume(device);
    }

    public bool Silenced
    {
        get
        {
            bool muted;
            float level;
            if (volume == null) return false;
            if (volume.GetMute(out muted) == 0 && muted) return true;
            return volume.GetMasterVolumeLevelScalar(out level) == 0 && level < 0.005f;
        }
    }

    /// <summary>True when it changed since the last time asked; the first time, only if silenced.</summary>
    public bool Changed(out bool silenced)
    {
        silenced = Silenced;
        if (silenced == reported) return false;
        reported = silenced;
        return true;
    }
}

// ---------------------------------------------------------------------------------------------
// The capture itself
// ---------------------------------------------------------------------------------------------

sealed class LoopbackCapture
{
    public const int Rate = 48000;
    const int Channels = 2;
    const uint Loopback = 0x00020000;
    const uint EventCallback = 0x00040000;
    const uint ConvertFormat = 0x80000000;
    const uint ConvertQuality = 0x08000000;
    const uint SilentPacket = 0x2;
    const int DeviceInvalidated = unchecked((int)0x88890004);

    readonly IAudioClient client;
    readonly IAudioCaptureClient capture;
    readonly AutoResetEvent ready = new AutoResetEvent(false);
    readonly bool floating;
    float[] floats = new float[0];
    byte[] integers = new byte[0];
    float[] mixed = new float[0];
    byte[] mono = new byte[0];

    /// <summary>What the captured sound is multiplied by: what the mixer took away from it.</summary>
    public volatile float Gain = 1f;

    /// <summary>One program and what it started, or everything except them.</summary>
    public LoopbackCapture(uint processId, bool exclude)
        : this(() => Activate(processId, exclude))
    {
    }

    /// <summary>Everything that plays on one output device.</summary>
    public LoopbackCapture(IMMDevice device)
        : this(() => ActivateOutput(device))
    {
    }

    LoopbackCapture(Func<IAudioClient> activate)
    {
        // Floating point first: sound that was turned down in the mixer keeps all its detail.
        IAudioClient candidate = activate();
        bool asFloat = true;
        int result = Initialize(candidate, true);
        if (result != 0)
        {
            candidate = activate();
            asFloat = false;
            result = Initialize(candidate, false);
            if (result != 0) throw new HelperException("Windows refused the capture format", result);
        }
        client = candidate;
        floating = asFloat;
        Check(client.SetEventHandle(ready.SafeWaitHandle.DangerousGetHandle()), "SetEventHandle");
        Guid captureId = typeof(IAudioCaptureClient).GUID;
        object service;
        Check(client.GetService(ref captureId, out service), "GetService");
        capture = (IAudioCaptureClient)service;
        Check(client.Start(), "Start");
    }

    static int Initialize(IAudioClient client, bool asFloat)
    {
        int bits = asFloat ? 32 : 16;
        IntPtr format = Marshal.AllocCoTaskMem(18);
        try
        {
            Marshal.WriteInt16(format, 0, (short)(asFloat ? 3 : 1));
            Marshal.WriteInt16(format, 2, Channels);
            Marshal.WriteInt32(format, 4, Rate);
            Marshal.WriteInt32(format, 8, Rate * Channels * bits / 8);
            Marshal.WriteInt16(format, 12, (short)(Channels * bits / 8));
            Marshal.WriteInt16(format, 14, (short)bits);
            Marshal.WriteInt16(format, 16, 0);
            // 200 ms of room: this process is not a real-time one.
            return client.Initialize(0, Loopback | EventCallback | ConvertFormat | ConvertQuality, 2000000, 0, format, IntPtr.Zero);
        }
        finally
        {
            Marshal.FreeCoTaskMem(format);
        }
    }

    static void Check(int result, string what)
    {
        if (result != 0) throw new HelperException("The capture could not start (" + what + ")", result);
    }

    static IAudioClient ActivateOutput(IMMDevice device)
    {
        Guid clientId = typeof(IAudioClient).GUID;
        object activated;
        int result = device.Activate(ref clientId, 1, IntPtr.Zero, out activated);
        if (result != 0 || activated == null) throw new HelperException("Windows refused to capture this output", result);
        return (IAudioClient)activated;
    }

    static IAudioClient Activate(uint processId, bool exclude)
    {
        // AUDIOCLIENT_ACTIVATION_PARAMS: process loopback, the process, with or without its tree.
        IntPtr parameters = Marshal.AllocCoTaskMem(12);
        // PROPVARIANT holding them as a blob (64-bit layout: type, length at 8, pointer at 16).
        IntPtr variant = Marshal.AllocCoTaskMem(24);
        try
        {
            Marshal.WriteInt32(parameters, 0, 1);
            Marshal.WriteInt32(parameters, 4, unchecked((int)processId));
            Marshal.WriteInt32(parameters, 8, exclude ? 1 : 0);
            for (int i = 0; i < 24; i++) Marshal.WriteByte(variant, i, 0);
            Marshal.WriteInt16(variant, 0, 65);
            Marshal.WriteInt32(variant, 8, 12);
            Marshal.WriteIntPtr(variant, 16, parameters);

            ActivationHandler handler = new ActivationHandler();
            IActivateAudioInterfaceAsyncOperation operation;
            Guid clientId = typeof(IAudioClient).GUID;
            int started = Native.ActivateAudioInterfaceAsync("VAD\\Process_Loopback", ref clientId, variant, handler, out operation);
            if (started != 0) throw new HelperException("This Windows cannot capture the sound of one program", started);
            if (!handler.Done.WaitOne(10000)) throw new HelperException("Windows did not answer the capture request", 0);
            int result;
            object activated;
            operation.GetActivateResult(out result, out activated);
            if (result != 0 || activated == null) throw new HelperException("Windows refused to capture this program", result);
            return (IAudioClient)activated;
        }
        finally
        {
            Marshal.FreeCoTaskMem(variant);
            Marshal.FreeCoTaskMem(parameters);
        }
    }

    /// <summary>
    /// Waits up to `milliseconds` for sound and hands every packet to `sink` as 16-bit mono.
    /// Windows delivers nothing while the program is quiet.
    /// </summary>
    public void Pump(int milliseconds, Action<byte[], int> sink)
    {
        ready.WaitOne(milliseconds);
        while (true)
        {
            uint next;
            int asked = capture.GetNextPacketSize(out next);
            // An output that was unplugged delivers nothing ever again: say so instead of going quiet.
            if (asked == DeviceInvalidated) throw new HelperException("The output was unplugged or switched off", asked);
            if (asked != 0 || next == 0) return;
            IntPtr data;
            uint packet, flags;
            ulong position, clock;
            if (capture.GetBuffer(out data, out packet, out flags, out position, out clock) != 0) return;
            int frames = (int)packet;
            if (mixed.Length < frames)
            {
                mixed = new float[frames];
                mono = new byte[frames * 2];
                floats = new float[frames * Channels];
                integers = new byte[frames * Channels * 2];
            }
            bool silent = (flags & SilentPacket) != 0;
            if (!silent)
            {
                if (floating) Marshal.Copy(data, floats, 0, frames * Channels);
                else Marshal.Copy(data, integers, 0, frames * Channels * 2);
            }
            capture.ReleaseBuffer(packet);

            // Both ears into one, as a fraction of full scale.
            float peak = 0f;
            for (int f = 0; f < frames; f++)
            {
                float value;
                if (silent)
                {
                    value = 0f;
                }
                else if (floating)
                {
                    value = (floats[f * 2] + floats[f * 2 + 1]) * 0.5f;
                }
                else
                {
                    int i = f * 4;
                    int left = (short)(integers[i] | (integers[i + 1] << 8));
                    int right = (short)(integers[i + 2] | (integers[i + 3] << 8));
                    value = (left + right) / 65536f;
                }
                mixed[f] = value;
                float size = Math.Abs(value);
                if (size > peak) peak = size;
            }
            // Never past full scale. Sound that the mixer did turn down cannot get there, so it
            // keeps its exact level; a mixer entry that just appeared and is still at full
            // volume would be driven far past it for the moment until it is turned down too.
            float gain = Gain;
            if (peak * gain > 1f) gain = 1f / peak;
            for (int f = 0; f < frames; f++)
            {
                float scaled = mixed[f] * gain * 32768f;
                int sample = scaled >= 32767f ? 32767 : scaled <= -32768f ? -32768 : (int)Math.Round(scaled);
                mono[f * 2] = (byte)sample;
                mono[f * 2 + 1] = (byte)(sample >> 8);
            }
            sink(mono, frames * 2);
        }
    }

    public void Stop()
    {
        try { client.Stop(); } catch (Exception) { }
    }
}

sealed class HelperException : Exception
{
    public readonly int Code;

    public HelperException(string message, int code)
        : base(code == 0 ? message : message + " (0x" + code.ToString("X8") + ")")
    {
        Code = code;
    }
}

// ---------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------

static class Program
{
    static readonly CultureInfo Plain = CultureInfo.InvariantCulture;
    static volatile bool stopping;

    [MTAThread]
    static int Main(string[] args)
    {
        try
        {
            string command = args.Length > 0 ? args[0] : "";
            Dictionary<string, string> options = Options(args);
            switch (command)
            {
                case "apps": return Apps(options);
                case "capture": return Capture(options);
                case "restore": Attenuator.Restore(Option(options, "state-file")); return 0;
                case "measure": return Measure(options);
                case "set": return Set(options);
                default:
                    Console.Error.WriteLine("Usage: TarjumanAudio apps|capture|restore|measure|set (see the source for the options)");
                    return 64;
            }
        }
        catch (HelperException error)
        {
            Event("error", "message", error.Message);
            return 2;
        }
        catch (Exception error)
        {
            Event("error", "message", error.GetType().Name + ": " + error.Message);
            return 2;
        }
    }

    static Dictionary<string, string> Options(string[] args)
    {
        Dictionary<string, string> options = new Dictionary<string, string>();
        for (int i = 1; i < args.Length; i++)
        {
            if (!args[i].StartsWith("--", StringComparison.Ordinal)) continue;
            string name = args[i].Substring(2);
            bool hasValue = i + 1 < args.Length && !args[i + 1].StartsWith("--", StringComparison.Ordinal);
            options[name] = hasValue ? args[++i] : "";
        }
        return options;
    }

    static string Option(Dictionary<string, string> options, string name)
    {
        string value;
        return options.TryGetValue(name, out value) && value.Length > 0 ? value : null;
    }

    static uint ProcessOption(Dictionary<string, string> options, string name)
    {
        uint id;
        string value = Option(options, name);
        return value != null && uint.TryParse(value, NumberStyles.None, Plain, out id) ? id : 0;
    }

    static int WindowsBuild()
    {
        OsVersion version = new OsVersion();
        version.Size = Marshal.SizeOf(typeof(OsVersion));
        return Native.RtlGetVersion(ref version) == 0 ? version.Build : 0;
    }

    // ---- apps ---------------------------------------------------------------------------

    sealed class AppEntry
    {
        public ProcessInfo Root;
        public int Sessions;
        public bool Playing;
    }

    static int Apps(Dictionary<string, string> options)
    {
        Attenuator.Restore(Option(options, "state-file"));
        uint self = ProcessOption(options, "self");
        HashSet<string> also = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (string exe in (Option(options, "also") ?? "").Split(',')) if (exe.Trim().Length > 0) also.Add(exe.Trim());

        ProcessTree tree = new ProcessTree();
        Dictionary<uint, AppEntry> apps = new Dictionary<uint, AppEntry>();
        foreach (MixerSession session in Mixer.Sessions())
        {
            if (self != 0 && tree.IsWithin(session.ProcessId, self)) continue;
            ProcessInfo root = tree.RootOf(session.ProcessId, also);
            if (root == null) continue;
            AppEntry entry;
            if (!apps.TryGetValue(root.Id, out entry))
            {
                entry = new AppEntry();
                entry.Root = root;
                apps[root.Id] = entry;
            }
            entry.Sessions++;
            entry.Playing |= session.Playing;
        }
        // Calling apps that run but have not played anything yet: they have no mixer entry.
        foreach (ProcessInfo process in tree.All)
        {
            if (!also.Contains(process.Exe)) continue;
            ProcessInfo root = tree.RootOf(process.Id, also);
            if (root == null || apps.ContainsKey(root.Id)) continue;
            if (self != 0 && tree.IsWithin(root.Id, self)) continue;
            AppEntry entry = new AppEntry();
            entry.Root = root;
            apps[root.Id] = entry;
        }

        int build = WindowsBuild();
        StringBuilder json = new StringBuilder();
        json.Append("{\"build\":").Append(build.ToString(Plain));
        // Version 2004 of Windows 10 is the first that captures the sound of one program.
        json.Append(",\"supported\":").Append(build >= 19041 ? "true" : "false");
        json.Append(",\"apps\":[");
        bool first = true;
        foreach (AppEntry entry in apps.Values)
        {
            if (!first) json.Append(',');
            first = false;
            json.Append("{\"pid\":").Append(entry.Root.Id.ToString(Plain));
            json.Append(",\"exe\":").Append(Quote(entry.Root.Exe));
            json.Append(",\"name\":").Append(Quote(ProcessTree.DisplayName(entry.Root)));
            json.Append(",\"sessions\":").Append(entry.Sessions.ToString(Plain));
            json.Append(",\"playing\":").Append(entry.Playing ? "true" : "false").Append('}');
        }
        json.Append("]}");
        Console.Out.WriteLine(json.ToString());
        return 0;
    }

    // ---- capture --------------------------------------------------------------------------

    static readonly Queue<string> commands = new Queue<string>();

    static string NextCommand()
    {
        lock (commands)
        {
            return commands.Count > 0 ? commands.Dequeue() : null;
        }
    }

    static bool LevelOption(Dictionary<string, string> options, out float level)
    {
        level = 1f;
        string value = Option(options, "volume");
        return value != null && float.TryParse(value, NumberStyles.Float, Plain, out level);
    }

    /// <summary>What is captured: a program (`include`), everything except one (`exclude`), or an output (`device`).</summary>
    static void Targets(Dictionary<string, string> options, string command, out uint include, out uint exclude, out IMMDevice device)
    {
        include = ProcessOption(options, "include");
        exclude = ProcessOption(options, "exclude");
        string name = Option(options, "device");
        int given = (include != 0 ? 1 : 0) + (exclude != 0 ? 1 : 0) + (string.IsNullOrEmpty(name) ? 0 : 1);
        if (given != 1) throw new HelperException(command + " needs one of --include PID, --exclude PID, --device NAME", 0);
        device = string.IsNullOrEmpty(name) ? null : Outputs.Find(name);
    }

    static LoopbackCapture Open(uint include, uint exclude, IMMDevice device)
    {
        return device != null ? new LoopbackCapture(device) : new LoopbackCapture(include != 0 ? include : exclude, include == 0);
    }

    static int Capture(Dictionary<string, string> options)
    {
        if (Option(options, "follow") != null) return Follow(options);
        uint include, exclude;
        IMMDevice device;
        Targets(options, "capture", out include, out exclude, out device);
        string stateFile = Option(options, "state-file");

        IntPtr target = IntPtr.Zero;
        if (include != 0)
        {
            target = Native.OpenProcess(Native.Synchronize, false, include);
            if (target == IntPtr.Zero) throw new HelperException("The program is not running", 0);
        }

        // Turning down applies to one program: with --exclude or --device there is none to turn down.
        float level;
        Attenuator attenuator = include != 0 && LevelOption(options, out level) ? new Attenuator(include, level, stateFile) : null;
        OutputSilence silence = device != null ? new OutputSilence(device) : null;
        string deviceName = Option(options, "device");
        LoopbackCapture capture = Open(include, exclude, device);
        Stream output = Console.OpenStandardOutput();
        string reason = "stopped";
        ListenForCommands();

        try
        {
            if (attenuator != null)
            {
                attenuator.Apply();
                capture.Gain = 1f / attenuator.Level;
            }
            Event("started", "rate", LoopbackCapture.Rate, "channels", 1, "format", "s16le");
            Stopwatch clock = Stopwatch.StartNew();
            long nextCheck = 0;
            long boostAt = -1;
            float boost = 1f;
            int reportedEntries = -1;
            bool reportedMuted = false;
            while (!stopping)
            {
                capture.Pump(100, delegate(byte[] data, int length)
                {
                    output.Write(data, 0, length);
                });
                output.Flush();
                long now = clock.ElapsedMilliseconds;
                if (boostAt >= 0 && now >= boostAt)
                {
                    capture.Gain = boost;
                    boostAt = -1;
                }

                // A slider that is being dragged sends many: only where it is now counts.
                string command = null;
                for (string next = NextCommand(); next != null; next = NextCommand()) command = next;
                float wanted;
                if (command != null && attenuator != null && command.StartsWith("volume ", StringComparison.Ordinal) &&
                    float.TryParse(command.Substring(7), NumberStyles.Float, Plain, out wanted))
                {
                    wanted = Attenuator.Clamp(wanted);
                    if (wanted < attenuator.Level)
                    {
                        // Quieter: the mixer follows a moment later. Boosting at once would
                        // make that moment far too loud; boosting late only makes it quiet.
                        attenuator.SetLevel(wanted);
                        boost = 1f / wanted;
                        boostAt = now + 80;
                    }
                    else
                    {
                        capture.Gain = 1f / wanted;
                        boostAt = -1;
                        attenuator.SetLevel(wanted);
                    }
                    nextCheck = now + 150;
                }

                if (now < nextCheck) continue;
                nextCheck = now + 150;
                bool silenced;
                if (silence != null && silence.Changed(out silenced)) Event("silenced", "name", deviceName, "silenced", silenced);
                if (target != IntPtr.Zero && Native.WaitForSingleObject(target, 0) == 0)
                {
                    reason = "exited";
                    break;
                }
                if (attenuator == null) continue;
                attenuator.Apply();
                if (attenuator.Count != reportedEntries || attenuator.Muted != reportedMuted)
                {
                    reportedEntries = attenuator.Count;
                    reportedMuted = attenuator.Muted;
                    Event("mixer", "entries", reportedEntries, "muted", reportedMuted);
                }
            }
        }
        catch (IOException)
        {
            // Nobody reads the sound any more.
            reason = "closed";
        }
        finally
        {
            capture.Stop();
            if (attenuator != null) attenuator.Release();
            if (target != IntPtr.Zero) Native.CloseHandle(target);
        }
        Event("ended", "reason", reason);
        return reason == "exited" ? 3 : 0;
    }

    static void ListenForCommands()
    {
        Console.CancelKeyPress += delegate(object sender, ConsoleCancelEventArgs e)
        {
            e.Cancel = true;
            stopping = true;
        };
        Thread reader = new Thread(delegate()
        {
            try
            {
                string line;
                while ((line = Console.In.ReadLine()) != null)
                {
                    line = line.Trim();
                    if (line == "quit") break;
                    lock (commands) commands.Enqueue(line);
                }
            }
            catch (IOException) { }
            // The app that started this is gone, or said so: nothing may stay turned down.
            stopping = true;
        });
        reader.IsBackground = true;
        reader.Start();
    }

    /// <summary>Where a program plays right now.</summary>
    sealed class Whereabouts
    {
        /// <summary>Outputs it may be listened to on, one entry of it on each.</summary>
        public readonly List<MixerSession> Allowed = new List<MixerSession>();
        /// <summary>Outputs it plays on that Tarjuman's own voice plays on too.</summary>
        public readonly List<string> Avoided = new List<string>();

        public bool AllowedHas(string name)
        {
            return Allowed.Exists(delegate(MixerSession session) { return SameName(session.DeviceName, name); });
        }
    }

    static bool SameName(string a, string b)
    {
        return a != null && b != null && string.Equals(a.Trim(), b.Trim(), StringComparison.OrdinalIgnoreCase);
    }

    /// <summary>
    /// The processes as last listed. Listing them all is most of what a look costs (about 18 ms
    /// against 4.5 ms for the mixer entries, measured), so they are listed again only when the
    /// processes that have mixer entries are not the same as at the last look.
    /// </summary>
    static ProcessTree knownTree;
    static string knownEntries;

    static Whereabouts Locate(string exe, string avoid, uint self)
    {
        Whereabouts found = new Whereabouts();
        HashSet<string> program = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { exe };
        List<MixerSession> sessions = Mixer.Sessions();
        List<uint> ids = new List<uint>();
        foreach (MixerSession session in sessions) ids.Add(session.ProcessId);
        ids.Sort();
        string entries = string.Join(",", ids);
        if (knownTree == null || entries != knownEntries)
        {
            knownTree = new ProcessTree();
            knownEntries = entries;
        }
        ProcessTree tree = knownTree;
        // Where Tarjuman plays (the translation, the voice it sends into the call) it would hear
        // itself. Not this process: listening to an output gives it an entry there too.
        uint me = (uint)Process.GetCurrentProcess().Id;
        List<string> own = new List<string>();
        if (avoid != null) own.Add(avoid);
        foreach (MixerSession session in sessions)
        {
            if (self == 0 || session.ProcessId == me || session.DeviceName == null) continue;
            if (tree.IsWithin(session.ProcessId, self)) own.Add(session.DeviceName);
        }
        foreach (MixerSession session in sessions)
        {
            // Entries stay listed after a call; only one that plays tells where the call is.
            if (!session.Playing || session.DeviceName == null) continue;
            ProcessInfo root = tree.RootOf(session.ProcessId, program);
            if (root == null || !string.Equals(root.Exe, exe, StringComparison.OrdinalIgnoreCase)) continue;
            string name = session.DeviceName;
            if (own.Exists(delegate(string avoided) { return SameName(avoided, name); }))
            {
                if (!found.Avoided.Exists(delegate(string known) { return SameName(known, name); })) found.Avoided.Add(name);
            }
            else if (!found.AllowedHas(name))
            {
                found.Allowed.Add(session);
            }
        }
        return found;
    }

    /// <summary>
    /// capture --follow: listens to the output a program plays on, found while it runs. Teams
    /// opens its call's entries on the output chosen as its Speaker only when the call starts,
    /// so the capture is usually started before there is anything to find.
    /// </summary>
    static int Follow(Dictionary<string, string> options)
    {
        string exe = Option(options, "follow");
        string avoid = Option(options, "avoid");
        uint self = ProcessOption(options, "self");
        // Long enough for a chime on the headset at the start of a call to be over before the
        // call itself starts on its own output; short against a call that is lost meanwhile.
        const long OwnPatienceMs = 4000;
        const long LookEveryMs = 500;

        Stream output = Console.OpenStandardOutput();
        LoopbackCapture capture = null;
        OutputSilence silence = null;
        string current = null;
        string reportedOwn = null;
        long ownSince = -1;
        string reason = "stopped";
        Action<byte[], int> write = delegate(byte[] data, int length) { output.Write(data, 0, length); };
        Action leave = delegate()
        {
            if (capture != null) capture.Stop();
            capture = null;
            silence = null;
            current = null;
        };
        ListenForCommands();

        try
        {
            Event("started", "rate", LoopbackCapture.Rate, "channels", 1, "format", "s16le");
            Stopwatch clock = Stopwatch.StartNew();
            long nextLook = 0;
            long looks = 0;
            while (!stopping)
            {
                if (capture != null)
                {
                    try
                    {
                        capture.Pump(100, write);
                    }
                    catch (HelperException)
                    {
                        // Unplugged or switched off: the program is looked for again.
                        leave();
                    }
                    output.Flush();
                }
                else
                {
                    Thread.Sleep(100);
                }
                NextCommand();

                long now = clock.ElapsedMilliseconds;
                if (now < nextLook) continue;
                nextLook = now + LookEveryMs;
                // Each look opens Windows audio objects for every output's entries, and their
                // handles go only when they are collected; with so little else allocated here
                // that takes long (handles grew by about 550 a minute, measured).
                if (++looks % 20 == 0)
                {
                    GC.Collect();
                    GC.WaitForPendingFinalizers();
                }
                Whereabouts where = Locate(exe, avoid, self);
                bool silenced;
                if (silence != null && silence.Changed(out silenced)) Event("silenced", "name", current, "silenced", silenced);
                if (current != null && where.AllowedHas(current)) continue;
                if (where.Allowed.Count > 0)
                {
                    MixerSession next = where.Allowed[0];
                    leave();
                    try
                    {
                        capture = new LoopbackCapture(next.Device);
                    }
                    catch (HelperException)
                    {
                        // Gone between looking and opening: looked for again next time.
                        continue;
                    }
                    current = next.DeviceName.Trim();
                    silence = new OutputSilence(next.Device);
                    ownSince = -1;
                    reportedOwn = null;
                    Event("output", "name", current, "own", false);
                    continue;
                }
                // Playing only where Tarjuman's own voice plays, for longer than a chime: said
                // once.
                if (where.Avoided.Count == 0)
                {
                    ownSince = -1;
                    continue;
                }
                if (ownSince < 0) ownSince = now;
                if (now - ownSince >= OwnPatienceMs && !SameName(reportedOwn, where.Avoided[0]))
                {
                    reportedOwn = where.Avoided[0].Trim();
                    Event("output", "name", reportedOwn, "own", true);
                }
            }
        }
        catch (IOException)
        {
            // Nobody reads the sound any more.
            reason = "closed";
        }
        finally
        {
            leave();
        }
        Event("ended", "reason", reason);
        return 0;
    }

    // ---- measure and set (checks and tests) ---------------------------------------------

    static int Measure(Dictionary<string, string> options)
    {
        uint include, exclude;
        IMMDevice device;
        Targets(options, "measure", out include, out exclude, out device);
        double seconds;
        if (!double.TryParse(Option(options, "seconds") ?? "2", NumberStyles.Float, Plain, out seconds)) seconds = 2;

        float level;
        Attenuator attenuator = include != 0 && LevelOption(options, out level) ? new Attenuator(include, level, null) : null;
        LoopbackCapture capture = Open(include, exclude, device);
        long frames = 0;
        double squares = 0;
        int peak = 0;
        int packets = 0;
        try
        {
            if (attenuator != null)
            {
                attenuator.Apply();
                capture.Gain = 1f / attenuator.Level;
                // Until the mixer has followed, and what was captured before is thrown away.
                Thread.Sleep(300);
                capture.Pump(0, delegate(byte[] data, int length) { });
            }
            Stopwatch clock = Stopwatch.StartNew();
            while (clock.Elapsed.TotalSeconds < seconds)
            {
                capture.Pump(50, delegate(byte[] data, int length)
                {
                    packets++;
                    for (int i = 0; i < length; i += 2)
                    {
                        int sample = (short)(data[i] | (data[i + 1] << 8));
                        squares += (double)sample * sample;
                        if (Math.Abs(sample) > peak) peak = Math.Abs(sample);
                    }
                    frames += length / 2;
                });
            }
        }
        finally
        {
            capture.Stop();
            if (attenuator != null) attenuator.Release();
        }
        double rms = frames > 0 ? Math.Sqrt(squares / frames) : 0;
        Console.Out.WriteLine(
            "{\"frames\":" + frames.ToString(Plain) +
            ",\"packets\":" + packets.ToString(Plain) +
            ",\"rms\":" + rms.ToString("0.0", Plain) +
            ",\"peak\":" + peak.ToString(Plain) + "}");
        return 0;
    }

    static int Set(Dictionary<string, string> options)
    {
        uint include = ProcessOption(options, "include");
        if (include == 0) throw new HelperException("set needs --include PID", 0);
        string volume = Option(options, "volume");
        string mute = Option(options, "mute");
        ProcessTree tree = new ProcessTree();
        Guid context = Guid.Empty;
        int changed = 0;
        foreach (MixerSession session in Mixer.Sessions())
        {
            if (!tree.IsWithin(session.ProcessId, include)) continue;
            float level;
            if (volume != null && float.TryParse(volume, NumberStyles.Float, Plain, out level)) session.Volume.SetMasterVolume(level, ref context);
            if (mute != null) session.Volume.SetMute(mute == "on", ref context);
            changed++;
        }
        Console.Out.WriteLine("{\"sessions\":" + changed.ToString(Plain) + "}");
        return 0;
    }

    // ---- JSON -----------------------------------------------------------------------------

    /// <summary>One event as a JSON line on stderr: name, then pairs of key and value.</summary>
    static void Event(string name, params object[] pairs)
    {
        StringBuilder json = new StringBuilder("{\"event\":").Append(Quote(name));
        for (int i = 0; i + 1 < pairs.Length; i += 2)
        {
            json.Append(',').Append(Quote((string)pairs[i])).Append(':');
            object value = pairs[i + 1];
            if (value is int) json.Append(((int)value).ToString(Plain));
            else if (value is bool) json.Append((bool)value ? "true" : "false");
            else json.Append(Quote(Convert.ToString(value, Plain)));
        }
        Console.Error.WriteLine(json.Append('}').ToString());
    }

    /// <summary>A JSON string in plain ASCII, whatever the console's code page is.</summary>
    static string Quote(string text)
    {
        StringBuilder quoted = new StringBuilder("\"");
        foreach (char c in text ?? "")
        {
            if (c == '"' || c == '\\') quoted.Append('\\').Append(c);
            else if (c < 0x20 || c > 0x7E) quoted.Append("\\u").Append(((int)c).ToString("x4", Plain));
            else quoted.Append(c);
        }
        return quoted.Append('"').ToString();
    }
}
