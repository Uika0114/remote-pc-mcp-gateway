function Start-TunnelSshProcess {
    param(
        [string[]]$SshArguments,
        [string]$ScriptBase64 = "",
        [string]$OutputPath,
        [string]$ErrorPath,
        [string]$Executable = 'ssh'
    )
    if ([IO.Path]::GetFileNameWithoutExtension($Executable) -ieq 'ssh') {
        $Executable = (Get-Command ssh.exe -CommandType Application -ErrorAction Stop).Source
    }
    $process = [Diagnostics.Process]::new()
    $output = $null; $errorOutput = $null
    try {
        $info = [Diagnostics.ProcessStartInfo]::new()
        $info.FileName = $Executable
        $info.UseShellExecute = $false
        $info.CreateNoWindow = $true
        $info.RedirectStandardInput = $true
        $info.RedirectStandardOutput = $true
        $info.RedirectStandardError = $true
        foreach ($argument in $SshArguments) { [void]$info.ArgumentList.Add($argument) }
        $process.StartInfo = $info
        $output = [IO.FileStream]::new($OutputPath, 'Create', 'Write', 'ReadWrite', 1, [IO.FileOptions]::Asynchronous)
        $errorOutput = [IO.FileStream]::new($ErrorPath, 'Create', 'Write', 'ReadWrite', 1, [IO.FileOptions]::Asynchronous)
        if (-not $process.Start()) { throw 'SSH process failed to start' }
        $null = $process.Handle
        $outputTask = $process.StandardOutput.BaseStream.CopyToAsync($output)
        $errorTask = $process.StandardError.BaseStream.CopyToAsync($errorOutput)
        if ($ScriptBase64) {
            $writeTask = $process.StandardInput.WriteAsync($ScriptBase64)
            if (-not $writeTask.Wait(15000)) { throw 'SSH handshake or stdin transfer timed out (15s)' }
        }
        $process.StandardInput.Close()
        return [pscustomobject]@{ Process = $process; Output = $output; ErrorOutput = $errorOutput; CopyTasks = [Threading.Tasks.Task[]]@($outputTask,$errorTask) }
    } catch {
        $failure = $_
        try { if ($process.Id -and -not $process.HasExited) { $process.Kill($true); [void]$process.WaitForExit(5000) } } catch {}
        try { if ($outputTask -and $errorTask) { [void][Threading.Tasks.Task]::WaitAll([Threading.Tasks.Task[]]@($outputTask,$errorTask),5000) } } catch {}
        if ($output) { $output.Dispose() }
        if ($errorOutput) { $errorOutput.Dispose() }
        $process.Dispose()
        throw $failure
    }
}
