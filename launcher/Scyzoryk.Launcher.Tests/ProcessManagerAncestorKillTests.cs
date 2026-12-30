using System.Diagnostics;
using Xunit;

namespace Scyzoryk.Launcher.Tests;

/// <summary>
/// Prawdziwe procesy, zero fejkow: node.exe (nadzorca) uruchamia Scyzoryk.exe, a ten ma
/// zatrzymac WLASNEGO przodka - dokladnie uklad z instalacji aktualizacji z panelu.
/// Kill(entireProcessTree: true) odmawia w takim ukladzie, a wyjatek byl polykany, stad
/// awarie v1.1.14-1.1.17 (patrz ProcessManager.TryKillProcess).
/// </summary>
public sealed class ProcessManagerAncestorKillTests
{
    [Fact]
    public void Stop_WhenCallerIsDescendantOfServer_StillKillsTheServer()
    {
        var systemNode = FindOnPath("node.exe");
        Assert.False(systemNode is null, "node.exe nie znaleziony w PATH - test wymaga prawdziwego node.exe.");
        // Launcher jest self-contained, wiec jego .exe z katalogu testow nie ma obok siebie
        // srodowiska .NET - uruchamiamy to samo Scyzoryk.dll przez dotnet, na konfiguracji testow.
        var dir = AppContext.BaseDirectory;
        var dotnet = Environment.GetEnvironmentVariable("DOTNET_HOST_PATH") ?? "dotnet";

        var runtimeDir = Path.Combine(dir, "node-runtime");
        Directory.CreateDirectory(runtimeDir);
        var nodeExe = Path.Combine(runtimeDir, "node.exe");
        File.Copy(systemNode!, nodeExe, overwrite: true);

        var script = "require('child_process').spawn(process.argv[1], process.argv.slice(2), { detached: true, stdio: 'ignore' }).unref(); setTimeout(() => {}, 60000);";
        var startInfo = new ProcessStartInfo(nodeExe) { UseShellExecute = false, CreateNoWindow = true };
        startInfo.ArgumentList.Add("-e");
        startInfo.ArgumentList.Add(script);
        foreach (var arg in new[]
        {
            dotnet, "exec",
            "--runtimeconfig", Path.Combine(dir, "Scyzoryk.Launcher.Tests.runtimeconfig.json"),
            "--depsfile", Path.Combine(dir, "Scyzoryk.Launcher.Tests.deps.json"),
            Path.Combine(dir, "Scyzoryk.dll"), "--stop",
        }) startInfo.ArgumentList.Add(arg);

        using var server = Process.Start(startInfo)!;
        try
        {
            Assert.True(server.WaitForExit(20000), "Nadzorca przezyl zatrzymanie wywolane przez wlasnego potomka.");
        }
        finally
        {
            if (!server.HasExited) server.Kill(entireProcessTree: true);
            server.WaitForExit(5000);
            try { Directory.Delete(runtimeDir, recursive: true); } catch { /* uchwyt moze chwile zyc */ }
        }
    }

    private static string? FindOnPath(string fileName)
        => (Environment.GetEnvironmentVariable("PATH") ?? string.Empty)
            .Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries)
            .Select(dir => Path.Combine(dir.Trim('"'), fileName))
            .FirstOrDefault(File.Exists);
}
