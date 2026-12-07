using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using Microsoft.Win32.SafeHandles;

// Per-command native supervisor. Closing the Job Object handle terminates the entire process tree.
internal static class Program
{
    static readonly JsonSerializerOptions Json = new() { PropertyNameCaseInsensitive = true };
    record Spec(string CommandId, string Command, string Cwd, string Pwsh, int? TimeoutSeconds = null);
    static string directory = "";
    static readonly object logLock = new();
    const long LogLimit = 4 * 1024 * 1024;
    static long logBytes;
    static long logBase;

    static bool Save(object value)
    {
        var target = Path.Combine(directory, "status.json");
        var temp = target + ".tmp";
        try
        {
            File.WriteAllText(temp, JsonSerializer.Serialize(value), new UTF8Encoding(false));
            File.Move(temp, target, true);
            return true;
        }
        catch (IOException) { return false; }
        catch (UnauthorizedAccessException) { return false; }
    }

    static async Task Drain(IntPtr handle, string stream)
    {
        using var input = new FileStream(new SafeFileHandle(handle, true), FileAccess.Read);
        var decoder = Encoding.UTF8.GetDecoder();
        var bytes = new byte[4096];
        var chars = new char[4096];
        int count;
        while ((count = await input.ReadAsync(bytes)) > 0)
        {
            var text = new string(chars, 0, decoder.GetChars(bytes, 0, count, chars, 0));
            var line = Encoding.UTF8.GetBytes(JsonSerializer.Serialize(new { at = DateTimeOffset.UtcNow, stream, text }) + "\n");
            lock (logLock)
            {
                var log = Path.Combine(directory, "output.jsonl");
                if (logBytes + line.Length > LogLimit)
                {
                    File.Move(log, log + ".previous", true);
                    logBase += logBytes;
                    logBytes = 0;
                }
                using var output = new FileStream(log, FileMode.Append, FileAccess.Write, FileShare.ReadWrite | FileShare.Delete);
                if (logBytes == 0)
                {
                    var header = Encoding.UTF8.GetBytes(JsonSerializer.Serialize(new { logBase }) + "\n");
                    output.Write(header);
                    logBytes += header.Length;
                }
                output.Write(line);
                logBytes += line.Length;
            }
        }
    }

    static void Check(bool ok)
    {
        if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error());
    }

    static uint[] Members(IntPtr job)
    {
        int size = 4096;
        while (true)
        {
            var mem = Marshal.AllocHGlobal(size);
            try
            {
                if (!Native.QueryInformationJobObject(job, 3, mem, (uint)size, out _))
                {
                    if (Marshal.GetLastWin32Error() == 234) { size *= 2; continue; }
                    throw new Win32Exception(Marshal.GetLastWin32Error());
                }
                int count = Marshal.ReadInt32(mem, 4);
                return Enumerable.Range(0, count).Select(i => (uint)Marshal.ReadIntPtr(mem, 8 + i * IntPtr.Size).ToInt64()).ToArray();
            }
            finally { Marshal.FreeHGlobal(mem); }
        }
    }

    static object[] Describe(uint[] ids)
    {
        var result = new List<object>();
        foreach (var id in ids)
        {
            try
            {
                using var p = Process.GetProcessById((int)id);
                var info = new Native.PROCESS_BASIC_INFORMATION();
                var handle = Native.OpenProcess(0x1000, false, id);
                long? parentPid = null;
                if (handle != IntPtr.Zero)
                {
                    if (Native.NtQueryInformationProcess(handle, 0, ref info, Marshal.SizeOf<Native.PROCESS_BASIC_INFORMATION>(), out _) == 0)
                        parentPid = info.ParentPid.ToInt64();
                    Native.CloseHandle(handle);
                }
                result.Add(new { pid = id, parentPid, name = p.ProcessName, startedAt = p.StartTime.ToUniversalTime(), workingSetBytes = p.WorkingSet64, cpuMs = p.TotalProcessorTime.TotalMilliseconds });
            }
            catch (ArgumentException) { }
            catch (InvalidOperationException) { }
        }
        return result.ToArray();
    }

    static int[] Ports(uint[] ids) => ids.Length == 0 ? [] : ReadPorts(ids, 2).Concat(ReadPorts(ids, 23)).Distinct().Order().ToArray();

    static int[] ReadPorts(uint[] ids, int family)
    {
        if (ids.Length == 0) return [];
        int size = 0;
        Native.GetExtendedTcpTable(IntPtr.Zero, ref size, false, family, 5, 0);
        if (size <= 0) return [];
        var table = Marshal.AllocHGlobal(size);
        try
        {
            if (Native.GetExtendedTcpTable(table, ref size, false, family, 5, 0) != 0) return [];
            var result = new HashSet<int>();
            for (int i = 0, n = Marshal.ReadInt32(table); i < n; i++)
            {
                var row = IntPtr.Add(table, 4 + i * (family == 2 ? 24 : 56));
                if (Marshal.ReadInt32(row, family == 2 ? 0 : 48) != 2 || !ids.Contains((uint)Marshal.ReadInt32(row, family == 2 ? 20 : 52))) continue;
                var port = (uint)Marshal.ReadInt32(row, family == 2 ? 8 : 20);
                result.Add((int)(((port & 255) << 8) | ((port >> 8) & 255)));
            }
            return result.Order().ToArray();
        }
        finally { Marshal.FreeHGlobal(table); }
    }

    static async Task<int> Main(string[] args)
    {
        if (args.Length != 1 || !OperatingSystem.IsWindows()) return 2;
        directory = Path.GetFullPath(args[0]);
        FileStream ownership;
        try { ownership = new FileStream(Path.Combine(directory, "owner.lock"), FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None); }
        catch (IOException) { return 3; }
        using var owned = ownership;
        if (File.Exists(Path.Combine(directory, "started.json"))) return 4;
        var spec = JsonSerializer.Deserialize<Spec>(File.ReadAllText(Path.Combine(directory, "spec.json")), Json)!;
        var startedAt = DateTimeOffset.UtcNow;
        using var self = Process.GetCurrentProcess();
        var identity = new { pid = Environment.ProcessId, startedAt = self.StartTime.ToUniversalTime() };
        var receipt = Path.Combine(directory, "started.json");
        File.WriteAllText(receipt + ".tmp", JsonSerializer.Serialize(identity));
        File.Move(receipt + ".tmp", receipt);

        IntPtr job = IntPtr.Zero, input = IntPtr.Zero, outRead = IntPtr.Zero, outWrite = IntPtr.Zero, errRead = IntPtr.Zero, errWrite = IntPtr.Zero;
        Native.PROCESS_INFORMATION child = default;
        Task output = Task.CompletedTask, error = Task.CompletedTask;
        bool stopped = false, timedOut = false;
        var elapsed = Stopwatch.StartNew();
        TimeSpan? finalSaveStarted = null;
        long? rootExitCode = null;
        DateTimeOffset? rootExitedAt = null;

        try
        {
            job = Native.CreateJobObjectW(IntPtr.Zero, null);
            Check(job != IntPtr.Zero);
            var limit = new Native.EXTENDED_LIMIT { BasicLimitInformation = new Native.BASIC_LIMIT { LimitFlags = 0x2000 } };
            Check(Native.SetInformationJobObject(job, 9, ref limit, (uint)Marshal.SizeOf<Native.EXTENDED_LIMIT>()));
            var sa = new Native.SECURITY_ATTRIBUTES { nLength = Marshal.SizeOf<Native.SECURITY_ATTRIBUTES>(), bInheritHandle = true };
            Check(Native.CreatePipe(out outRead, out outWrite, ref sa, 0));
            Check(Native.CreatePipe(out errRead, out errWrite, ref sa, 0));
            Check(Native.SetHandleInformation(outRead, 1, 0));
            Check(Native.SetHandleInformation(errRead, 1, 0));
            input = Native.CreateFileW("NUL", 0x80000000, 3, ref sa, 3, 0, IntPtr.Zero);
            Check(input != new IntPtr(-1));
            var si = new Native.STARTUPINFO { cb = Marshal.SizeOf<Native.STARTUPINFO>(), dwFlags = 0x100, hStdInput = input, hStdOutput = outWrite, hStdError = errWrite };
            var commandPath = Path.Combine(directory, "command.ps1");
            File.WriteAllText(commandPath, spec.Command, new UTF8Encoding(false));
            var script = "$OutputEncoding=[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); $global:LASTEXITCODE=0; & '" + commandPath.Replace("'", "''") + "'; if (-not $?) { if ($LASTEXITCODE) { exit $LASTEXITCODE }; exit 1 }; exit $LASTEXITCODE";
            var command = new StringBuilder("\"" + spec.Pwsh + "\" -NoLogo -NoProfile -NonInteractive -EncodedCommand " + Convert.ToBase64String(Encoding.Unicode.GetBytes(script)));
            Check(Native.CreateProcessW(spec.Pwsh, command, IntPtr.Zero, IntPtr.Zero, true, 0x08000004, IntPtr.Zero, spec.Cwd, ref si, out child));
            if (!Native.AssignProcessToJobObject(job, child.hProcess))
            {
                Native.TerminateProcess(child.hProcess, 1);
                throw new Win32Exception(Marshal.GetLastWin32Error());
            }
            Native.CloseHandle(outWrite); outWrite = IntPtr.Zero;
            Native.CloseHandle(errWrite); errWrite = IntPtr.Zero;
            output = Drain(outRead, "stdout"); outRead = IntPtr.Zero;
            error = Drain(errRead, "stderr"); errRead = IntPtr.Zero;
            Check(Native.ResumeThread(child.hThread) != uint.MaxValue);
            using var rootWait = new ManualResetEvent(false)
            {
                SafeWaitHandle = new SafeWaitHandle(child.hProcess, false),
            };
            var rootExitTask = Task.Run(() => rootWait.WaitOne());
            int postRootFastPolls = 0;

            while (true)
            {
                if (File.Exists(Path.Combine(directory, "stop.json")) && !stopped)
                {
                    Check(Native.TerminateJobObject(job, 130));
                    stopped = true;
                }
                if (!stopped && !timedOut && spec.TimeoutSeconds is > 0 && elapsed.Elapsed.TotalSeconds >= spec.TimeoutSeconds.Value)
                {
                    Check(Native.TerminateJobObject(job, 124));
                    timedOut = true;
                }
                var ids = Members(job);
                var finished = ids.Length == 0;
                var rootDone = Native.WaitForSingleObject(child.hProcess, 0) == 0;
                Native.GetExitCodeProcess(child.hProcess, out var code);
                if (rootDone && rootExitedAt is null) { rootExitCode = code; rootExitedAt = DateTimeOffset.UtcNow; }
                self.Refresh();
                var supervisor = new { identity.pid, identity.startedAt, workingSetBytes = finished ? 0 : self.WorkingSet64, cpuMs = self.TotalProcessorTime.TotalMilliseconds };
                var saved = Save(new
                {
                    commandId = spec.CommandId,
                    state = finished ? (stopped ? "stopped" : "exited") : "running",
                    supervisor,
                    rootPid = child.dwProcessId,
                    rootExitCode,
                    rootExitedAt,
                    startedAt,
                    updatedAt = DateTimeOffset.UtcNow,
                    timedOut,
                    exitCode = finished ? (timedOut ? 124L : (long?)code) : null,
                    processes = Describe(ids),
                    ports = Ports(ids),
                    finishedAt = finished ? DateTimeOffset.UtcNow : (DateTimeOffset?)null,
                });
                if (finished)
                {
                    if (saved) break;
                    finalSaveStarted ??= elapsed.Elapsed;
                    if (elapsed.Elapsed - finalSaveStarted.Value >= TimeSpan.FromSeconds(150)) return 1;
                }
                int sliceMs = 750;
                if (!stopped && !timedOut && spec.TimeoutSeconds is > 0)
                {
                    var remMs = (spec.TimeoutSeconds.Value * 1000.0) - elapsed.Elapsed.TotalMilliseconds;
                    if (remMs <= 0) continue;
                    if (remMs < sliceMs) sliceMs = Math.Max(1, (int)Math.Ceiling(remMs));
                }
                if (!rootDone)
                {
                    await Task.WhenAny(rootExitTask, Task.Delay(sliceMs));
                }
                else
                {
                    int fastDelay = postRootFastPolls switch { 0 => 25, 1 => 50, 2 => 120, _ => sliceMs };
                    postRootFastPolls++;
                    await Task.Delay(Math.Min(fastDelay, sliceMs));
                }
            }
            await Task.WhenAll(output, error);
            return 0;
        }
        catch (Exception ex)
        {
            if (job != IntPtr.Zero) Native.TerminateJobObject(job, 1);
            Save(new { commandId = spec.CommandId, state = "failed", supervisor = identity, startedAt, updatedAt = DateTimeOffset.UtcNow, error = ex.Message, processes = Array.Empty<object>(), ports = Array.Empty<int>() });
            return 1;
        }
        finally
        {
            foreach (var handle in new[] { child.hThread, child.hProcess, job, input, outRead, outWrite, errRead, errWrite })
                if (handle != IntPtr.Zero && handle != new IntPtr(-1)) Native.CloseHandle(handle);
        }
    }
}

internal static class Native
{
    [StructLayout(LayoutKind.Sequential)] internal struct PROCESS_BASIC_INFORMATION { public IntPtr Reserved1, Peb, Reserved2, Reserved3, Pid, ParentPid; }
    [DllImport("kernel32.dll")] internal static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("ntdll.dll")] internal static extern int NtQueryInformationProcess(IntPtr process, int kind, ref PROCESS_BASIC_INFORMATION info, int size, out int returned);
    [StructLayout(LayoutKind.Sequential)] internal struct SECURITY_ATTRIBUTES { public int nLength; public IntPtr lpSecurityDescriptor; [MarshalAs(UnmanagedType.Bool)] public bool bInheritHandle; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] internal struct STARTUPINFO { public int cb; public string? lpReserved, lpDesktop, lpTitle; public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags; public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError; }
    [StructLayout(LayoutKind.Sequential)] internal struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public uint dwProcessId, dwThreadId; }
    [StructLayout(LayoutKind.Sequential)] internal struct BASIC_LIMIT { public long PerProcessUserTimeLimit, PerJobUserTimeLimit; public uint LimitFlags; public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize; public uint ActiveProcessLimit; public UIntPtr Affinity; public uint PriorityClass, SchedulingClass; }
    [StructLayout(LayoutKind.Sequential)] internal struct IO_COUNTERS { public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount, ReadTransferCount, WriteTransferCount, OtherTransferCount; }
    [StructLayout(LayoutKind.Sequential)] internal struct EXTENDED_LIMIT { public BASIC_LIMIT BasicLimitInformation; public IO_COUNTERS IoInfo; public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed; }
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] internal static extern IntPtr CreateJobObjectW(IntPtr attributes, string? name);
    [DllImport("kernel32.dll", SetLastError = true)] internal static extern bool SetInformationJobObject(IntPtr job, int kind, ref EXTENDED_LIMIT data, uint size);
    [DllImport("kernel32.dll", SetLastError = true)] internal static extern bool QueryInformationJobObject(IntPtr job, int kind, IntPtr data, uint size, out uint result);
    [DllImport("kernel32.dll", SetLastError = true)] internal static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)] internal static extern bool TerminateJobObject(IntPtr job, uint code);
    [DllImport("kernel32.dll", SetLastError = true)] internal static extern bool TerminateProcess(IntPtr process, uint code);
    [DllImport("kernel32.dll", SetLastError = true)] internal static extern bool CreatePipe(out IntPtr read, out IntPtr write, ref SECURITY_ATTRIBUTES attributes, uint size);
    [DllImport("kernel32.dll", SetLastError = true)] internal static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] internal static extern IntPtr CreateFileW(string name, uint access, uint share, ref SECURITY_ATTRIBUTES sa, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] internal static extern bool CreateProcessW(string application, StringBuilder command, IntPtr processAttributes, IntPtr threadAttributes, bool inheritHandles, uint flags, IntPtr environment, string cwd, ref STARTUPINFO info, out PROCESS_INFORMATION process);
    [DllImport("kernel32.dll", SetLastError = true)] internal static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll")] internal static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("kernel32.dll")] internal static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll")] internal static extern bool CloseHandle(IntPtr handle);
    [DllImport("iphlpapi.dll")] internal static extern uint GetExtendedTcpTable(IntPtr table, ref int size, bool order, int family, int tableClass, uint reserved);
}
