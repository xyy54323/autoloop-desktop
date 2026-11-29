[Setup]
AppId=AutoloopDesk
AppName=Autoloop
AppVersion={#AppVersion}
DefaultDirName={localappdata}\Programs\Autoloop
DisableDirPage=no
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
WizardStyle=modern
SetupIconFile=..\electron\autoloop.ico
UninstallDisplayIcon={app}\resources\app\electron\autoloop.ico
CloseApplications=yes
CloseApplicationsFilter=Autoloop.exe,node.exe,python.exe,*.dll,*.pyd
RestartApplications=no
OutputBaseFilename=Autoloop-Setup-{#AppVersion}-x64
Compression=lzma2/fast
SolidCompression=yes

[Tasks]
Name: desktopicon; Description: "{cm:CreateDesktopIcon}"; Flags: unchecked

[Files]
Source: "{#PayloadDir}\*"; DestDir: "{app}"; Excludes: "__pycache__\*,*.pyc"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\backend\install-data.mjs"; Flags: dontcopy

[Icons]
Name: "{autoprograms}\Autoloop"; Filename: "{app}\Autoloop.exe"; WorkingDir: "{app}"; IconFilename: "{app}\resources\app\electron\autoloop.ico"; AppUserModelID: "AutoloopDesk"
Name: "{autodesktop}\Autoloop"; Filename: "{app}\Autoloop.exe"; WorkingDir: "{app}"; IconFilename: "{app}\resources\app\electron\autoloop.ico"; AppUserModelID: "AutoloopDesk"; Tasks: desktopicon

[Run]
Filename: "{app}\Autoloop.exe"; WorkingDir: "{app}"; Description: "{cm:LaunchProgram,Autoloop}"; Flags: nowait postinstall skipifsilent; Check: DataReady

[Code]
const
  UninstallKey = 'Software\Microsoft\Windows\CurrentVersion\Uninstall\AutoloopDesk_is1';
  LoginKey = 'Software\Microsoft\Windows\CurrentVersion\Run';
  DataMarker = '\Data\.autoloop-install-data';

var
  PreviousInstall, SourceHome, SourceProfile: String;
  Prepared: Boolean;

function DataReady(): Boolean;
begin
  Result := Prepared;
end;

function MigrationConfirmedByCommandLine(): Boolean;
var
  Index: Integer;
begin
  Result := True;
  for Index := 1 to ParamCount do
    if CompareText(ParamStr(Index), '/MIGRATE') = 0 then Exit;
  Result := False;
end;

function RunDataHelper(const InstallDir, Script, Mode, Target, Home, Profile: String; var Problem: String): Boolean;
var
  ExitCode: Integer;
  Details: TArrayOfString;
  Report: String;
begin
  Report := ExpandConstant('{tmp}\autoloop-data-error.txt');
  DeleteFile(Report);
  Result := Exec(InstallDir + '\resources\node\node.exe',
    '"' + Script + '" ' + Mode + ' "' + Target + '" "' + Home + '" "' + Profile + '" "' + Report + '"',
    InstallDir, SW_HIDE, ewWaitUntilTerminated, ExitCode) and (ExitCode = 0);
  if not Result then
  begin
    if LoadStringsFromFile(Report, Details) and (GetArrayLength(Details) > 0) then
      Problem := Details[0]
    else
      Problem := 'Autoloop could not prepare its data directory. Please check the installation path and retry.';
  end;
end;

function StopPackagedScheduler(const InstallDir, Home: String; CheckIdle: Boolean; var Problem: String): Boolean;
var
  Locator, Services, Processes, Running: Variant;
  ExpectedExecutable, QueryPath, Command: String;
  Index: Integer;
begin
  Result := True;
  ExpectedExecutable := InstallDir + '\resources\node\node.exe';
  if (InstallDir = '') or not FileExists(ExpectedExecutable) then
    Exit;
  try
    Locator := CreateOleObject('WbemScripting.SWbemLocator');
    Services := Locator.ConnectServer('.', 'root\CIMV2');
    QueryPath := ExpectedExecutable;
    StringChangeEx(QueryPath, '\', '\\', True);
    StringChangeEx(QueryPath, #39, '\' + #39, True);
    Processes := Services.ExecQuery('SELECT * FROM Win32_Process WHERE ExecutablePath = ' + #39 + QueryPath + #39);
    for Index := 0 to Processes.Count - 1 do
    begin
      Running := Processes.ItemIndex(Index);
      Command := Running.CommandLine;
      if (Pos('agent-autoloop.ts', Command) > 0) and (Copy(Command, Length(Command) - 2, 3) = ' up') then
      begin
        if CheckIdle and not RunDataHelper(InstallDir, ExpandConstant('{tmp}\install-data.mjs'), 'check', Home, '', '', Problem) then
        begin
          Result := False;
          Exit;
        end;
        Log('Stopping the Autoloop scheduler from this installation.');
        if Running.Terminate(0) <> 0 then
        begin
          Problem := 'Please close the Autoloop scheduler before continuing.';
          Result := False;
          Exit;
        end;
      end;
    end;
  except
    Result := False;
    Problem := 'Unable to inspect the Autoloop scheduler. ' + GetExceptionMessage;
  end;
end;

function DataHome(const InstallDir: String): String;
begin
  if FileExists(InstallDir + DataMarker) then
    Result := InstallDir + '\Data'
  else
    Result := ExpandConstant('{%USERPROFILE}\.agent-autoloop');
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Target, Probe: String;
begin
  Result := '';
  Target := ExpandConstant('{app}');
  PreviousInstall := '';
  RegQueryStringValue(HKCU, UninstallKey, 'Inno Setup: App Path', PreviousInstall);
  SourceHome := '';
  SourceProfile := '';
  if not FileExists(Target + DataMarker) then
  begin
    if DirExists(Target + '\Data') or FileExists(Target + '\Data') then
    begin
      Result := 'The selected location already contains a Data folder from an unknown source. Back it up and choose another location.';
      Exit;
    end;
    if (PreviousInstall <> '') and FileExists(PreviousInstall + DataMarker) then
    begin
      SourceHome := DataHome(PreviousInstall);
      SourceProfile := SourceHome + '\desktop-data';
    end
    else
    begin
      SourceHome := ExpandConstant('{%USERPROFILE}\.agent-autoloop');
      SourceProfile := ExpandConstant('{%APPDATA}\Autoloop');
    end;
    if not DirExists(SourceHome) then SourceHome := '';
    if not DirExists(SourceProfile) then SourceProfile := '';
    if (SourceHome <> '') or (SourceProfile <> '') then
      if not MigrationConfirmedByCommandLine() then
        if SuppressibleMsgBox('Copy existing Autoloop data to the selected installation?' + #13#10#13#10 +
          'Scheduler data: ' + SourceHome + #13#10 + 'Desktop data: ' + SourceProfile + #13#10 +
          'Destination: ' + Target + '\Data' + #13#10#13#10 +
          'Your original data will be kept. Exit the old desktop and let any running jobs finish before continuing.',
          mbConfirmation, MB_YESNO, IDNO) <> IDYES then
        begin
          Result := 'Data migration was not confirmed. No data was changed. For a silent upgrade, use /MIGRATE to confirm the copy.';
          Exit;
        end;
  end;
  if not ForceDirectories(Target) then
  begin
    Result := 'Choose an installation directory that your Windows account can write to.';
    Exit;
  end;
  Probe := Target + '\.autoloop-install-probe-' + GetDateTimeString('yyyymmddhhnnsszzz', '-', '-');
  if FileExists(Probe) or DirExists(Probe) or
    not SaveStringToFile(Probe, 'Autoloop', False) or not DeleteFile(Probe) then
    Result := 'Choose an installation directory that your Windows account can write to.';
  if Result <> '' then Exit;
  ExtractTemporaryFile('install-data.mjs');
  if (PreviousInstall <> '') and (CompareText(PreviousInstall, Target) <> 0) then
    if not StopPackagedScheduler(PreviousInstall, DataHome(PreviousInstall), True, Result) then Exit;
  if not StopPackagedScheduler(Target, DataHome(Target), True, Result) then Exit;
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  Target, Problem, Command: String;
begin
  if CurStep <> ssPostInstall then Exit;
  Target := ExpandConstant('{app}');
  Prepared := RunDataHelper(Target, Target + '\resources\app\backend\install-data.mjs',
    'prepare', Target, SourceHome, SourceProfile, Problem);
  if not Prepared then
  begin
    Log(Problem);
    SuppressibleMsgBox(Problem + #13#10 + 'The original data was kept. Re-run the installer to retry.',
      mbError, MB_OK, IDOK);
    Exit;
  end;
  if (PreviousInstall <> '') and (CompareText(PreviousInstall, Target) <> 0) and
    RegQueryStringValue(HKCU, LoginKey, 'AutoloopDesk', Command) and
    (CompareText(Command, '"' + PreviousInstall + '\Autoloop.exe" --autoloop-background') = 0) then
    RegWriteStringValue(HKCU, LoginKey, 'AutoloopDesk', '"' + Target + '\Autoloop.exe" --autoloop-background');
end;

function GetCustomSetupExitCode(): Integer;
begin
  if Prepared then Result := 0
  else Result := 8;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  Command, Problem: String;
begin
  if CurUninstallStep = usUninstall then
  begin
    StopPackagedScheduler(ExpandConstant('{app}'), '', False, Problem);
    if RegQueryStringValue(HKCU, LoginKey, 'AutoloopDesk', Command) and
      (CompareText(Command, '"' + ExpandConstant('{app}\Autoloop.exe') + '" --autoloop-background') = 0) then
      RegDeleteValue(HKCU, LoginKey, 'AutoloopDesk');
  end;
end;
