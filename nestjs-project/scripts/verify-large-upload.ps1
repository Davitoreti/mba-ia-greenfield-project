param([int]$TimeoutMinutes = 120)
$ErrorActionPreference = 'Stop'
$projectRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
Set-Location -LiteralPath $projectRoot
$runId = [Guid]::NewGuid().ToString('N')
$artifactRoot = Join-Path $projectRoot '.tmp/large-upload'
if (Test-Path -LiteralPath $artifactRoot) { throw 'Existing .tmp/large-upload: preserve or move the prior evidence before rerunning.' }
New-Item -ItemType Directory -Path $artifactRoot -Force | Out-Null
$apiName = "st-large-api-$runId"
$workerName = "st-large-worker-$runId"
$volumeName = "st-large-temp-$runId"
$composeArgs = @('compose', '-f', 'compose.yaml', '-f', 'scripts/compose.large-upload.yaml')
$process = $null
$samples = [System.Collections.Generic.List[object]]::new()
$controlPath = Join-Path $artifactRoot 'control.json'
function Invoke-DockerChecked([string[]]$Arguments) {
  $result = & docker @Arguments
  if ($LASTEXITCODE -ne 0) { throw "Docker command failed ($LASTEXITCODE): $($Arguments[0])" }
  return $result
}
function Stop-TrialContainers {
  foreach ($containerName in @($apiName, $workerName)) {
    & docker inspect $containerName 2>$null | Out-Null
    if ($LASTEXITCODE -eq 0) {
      & docker logs $containerName 2>&1 | Set-Content -LiteralPath (Join-Path $artifactRoot "$containerName.log")
      Invoke-DockerChecked @('rm', '-f', $containerName) | Out-Null
    }
  }
}
try {
  Invoke-DockerChecked ($composeArgs + @('config', '--quiet')) | Out-Null
  $runnerArgs = @('compose', 'exec', '-T', '-e', 'DB_NAME=streamtube_test', '-e', 'DB_DATABASE=streamtube_test',
    '-e', 'RUN_VIDEO_LARGE_UPLOAD=1', 'nestjs-api', 'npm', 'test', '--', '--runInBand',
    'src/videos/video-large-upload.integration-spec.ts')
  $process = Start-Process -FilePath 'docker' -ArgumentList $runnerArgs -WindowStyle Hidden -PassThru `
    -RedirectStandardOutput (Join-Path $artifactRoot 'runner.stdout.log') `
    -RedirectStandardError (Join-Path $artifactRoot 'runner.stderr.log')
  $deadline = [DateTime]::UtcNow.AddMinutes($TimeoutMinutes)
  while (!(Test-Path -LiteralPath $controlPath)) {
    if ($process.HasExited -or [DateTime]::UtcNow -gt $deadline) { throw 'Runner exited or timed out before creating control.json.' }
    Start-Sleep -Seconds 2
  }
  $control = Get-Content -LiteralPath $controlPath -Raw | ConvertFrom-Json
  if ($control.database -notmatch '^streamtube_test_si032_[a-f0-9]{16}$' -or
      $control.bucket -notmatch '^si0311-[a-f0-9-]+$' -or $control.prefix -notmatch '^large-[a-f0-9-]+$') {
    throw 'Unsafe isolated resource identity.'
  }
  $commonEnv = @('-e', "DB_NAME=$($control.database)", '-e', "DB_DATABASE=$($control.database)", '-e', 'DB_HOST=db',
    '-e', "STORAGE_BUCKET=$($control.bucket)", '-e', "QUEUE_PREFIX=$($control.prefix)",
    '-e', 'JWT_SECRET=large-upload-isolated-test-secret', '-e', 'JWT_REFRESH_SECRET=large-upload-isolated-refresh-secret')
  Invoke-DockerChecked ($composeArgs + @('run', '-d', '--no-deps', '--use-aliases', '--name', $apiName) + $commonEnv + @('large-upload-api')) | Out-Null
  Invoke-DockerChecked ($composeArgs + @('run', '-d', '--no-deps', '--use-aliases', '--name', $workerName,
    '-v', "${volumeName}:/var/tmp/streamtube") + $commonEnv + @('large-upload-worker')) | Out-Null
  # Metrics script is copied only into this run's containers, never into images.
  Invoke-DockerChecked @('cp', (Join-Path $PSScriptRoot 'large-upload-metrics.cjs'), "${apiName}:/tmp/large-upload-metrics.cjs") | Out-Null
  Invoke-DockerChecked @('cp', (Join-Path $PSScriptRoot 'large-upload-metrics.cjs'), "${workerName}:/tmp/large-upload-metrics.cjs") | Out-Null
  while (!$process.HasExited) {
    if ([DateTime]::UtcNow -gt $deadline) { throw 'Large upload verification exceeded orchestration timeout.' }
    $control = Get-Content -LiteralPath $controlPath -Raw | ConvertFrom-Json
    if ($control.phase -eq 'stop_services') { break }
    $api = (Invoke-DockerChecked @('exec', $apiName, 'node', '/tmp/large-upload-metrics.cjs')) | ConvertFrom-Json
    $worker = (Invoke-DockerChecked @('exec', $workerName, 'node', '/tmp/large-upload-metrics.cjs', 'worker')) | ConvertFrom-Json
    $samples.Add(@{ phase = $control.phase; api = $api; worker = $worker })
    Start-Sleep -Seconds 2
  }
} finally {
  $samples | ConvertTo-Json -Depth 6 -AsArray | Set-Content -LiteralPath (Join-Path $artifactRoot 'metrics.json')
  Stop-TrialContainers
  # Remove only the explicitly named, per-run temporary volume.
  & docker volume inspect $volumeName 2>$null | Out-Null
  if ($LASTEXITCODE -eq 0) { Invoke-DockerChecked @('volume', 'rm', $volumeName) | Out-Null }
  Set-Content -LiteralPath (Join-Path $artifactRoot 'services-stopped') -Value 'stopped'
}
if ($process) {
  if (!$process.WaitForExit(90000)) { throw 'Runner did not finish cleanup; inspect the preserved logs and isolated resources.' }
  Get-Content -LiteralPath (Join-Path $artifactRoot 'runner.stdout.log')
  Get-Content -LiteralPath (Join-Path $artifactRoot 'runner.stderr.log')
  if ($process.ExitCode -ne 0) { throw "Large upload verification failed ($($process.ExitCode))." }
}
