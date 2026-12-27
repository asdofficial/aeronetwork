using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Net.NetworkInformation;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;
#if PORTABLE
using System.IO.Compression;
#endif

[assembly: AssemblyTitle("Aero Network")]
[assembly: AssemblyDescription("Aero Network — Professional Wi-Fi Analyzer, Network Diagnostics & Multi-Device Survey")]
[assembly: AssemblyCompany("Project I Soldev")]
[assembly: AssemblyProduct("Aero Network")]
[assembly: AssemblyCopyright("Copyright (c) 2026 Project I Soldev")]
[assembly: AssemblyVersion("2.0.0.0")]
[assembly: AssemblyFileVersion("2.0.0.0")]
[assembly: AssemblyInformationalVersion("2.0.0")]

namespace AeroNetworkLauncher
{
    internal sealed class ChildProcessJob : IDisposable
    {
        private IntPtr _handle;

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetInformationJobObject(IntPtr hJob, int infoType, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr hObject);

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
        {
            public long PerProcessUserTimeLimit;
            public long PerJobUserTimeLimit;
            public uint LimitFlags;
            public UIntPtr MinimumWorkingSetSize;
            public UIntPtr MaximumWorkingSetSize;
            public uint ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint PriorityClass;
            public uint SchedulingClass;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct IO_COUNTERS
        {
            public ulong ReadOperationCount;
            public ulong WriteOperationCount;
            public ulong OtherOperationCount;
            public ulong ReadTransferCount;
            public ulong WriteTransferCount;
            public ulong OtherTransferCount;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        {
            public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
            public IO_COUNTERS IoInfo;
            public UIntPtr ProcessMemoryLimit;
            public UIntPtr JobMemoryLimit;
            public UIntPtr PeakProcessMemoryUsed;
            public UIntPtr PeakJobMemoryUsed;
        }

        private const int JobObjectExtendedLimitInformation = 9;
        private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;

        public ChildProcessJob()
        {
            _handle = CreateJobObject(IntPtr.Zero, null);
            if (_handle == IntPtr.Zero) return;

            JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;

            int length = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
            IntPtr ptr = Marshal.AllocHGlobal(length);
            try
            {
                Marshal.StructureToPtr(info, ptr, false);
                SetInformationJobObject(_handle, JobObjectExtendedLimitInformation, ptr, (uint)length);
            }
            finally
            {
                Marshal.FreeHGlobal(ptr);
            }
        }

        public void AddProcess(Process process)
        {
            if (_handle == IntPtr.Zero || process == null) return;
            try { AssignProcessToJobObject(_handle, process.Handle); }
            catch { }
        }

        public void Dispose()
        {
            if (_handle != IntPtr.Zero)
            {
                CloseHandle(_handle);
                _handle = IntPtr.Zero;
            }
        }
    }

    static class Program
    {
        private const int DefaultPort = 8080;
        private const string ExpectedVersion = "2.0.0";
        private const string MutexName = "AeroNetwork_Desktop_Mutex_v2";
#if PORTABLE
        private const string PayloadResourceName = "AeroNetworkPayload.zip";
#endif

        private static Process _nodeProc;
        private static ChildProcessJob _job;
        private static bool _ownedServer;
        private static bool _monitoringPaused;
        private static NotifyIcon _trayIcon;
        private static ToolStripMenuItem _pauseMenuItem;
        private static string _appDir;
        private static string _runtimeDir;
        private static string _dataDir;
        private static string _logPath;
        private static int _port = DefaultPort;
        private static bool _portExplicit;
        private static string _hostToken;
        private static string _bootNonce;

        [STAThread]
        static int Main(string[] args)
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            _appDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
            _hostToken = GenerateRandomHex(32);
            _bootNonce = GenerateRandomHex(16);

            bool isSelfTest = false;
            int testPort = 18089;
            string customDataDir = null;
            string customLogPath = null;

            if (args != null)
            {
                foreach (string arg in args)
                {
                    if (string.Equals(arg, "--self-test", StringComparison.OrdinalIgnoreCase))
                    {
                        isSelfTest = true;
                    }
                    else if (arg.StartsWith("--port=", StringComparison.OrdinalIgnoreCase))
                    {
                        int parsed;
                        if (int.TryParse(arg.Substring(7), out parsed) && parsed > 1024 && parsed < 65535)
                        {
                            testPort = parsed;
                            _port = parsed;
                            _portExplicit = true;
                        }
                    }
                    else if (arg.StartsWith("--data-dir=", StringComparison.OrdinalIgnoreCase))
                    {
                        customDataDir = arg.Substring(11).Trim('"');
                    }
                    else if (arg.StartsWith("--log=", StringComparison.OrdinalIgnoreCase))
                    {
                        customLogPath = arg.Substring(6).Trim('"');
                    }
                }
            }

            if (isSelfTest)
            {
                return RunSelfTest(testPort, customDataDir, customLogPath);
            }

            ResolveDataDirectory();

            bool createdNew = false;
            Mutex mutex = null;
            try
            {
                mutex = new Mutex(true, MutexName, out createdNew);
            }
            catch (AbandonedMutexException)
            {
                createdNew = true;
            }

            using (mutex)
            {
                if (!createdNew)
                {
                    // Wait up to 8s for primary instance cold start before opening window
                    string body;
                    for (int i = 0; i < 20; i++)
                    {
                        if (CheckAeroHealth(_port, null, out body)) break;
                        Thread.Sleep(400);
                    }
                    OpenAppWindow(false);
                    return 0;
                }

#if PORTABLE
                bool reused;
                string err;
                if (!EnsurePortableRuntime(out _runtimeDir, out reused, out err))
                {
                    Log("Portable runtime error: " + err);
                    MessageBox.Show(
                        "Gagal menyiapkan runtime Aero Network:\n" + err,
                        "Aero Network",
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Error
                    );
                    return 1;
                }
                Log(reused ? "Reusing verified runtime: " + _runtimeDir : "Extracted portable runtime: " + _runtimeDir);
#else
                _runtimeDir = _appDir;
#endif

                if (!StartServerIfNeeded("127.0.0.1", false, false))
                {
                    return 1;
                }

                SetupTray();
                OpenAppWindow(true);

                SystemEvents.SessionEnding += OnSessionEnding;
                Application.ApplicationExit += OnApplicationExit;
                Application.Run();
            }

            return 0;
        }

        private static void ResolveDataDirectory()
        {
            string localBase = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "AeroNetwork"
            );
            string fallbackDir = Path.Combine(localBase, "data");
#if PORTABLE
            _dataDir = fallbackDir;
#else
            _dataDir = Path.Combine(_appDir, "data");
#endif
            try
            {
                if (!Directory.Exists(_dataDir)) Directory.CreateDirectory(_dataDir);
                string probeFile = Path.Combine(_dataDir, ".write-check");
                File.WriteAllText(probeFile, "ok");
                File.Delete(probeFile);
            }
            catch
            {
                _dataDir = fallbackDir;
                try { if (!Directory.Exists(_dataDir)) Directory.CreateDirectory(_dataDir); } catch { }
            }
            _logPath = Path.Combine(_dataDir, "launcher.log");
        }

        private static string GenerateRandomHex(int byteLen)
        {
            byte[] buf = new byte[byteLen];
            using (RNGCryptoServiceProvider rng = new RNGCryptoServiceProvider())
            {
                rng.GetBytes(buf);
            }
            StringBuilder sb = new StringBuilder(byteLen * 2);
            for (int i = 0; i < buf.Length; i++) sb.Append(buf[i].ToString("x2"));
            return sb.ToString();
        }

        private static int RunSelfTest(int testPort, string customDataDir, string customLogPath)
        {
            _port = testPort;
            _portExplicit = true;
            _dataDir = !string.IsNullOrEmpty(customDataDir)
                ? customDataDir
                : Path.Combine(Path.GetTempPath(), "aero-selftest-" + Process.GetCurrentProcess().Id);
            if (!Directory.Exists(_dataDir)) Directory.CreateDirectory(_dataDir);
            _logPath = !string.IsNullOrEmpty(customLogPath)
                ? customLogPath
                : Path.Combine(_dataDir, "selftest.log");

            try
            {
                Log("SELFTEST_START port=" + _port + " dataDir=" + _dataDir);
                bool reused = false;
#if PORTABLE
                string err;
                if (!EnsurePortableRuntime(out _runtimeDir, out reused, out err))
                {
                    Log("SELFTEST_FAIL extract=" + err);
                    return 2;
                }
                Log("SELFTEST_RUNTIME reused=" + reused.ToString().ToLowerInvariant() + " dir=" + _runtimeDir);
#else
                _runtimeDir = _appDir;
#endif
                if (!StartServerIfNeeded("127.0.0.1", true, true))
                {
                    Log("SELFTEST_FAIL server_start");
                    StopOwnedServer();
                    return 3;
                }

                string body;
                if (!CheckAeroHealth(_port, _bootNonce, out body))
                {
                    Log("SELFTEST_FAIL health_check body=" + (body ?? ""));
                    StopOwnedServer();
                    return 4;
                }

                if (body.IndexOf("\"version\":\"" + ExpectedVersion + "\"", StringComparison.OrdinalIgnoreCase) < 0)
                {
                    Log("SELFTEST_FAIL version_mismatch body=" + body);
                    StopOwnedServer();
                    return 5;
                }

                int pid = _nodeProc != null ? _nodeProc.Id : -1;
                StopOwnedServer();

                if (_nodeProc != null && !_nodeProc.HasExited)
                {
                    Log("SELFTEST_FAIL process_still_alive pid=" + pid);
                    return 6;
                }

                Log("SELFTEST_PASS reused=" + reused.ToString().ToLowerInvariant() + " version=" + ExpectedVersion + " pid=" + pid);
                return 0;
            }
            catch (Exception ex)
            {
                Log("SELFTEST_FAIL exception=" + ex.Message);
                StopOwnedServer();
                return 9;
            }
        }

        private static string AppUrl(bool includeHostToken)
        {
            string baseUrl = "http://127.0.0.1:" + _port + "/";
            if (includeHostToken && !string.IsNullOrEmpty(_hostToken))
            {
                return baseUrl + "#hostToken=" + _hostToken;
            }
            return baseUrl;
        }

        private static string HealthUrl(int port) { return "http://127.0.0.1:" + port + "/api/health"; }
        private static string ShutdownUrl(int port) { return "http://127.0.0.1:" + port + "/api/shutdown"; }
        private static string MonitorControlUrl(int port) { return "http://127.0.0.1:" + port + "/api/monitoring/control"; }

        private static void Log(string message)
        {
            try
            {
                File.AppendAllText(_logPath, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + " " + message + Environment.NewLine, Encoding.UTF8);
            }
            catch { }
        }

        private static bool CheckAeroHealth(int port, string expectedNonce, out string body)
        {
            body = null;
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create(HealthUrl(port));
                req.Timeout = 1200;
                req.ReadWriteTimeout = 1200;
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                {
                    if (resp.StatusCode != HttpStatusCode.OK) return false;
                    using (StreamReader sr = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                    {
                        body = sr.ReadToEnd();
                    }
                    bool baseOk = body != null
                        && body.IndexOf("\"status\":\"ok\"", StringComparison.OrdinalIgnoreCase) >= 0
                        && body.IndexOf("\"name\":\"Aero Network\"", StringComparison.OrdinalIgnoreCase) >= 0;
                    if (!baseOk) return false;
                    if (!string.IsNullOrEmpty(expectedNonce))
                    {
                        return body.IndexOf("\"bootNonce\":\"" + expectedNonce + "\"", StringComparison.OrdinalIgnoreCase) >= 0;
                    }
                    return true;
                }
            }
            catch
            {
                return false;
            }
        }

        // True TCP listener check (catches non-HTTP services as well — fixes QA-09!)
        private static bool IsTcpPortInUse(int port)
        {
            try
            {
                IPEndPoint[] listeners = IPGlobalProperties.GetIPGlobalProperties().GetActiveTcpListeners();
                for (int i = 0; i < listeners.Length; i++)
                {
                    if (listeners[i].Port == port) return true;
                }
                return false;
            }
            catch
            {
                return false;
            }
        }

#if PORTABLE
        private static string ComputeFileSha256(string filePath)
        {
            using (FileStream fs = File.OpenRead(filePath))
            using (SHA256 sha = SHA256.Create())
            {
                byte[] h = sha.ComputeHash(fs);
                StringBuilder sb = new StringBuilder(h.Length * 2);
                for (int i = 0; i < h.Length; i++) sb.Append(h[i].ToString("x2"));
                return sb.ToString();
            }
        }

        private static readonly string[] CriticalRuntimeFiles = new string[]
        {
            "node.exe",
            "server.js",
            @"lib\auth.js",
            @"lib\store.js",
            @"lib\wifiScanner.js",
            @"shared\signal.js"
        };

        private static bool VerifyCachedRuntime(string dir)
        {
            string markerPath = Path.Combine(dir, ".ready");
            string manifestPath = Path.Combine(dir, ".manifest.sha256");
            if (!File.Exists(markerPath) || !File.Exists(manifestPath)) return false;

            try
            {
                string[] lines = File.ReadAllLines(manifestPath, Encoding.UTF8);
                Dictionary<string, string> expected = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                foreach (string line in lines)
                {
                    int sep = line.IndexOf('|');
                    if (sep <= 0) continue;
                    expected[line.Substring(0, sep)] = line.Substring(sep + 1).Trim();
                }

                foreach (string rel in CriticalRuntimeFiles)
                {
                    string full = Path.Combine(dir, rel);
                    string expHash;
                    if (!File.Exists(full) || !expected.TryGetValue(rel, out expHash)) return false;
                    if (!string.Equals(ComputeFileSha256(full), expHash, StringComparison.OrdinalIgnoreCase))
                    {
                        return false;
                    }
                }
                return true;
            }
            catch
            {
                return false;
            }
        }

        private static void WriteRuntimeManifest(string dir)
        {
            List<string> lines = new List<string>();
            foreach (string rel in CriticalRuntimeFiles)
            {
                string full = Path.Combine(dir, rel);
                if (File.Exists(full))
                {
                    lines.Add(rel + "|" + ComputeFileSha256(full));
                }
            }
            File.WriteAllLines(Path.Combine(dir, ".manifest.sha256"), lines.ToArray(), Encoding.UTF8);
        }

        private static void PruneStaleRuntimes(string runtimeBase, string keepHash)
        {
            try
            {
                foreach (string dir in Directory.GetDirectories(runtimeBase))
                {
                    string name = Path.GetFileName(dir);
                    if (string.Equals(name, keepHash, StringComparison.OrdinalIgnoreCase)) continue;
                    if (name.StartsWith(".staging-", StringComparison.OrdinalIgnoreCase)) continue;
                    TryDeleteDir(dir);
                }
            }
            catch { }
        }

        private static bool EnsurePortableRuntime(out string targetDir, out bool reused, out string error)
        {
            targetDir = null;
            reused = false;
            error = null;

            try
            {
                Assembly asm = Assembly.GetExecutingAssembly();
                string payloadHash;
                using (Stream resStream = asm.GetManifestResourceStream(PayloadResourceName))
                {
                    if (resStream == null)
                    {
                        error = "Embedded payload tidak ditemukan.";
                        return false;
                    }
                    using (SHA256 sha = SHA256.Create())
                    {
                        byte[] hashBytes = sha.ComputeHash(resStream);
                        StringBuilder sb = new StringBuilder(32);
                        // 128-bit (16 bytes = 32 hex chars) hash prefix (fixes SEC-07 48-bit prefix!)
                        for (int i = 0; i < 16 && i < hashBytes.Length; i++)
                        {
                            sb.Append(hashBytes[i].ToString("x2"));
                        }
                        payloadHash = sb.ToString();
                    }
                }

                string runtimeBase = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "AeroNetwork",
                    "runtime"
                );
                if (!Directory.Exists(runtimeBase)) Directory.CreateDirectory(runtimeBase);

                targetDir = Path.Combine(runtimeBase, payloadHash);
                if (VerifyCachedRuntime(targetDir))
                {
                    reused = true;
                    PruneStaleRuntimes(runtimeBase, payloadHash);
                    return true;
                }

                string stagingDir = Path.Combine(
                    runtimeBase,
                    ".staging-" + payloadHash + "-" + Process.GetCurrentProcess().Id + "-" + DateTime.UtcNow.Ticks
                );
                Directory.CreateDirectory(stagingDir);
                string fullStaging = Path.GetFullPath(stagingDir);
                if (!fullStaging.EndsWith(Path.DirectorySeparatorChar.ToString()))
                {
                    fullStaging += Path.DirectorySeparatorChar;
                }

                try
                {
                    using (Stream resStream = asm.GetManifestResourceStream(PayloadResourceName))
                    using (ZipArchive archive = new ZipArchive(resStream, ZipArchiveMode.Read))
                    {
                        foreach (ZipArchiveEntry entry in archive.Entries)
                        {
                            string destPath = Path.GetFullPath(Path.Combine(stagingDir, entry.FullName));
                            if (!destPath.StartsWith(fullStaging, StringComparison.OrdinalIgnoreCase))
                            {
                                throw new InvalidDataException("Path tidak valid di dalam arsip: " + entry.FullName);
                            }

                            if (string.IsNullOrEmpty(entry.Name))
                            {
                                if (!Directory.Exists(destPath)) Directory.CreateDirectory(destPath);
                                continue;
                            }

                            string parentDir = Path.GetDirectoryName(destPath);
                            if (!string.IsNullOrEmpty(parentDir) && !Directory.Exists(parentDir))
                            {
                                Directory.CreateDirectory(parentDir);
                            }

                            using (Stream entryStream = entry.Open())
                            using (FileStream outStream = File.Create(destPath))
                            {
                                entryStream.CopyTo(outStream);
                            }
                        }
                    }

                    WriteRuntimeManifest(stagingDir);
                    File.WriteAllText(Path.Combine(stagingDir, ".ready"), ExpectedVersion, Encoding.UTF8);

                    if (Directory.Exists(targetDir))
                    {
                        if (VerifyCachedRuntime(targetDir))
                        {
                            TryDeleteDir(stagingDir);
                            reused = true;
                            return true;
                        }
                        TryDeleteDir(targetDir);
                    }

                    Directory.Move(stagingDir, targetDir);
                    PruneStaleRuntimes(runtimeBase, payloadHash);
                    return true;
                }
                catch
                {
                    TryDeleteDir(stagingDir);
                    throw;
                }
            }
            catch (Exception ex)
            {
                error = ex.Message;
                return false;
            }
        }

        private static void TryDeleteDir(string path)
        {
            try { if (Directory.Exists(path)) Directory.Delete(path, true); }
            catch { }
        }
#endif

        private static string FindNodeExe()
        {
#if PORTABLE
            string bundled = Path.Combine(_runtimeDir, "node.exe");
            return File.Exists(bundled) ? bundled : null;
#else
            // Prefer fixed trusted Program Files paths before PATH (fixes SEC-12!)
            string pfNode = @"C:\Program Files\nodejs\node.exe";
            if (File.Exists(pfNode)) return pfNode;

            string pf86Node = @"C:\Program Files (x86)\nodejs\node.exe";
            if (File.Exists(pf86Node)) return pf86Node;

            try
            {
                string localApp = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
                string wingetDir = Path.Combine(localApp, @"Microsoft\WinGet\Packages");
                if (Directory.Exists(wingetDir))
                {
                    foreach (string pkg in Directory.GetDirectories(wingetDir, "OpenJS.NodeJS*"))
                    {
                        string[] found = Directory.GetFiles(pkg, "node.exe", SearchOption.AllDirectories);
                        if (found.Length > 0) return found[0];
                    }
                }
            }
            catch { }

            string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
            foreach (string dir in pathEnv.Split(Path.PathSeparator))
            {
                if (string.IsNullOrEmpty(dir)) continue;
                try
                {
                    string candidate = Path.Combine(dir.Trim(), "node.exe");
                    if (File.Exists(candidate)) return candidate;
                }
                catch { }
            }

            return null;
#endif
        }

        private static bool StartServerIfNeeded(string bindHost, bool disablePoller, bool silent)
        {
            // Automatic port fallback 8080..8090 if default port is occupied by another app
            if (!_portExplicit)
            {
                int candidate = _port;
                while (candidate <= DefaultPort + 10 && IsTcpPortInUse(candidate))
                {
                    candidate++;
                }
                if (candidate > DefaultPort + 10)
                {
                    Log("Ports 8080-8090 all in use.");
                    if (!silent)
                    {
                        MessageBox.Show(
                            "Port 8080–8090 sedang dipakai aplikasi lain.\nTutup salah satu aplikasi tersebut lalu jalankan Aero Network lagi.",
                            "Aero Network",
                            MessageBoxButtons.OK,
                            MessageBoxIcon.Error
                        );
                    }
                    return false;
                }
                _port = candidate;
            }
            else if (IsTcpPortInUse(_port))
            {
                Log("Explicit port " + _port + " is already in use.");
                if (!silent)
                {
                    MessageBox.Show(
                        "Port " + _port + " sedang dipakai aplikasi lain.",
                        "Aero Network",
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Error
                    );
                }
                return false;
            }

            string serverScript = Path.Combine(_runtimeDir, "server.js");
            if (!File.Exists(serverScript))
            {
                Log("server.js missing in " + _runtimeDir);
                if (!silent)
                {
                    MessageBox.Show("File server.js tidak ditemukan di:\n" + _runtimeDir, "Aero Network", MessageBoxButtons.OK, MessageBoxIcon.Error);
                }
                return false;
            }

            string nodeExe = FindNodeExe();
            if (nodeExe == null)
            {
                Log("node.exe not found.");
                if (!silent)
                {
                    MessageBox.Show("Runtime Node.js v22+ tidak ditemukan.", "Aero Network", MessageBoxButtons.OK, MessageBoxIcon.Error);
                }
                return false;
            }

            try
            {
                ProcessStartInfo psi = new ProcessStartInfo();
                psi.FileName = nodeExe;
                psi.Arguments = "\"" + serverScript + "\"";
                psi.WorkingDirectory = _runtimeDir;
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.RedirectStandardError = true;
                psi.RedirectStandardOutput = true;
                psi.StandardOutputEncoding = Encoding.UTF8;
                psi.StandardErrorEncoding = Encoding.UTF8;
                psi.EnvironmentVariables["PORT"] = _port.ToString();
                psi.EnvironmentVariables["AERO_DATA_DIR"] = _dataDir;
                psi.EnvironmentVariables["AERO_HOST"] = bindHost;
                psi.EnvironmentVariables["AERO_HOST_TOKEN"] = _hostToken;
                psi.EnvironmentVariables["AERO_BOOT_NONCE"] = _bootNonce;
                psi.EnvironmentVariables["AERO_REQUIRE_HOST_TOKEN"] = "1";
                if (disablePoller)
                {
                    psi.EnvironmentVariables["AERO_DISABLE_POLLER"] = "1";
                }

                _nodeProc = new Process();
                _nodeProc.StartInfo = psi;
                _nodeProc.ErrorDataReceived += delegate(object s, DataReceivedEventArgs e)
                {
                    if (!string.IsNullOrEmpty(e.Data)) Log("[ERR] " + e.Data);
                };
                _nodeProc.OutputDataReceived += delegate(object s, DataReceivedEventArgs e)
                {
                    if (!string.IsNullOrEmpty(e.Data)) Log("[OUT] " + e.Data);
                };
                _nodeProc.Start();
                _job = new ChildProcessJob();
                _job.AddProcess(_nodeProc);
                _nodeProc.BeginErrorReadLine();
                _nodeProc.BeginOutputReadLine();
                _ownedServer = true;
                Log("Started node server PID=" + _nodeProc.Id + " port=" + _port + " host=" + bindHost);
            }
            catch (Exception ex)
            {
                Log("Failed to start node: " + ex.Message);
                if (!silent)
                {
                    MessageBox.Show("Gagal menjalankan server Aero Network:\n" + ex.Message, "Aero Network", MessageBoxButtons.OK, MessageBoxIcon.Error);
                }
                return false;
            }

            for (int tries = 0; tries < 25; tries++)
            {
                string body;
                if (CheckAeroHealth(_port, _bootNonce, out body)) return true;
                if (_nodeProc != null && _nodeProc.HasExited)
                {
                    Log("Server exited prematurely with code " + _nodeProc.ExitCode);
                    if (!silent)
                    {
                        MessageBox.Show("Server berhenti saat dijalankan.\nCek file log: " + _logPath, "Aero Network", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    }
                    return false;
                }
                Thread.Sleep(350);
            }

            Log("Server startup timed out.");
            StopOwnedServer();
            if (!silent)
            {
                MessageBox.Show("Server tidak merespons.\nCek file log: " + _logPath, "Aero Network", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
            return false;
        }

        private static string FindBrowserExe()
        {
            string localApp = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            string[] candidates = new string[]
            {
                @"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
                @"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
                @"C:\Program Files\Google\Chrome\Application\chrome.exe",
                @"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
                Path.Combine(localApp, @"Google\Chrome\Application\chrome.exe"),
                @"C:\Program Files\BraveSoftware\Brave-Browser\Application\brave.exe"
            };
            foreach (string c in candidates)
            {
                if (File.Exists(c)) return c;
            }
            return null;
        }

        private static void OpenAppWindow(bool includeHostToken)
        {
            string url = AppUrl(includeHostToken);
            string browser = FindBrowserExe();
            if (browser != null)
            {
                try
                {
                    string profileDir = Path.Combine(_dataDir, "app-profile");
                    if (!Directory.Exists(profileDir)) Directory.CreateDirectory(profileDir);

                    ProcessStartInfo psi = new ProcessStartInfo();
                    psi.FileName = browser;
                    psi.Arguments = string.Format(
                        "--app={0} --user-data-dir=\"{1}\" --window-size=1280,800 --class=AeroNetwork",
                        url,
                        profileDir
                    );
                    psi.UseShellExecute = false;
                    Process.Start(psi);
                    return;
                }
                catch (Exception ex)
                {
                    Log("Failed launching app window: " + ex.Message);
                }
            }

            try
            {
                Process.Start(url);
            }
            catch (Exception ex)
            {
                Log("Fallback browser launch failed: " + ex.Message);
                MessageBox.Show(
                    "Browser tidak ditemukan secara otomatis.\nBuka alamat ini di browser:\n" + AppUrl(false),
                    "Aero Network",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Information
                );
            }
        }

        private static void PostHostAction(string url, string jsonBody)
        {
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
                req.Method = "POST";
                req.Timeout = 1500;
                req.ContentType = "application/json";
                req.Headers["X-Aero-Token"] = _hostToken;
                req.Headers["X-Requested-With"] = "AeroNetwork";
                byte[] bytes = Encoding.UTF8.GetBytes(jsonBody ?? "{}");
                req.ContentLength = bytes.Length;
                using (Stream st = req.GetRequestStream())
                {
                    st.Write(bytes, 0, bytes.Length);
                }
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse()) { }
            }
            catch { }
        }

        private static void ToggleMonitoringFromTray()
        {
            _monitoringPaused = !_monitoringPaused;
            PostHostAction(
                MonitorControlUrl(_port),
                "{\"paused\":" + (_monitoringPaused ? "true" : "false") + "}"
            );
            if (_pauseMenuItem != null)
            {
                _pauseMenuItem.Text = _monitoringPaused ? "Lanjutkan Pemantauan" : "Jeda Pemantauan";
            }
            if (_trayIcon != null)
            {
                _trayIcon.Text = _monitoringPaused
                    ? "Aero Network v" + ExpectedVersion + " (Dijeda)"
                    : "Aero Network v" + ExpectedVersion + " (Aktif)";
            }
        }

        private static void SetupTray()
        {
            _trayIcon = new NotifyIcon();
            try { _trayIcon.Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); }
            catch { _trayIcon.Icon = SystemIcons.Application; }
            _trayIcon.Text = "Aero Network v" + ExpectedVersion + " (Aktif)";
            _trayIcon.Visible = true;

            ContextMenuStrip menu = new ContextMenuStrip();

            ToolStripMenuItem openItem = new ToolStripMenuItem("Buka Aero Network");
            openItem.Font = new Font(openItem.Font, FontStyle.Bold);
            openItem.Click += delegate { OpenAppWindow(true); };

            _pauseMenuItem = new ToolStripMenuItem("Jeda Pemantauan");
            _pauseMenuItem.Click += delegate { ToggleMonitoringFromTray(); };

            ToolStripMenuItem statusItem = new ToolStripMenuItem("Status Perangkat & Pengaturan");
            statusItem.Click += delegate { OpenAppWindow(true); };

            ToolStripMenuItem exitItem = new ToolStripMenuItem("Keluar Sepenuhnya");
            exitItem.Click += delegate { ShutdownAndExit(); };

            menu.Items.Add(openItem);
            menu.Items.Add(_pauseMenuItem);
            menu.Items.Add(statusItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(exitItem);

            _trayIcon.ContextMenuStrip = menu;
            _trayIcon.DoubleClick += delegate { OpenAppWindow(true); };
        }

        private static void StopOwnedServer()
        {
            if (!_ownedServer) return;
            _ownedServer = false;

            PostHostAction(ShutdownUrl(_port), "{}");

            try
            {
                if (_nodeProc != null && !_nodeProc.HasExited)
                {
                    if (!_nodeProc.WaitForExit(2000))
                    {
                        _nodeProc.Kill();
                        _nodeProc.WaitForExit(1500);
                    }
                }
            }
            catch { }

            if (_job != null)
            {
                try { _job.Dispose(); } catch { }
                _job = null;
            }
        }

        private static void ShutdownAndExit()
        {
            StopOwnedServer();
            DisposeTray();
            Application.Exit();
        }

        private static void DisposeTray()
        {
            if (_trayIcon != null)
            {
                _trayIcon.Visible = false;
                _trayIcon.Dispose();
                _trayIcon = null;
            }
        }

        private static void OnSessionEnding(object sender, SessionEndingEventArgs e)
        {
            StopOwnedServer();
            DisposeTray();
        }

        private static void OnApplicationExit(object sender, EventArgs e)
        {
            StopOwnedServer();
            DisposeTray();
        }
    }
}
