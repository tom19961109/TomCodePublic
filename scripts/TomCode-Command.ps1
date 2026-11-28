[CmdletBinding()]
param(
    [Parameter(Mandatory, Position=0)]
    [ValidateSet('help', 'capabilities', 'rulesGet', 'rulesUpdate', 'health', 'list', 'quota', 'newThread', 'continueThread', 'status', 'send', 'steer', 'stop', 'setApprovalMode', 'setContinuous', 'phoneStart', 'phoneStatus', 'phoneStop', 'phoneDecide')]
    [string]$Action,
    [string]$Thread,
    [string]$ProfileId,
    [string]$ProjectId,
    [string]$Message,
    [string]$TurnId,
    [string]$WorkId,
    [ValidateSet('ask', 'auto')][string]$ApprovalMode,
    [ValidateSet('ask', 'auto')][string]$RequiredApprovalMode,
    [string]$Address,
    [string]$RequestId,
    [bool]$Approve,
    [bool]$Continuous,
    [long]$Revision,
    [string]$RulesJson
)

$ErrorActionPreference = 'Stop'
$descriptorPath = Join-Path $env:LOCALAPPDATA 'TomCode/command-bridge.json'
if (!(Test-Path -LiteralPath $descriptorPath)) {
    throw 'TomCode 本機指令接口未啟動。請保持新版 TomCode 開啟。'
}

$bridge = Get-Content -LiteralPath $descriptorPath -Raw | ConvertFrom-Json
if ($bridge.url -notmatch '^http://127\.0\.0\.1:[0-9]{1,5}/v1/command$' -or
    $bridge.token -notmatch '^[a-f0-9]{64}$') {
    throw 'TomCode 本機指令接口設定有誤。'
}

$request = @{ action = (@('help', 'capabilities', 'rulesGet', 'rulesUpdate', 'health', 'list', 'quota', 'newThread', 'continueThread', 'status', 'send', 'steer', 'stop', 'setApprovalMode', 'setContinuous', 'phoneStart', 'phoneStatus', 'phoneStop', 'phoneDecide') | Where-Object { $_ -eq $Action }) }
foreach ($name in @('Thread', 'ProfileId', 'ProjectId', 'Message', 'TurnId', 'WorkId', 'ApprovalMode', 'RequiredApprovalMode', 'Continuous', 'Address', 'RequestId', 'Approve')) {
    if ($PSBoundParameters.ContainsKey($name)) {
        $field = $name.Substring(0, 1).ToLowerInvariant() + $name.Substring(1)
        $request[$field] = if ($name -in @('ApprovalMode', 'RequiredApprovalMode')) {
            $PSBoundParameters[$name].ToLowerInvariant()
        } else {
            $PSBoundParameters[$name]
        }
    }
}
if ($Action -eq 'rulesUpdate') {
    if (!$PSBoundParameters.ContainsKey('Revision') -or !$PSBoundParameters.ContainsKey('RulesJson') -or $RulesJson -notmatch '^\s*\[') {
        throw '請提供 -Revision 與 -RulesJson（JSON 陣列）。'
    }
    $request.revision = $Revision
    $rules = ConvertFrom-Json -InputObject ('{"groups":' + $RulesJson + '}')
    if (@($rules.PSObject.Properties).Count -ne 1 -or $rules.groups -isnot [array]) {
        throw '守則須為 JSON 陣列。'
    }
    $request.groups = $rules.groups
}
$body = [Text.Encoding]::UTF8.GetBytes(($request | ConvertTo-Json -Compress -Depth 10))
$options = @{
    Uri = $bridge.url
    Body = $body
    Method = 'Post'
    ContentType = 'application/json; charset=utf-8'
    Headers = @{ Authorization = 'Bearer ' + $bridge.token }
    MaximumRedirection = 0
    TimeoutSec = 20
    UseBasicParsing = $true
}
Invoke-RestMethod @options
