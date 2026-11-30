import test from "node:test";
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {fileURLToPath} from "node:url";

test("the Windows repair preserves the existing task and identity, and starts only a failed registered broker", {skip:process.platform !== "win32"}, () => {
  const source = fileURLToPath(new URL("../windows/install-template.ps1",import.meta.url));
  const script = [
    "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'",
    "$tokens=$null; $errors=$null",
    "$tree=[Management.Automation.Language.Parser]::ParseFile($env:CAL_EATS_TEST_TEMPLATE,[ref]$tokens,[ref]$errors)",
    "if ($errors.Count) { throw $errors[0].Message }",
    "foreach ($name in @('New-TerminalRecoveryTrigger','Test-TerminalRecoveryTrigger','Add-TerminalRecoverySchedule')) {",
    " $fn=$tree.Find({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name},$true)",
    " . ([scriptblock]::Create($fn.Extent.Text))",
    "}",
    "$repair=$tree.Find({param($n) $n -is [Management.Automation.Language.IfStatementAst] -and $n.Extent.Text.StartsWith('if ($UpdateConnectionScheduleOnly)') -and $n.Extent.Text.Contains('Add-TerminalRecoverySchedule')},$true)",
    "if (-not $repair) { throw 'Maintenance entry point missing' }",
    "$entry=[scriptblock]::Create($repair.Extent.Text)",
    "$real=New-TerminalRecoveryTrigger",
    "if (-not (Test-TerminalRecoveryTrigger @($real)) -or $real.Repetition.StopAtDurationEnd -or $real.EndBoundary) { throw 'Expected a permanent five minute native trigger' }",
    "$TerminalTaskName='Test broker'; $UpdateConnectionScheduleOnly=$true; $TerminalConfig='fixture-config'; $IdentityPath='fixture-identity'; $ExpectedTerminalId=[guid]::NewGuid()",
    "function Test-Path {param($LiteralPath,$PathType) return $true}",
    "function Get-Content {param($LiteralPath,[switch]$Raw) if ($LiteralPath -ne 'fixture-identity') { throw 'Unexpected file read' }; return ($identity | ConvertTo-Json -Compress)}",
    "function Get-ScheduledTaskInfo {param($TaskName,$TaskPath,$ErrorAction) return @{LastTaskResult=$result}}",
    "function Get-ScheduledTask {param($TaskName,$TaskPath,$ErrorAction) return $ExistingTask}",
    "function Set-ScheduledTask {param($TaskName,$TaskPath,$Trigger,$ErrorAction) if ($TaskName -ne $TerminalTaskName -or $TaskPath -ne '\\' -or ($args.Count -gt 0)) {throw 'Unexpected task mutation'}; $script:writes++; $ExistingTask.Triggers=$Trigger}",
    "function Start-ScheduledTask {param($TaskName,$TaskPath,$ErrorAction) if ($TaskName -ne $TerminalTaskName -or $TaskPath -ne '\\') {throw 'Unexpected task start'}; $script:starts++; $ExistingTask.State='Running'}",
    "$old=New-ScheduledTaskTrigger -AtStartup",
    "foreach($case in @('running','failed','manually-stopped','disabled','identity-mismatch','unpaired','not-single-instance','custom-recovery')) {",
    " $writes=0; $starts=0; $failed=$false; $result=1",
    " $identity=@{schemaVersion=1;product='calai-business-terminal';paired=$true;terminalId=$ExpectedTerminalId.ToString('D')}",
    " $ExistingTask=[pscustomobject]@{State='Running';Settings=@{Enabled=$true;MultipleInstances='IgnoreNew'};Triggers=@($old)}",
    " switch ($case) {",
    " 'failed' {$ExistingTask.State='Ready'}",
    " 'manually-stopped' {$ExistingTask.State='Ready';$result=0x41306}",
    " 'disabled' {$ExistingTask.State='Disabled'}",
    " 'identity-mismatch' {$identity.terminalId=[guid]::NewGuid().ToString()}",
    " 'unpaired' {$identity.paired=$false}",
    " 'not-single-instance' {$ExistingTask.Settings.MultipleInstances='Parallel'}",
    " 'custom-recovery' {$custom=New-TerminalRecoveryTrigger;$custom.Enabled=$false;$ExistingTask.Triggers+=@($custom)}",
    " }",
    " try { & $entry | Out-Null } catch { $failed=$true }",
    " if ($case -in @('running','failed')) {",
    "  if ($failed -or $writes -ne 1 -or $starts -ne [int]($case -eq 'failed')) { throw ('Failed repair case '+$case) }",
    "  if ($ExistingTask.Triggers.Count -ne 2 -or $ExistingTask.Triggers[0] -ne $old -or -not (Test-TerminalRecoveryTrigger $ExistingTask.Triggers)) { throw 'Original boot trigger must be preserved' }",
    "  & $entry | Out-Null; if ($writes -ne 1) {throw 'Repair must be idempotent'}",
    " } elseif (-not $failed -or $writes -or $starts) { throw ('Changed task for '+$case) }",
    "}",
    "Write-Output 'Eight repair cases passed'"
  ].join("\r\n");
  const result=spawnSync("powershell.exe",["-NoProfile","-NonInteractive","-EncodedCommand",Buffer.from(script,"utf16le").toString("base64")],
    {encoding:"utf8",timeout:45000,windowsHide:true,env:{...process.env,CAL_EATS_TEST_TEMPLATE:source}});
  assert.equal(result.status,0,result.stderr || String(result.error));
  assert.match(result.stdout,/Eight repair cases passed/);
});
