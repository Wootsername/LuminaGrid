using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;

internal static class LuminaGridTaskHost
{
    private static readonly object LogLock = new object();
    [StructLayout(LayoutKind.Sequential)]
    private struct MemoryStatus
    {
        public uint Length, Load;
        public ulong TotalPhysical, AvailablePhysical, CommitLimit, AvailableCommit;
        public ulong TotalVirtual, AvailableVirtual, AvailableExtendedVirtual;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GlobalMemoryStatusEx(ref MemoryStatus status);

    private static void Log(string folder, int host, string message)
    {
        DateTime now = DateTime.UtcNow;
        string file = Path.Combine(folder, "operation-host-windows-" + now.ToString("yyyy-MM-dd") + ".log");
        lock (LogLock) File.AppendAllText(file, now.ToString("o") + " host=" + host + " " + message + Environment.NewLine);
    }

    private static void Sample(string folder, int host, Process child)
    {
        MemoryStatus memory = new MemoryStatus();
        memory.Length = (uint)Marshal.SizeOf(typeof(MemoryStatus));
        if (!GlobalMemoryStatusEx(ref memory) || child.HasExited) return;
        try
        {
            child.Refresh();
            Log(folder, host, "sample child=" + child.Id + " privateBytes=" + child.PrivateMemorySize64 +
                " workingSetBytes=" + child.WorkingSet64 + " physicalLoadPct=" + memory.Load +
                " availablePhysicalBytes=" + memory.AvailablePhysical + " availableCommitBytes=" + memory.AvailableCommit);
        }
        catch (InvalidOperationException) { if (!child.HasExited) throw; }
    }

    private static int Main(string[] args)
    {
        if (args.Length != 3 || !Path.IsPathRooted(args[0]) || !Path.IsPathRooted(args[1]) ||
            args[1].Contains("\"") || (args[2] != "scheduled-request" && args[2] != "probe")) return 2;
        string folder = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "LuminaGrid", "phase60-four-node");
        int host = Process.GetCurrentProcess().Id;
        try
        {
            var start = new ProcessStartInfo(args[0], "\"" + args[1] + "\" " + args[2]);
            start.WorkingDirectory = Path.GetDirectoryName(args[1]);
            start.UseShellExecute = false;
            start.CreateNoWindow = true;
            start.RedirectStandardOutput = true;
            start.RedirectStandardError = true;
            start.EnvironmentVariables["LUMINAGRID_WINDOWS_HOST_PID"] = host.ToString();
            using (var child = new Process { StartInfo = start })
            {
                child.OutputDataReceived += delegate { };
                child.ErrorDataReceived += delegate(object sender, DataReceivedEventArgs item)
                {
                    if (!String.IsNullOrEmpty(item.Data))
                    {
                        try { Log(folder, host, "child_stderr bytes=" + item.Data.Length); }
                        catch (IOException) { }
                        catch (UnauthorizedAccessException) { }
                    }
                };
                Log(folder, host, "start mode=" + args[2]);
                child.Start();
                child.BeginOutputReadLine();
                child.BeginErrorReadLine();
                Log(folder, host, "child_started pid=" + child.Id);
                while (!child.WaitForExit(15000))
                {
                    try { Sample(folder, host, child); }
                    catch (IOException) { }
                    catch (UnauthorizedAccessException) { }
                    catch (System.ComponentModel.Win32Exception) { }
                }
                child.WaitForExit();
                Log(folder, host, "child_exited pid=" + child.Id + " code=0x" + child.ExitCode.ToString("X8"));
                return child.ExitCode;
            }
        }
        catch (Exception error)
        {
            try { Log(folder, host, "wrapper_failed type=" + error.GetType().Name); }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
            return 1;
        }
    }
}
