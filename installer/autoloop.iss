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
UninstallDisplayIcon={app}\Autoloop.exe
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

[Icons]
Name: "{autoprograms}\Autoloop"; Filename: "{app}\Autoloop.exe"; WorkingDir: "{app}"
Name: "{autodesktop}\Autoloop"; Filename: "{app}\Autoloop.exe"; WorkingDir: "{app}"; Tasks: desktopicon

[Run]
Filename: "{app}\Autoloop.exe"; WorkingDir: "{app}"; Description: "{cm:LaunchProgram,Autoloop}"; Flags: nowait postinstall skipifsilent

[Code]
function StopPackagedScheduler(): Boolean;
var
  Locator, Services, Processes, Running: Variant;
  ExpectedExecutable, QueryPath, Command: String;
  Index: Integer;
begin
  Result := True;
  ExpectedExecutable := ExpandConstant('{app}\resources\node\node.exe');
  if not FileExists(ExpectedExecutable) then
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
        Log('Stopping the Autoloop scheduler from this installation.');
        if Running.Terminate(0) <> 0 then
          Result := False;
      end;
    end;
  except
    Result := False;
    Log('Unable to inspect the Autoloop scheduler: ' + GetExceptionMessage);
  end;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  Result := '';
  if not StopPackagedScheduler() then
    Result := 'Close the Autoloop scheduler before updating.';
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  Command, Executable: String;
begin
  if CurUninstallStep = usUninstall then
  begin
    StopPackagedScheduler();
    Executable := ExpandConstant('{app}\Autoloop.exe');
    if RegQueryStringValue(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Run', 'AutoloopDesk', Command) and
      (CompareText(Command, '"' + Executable + '" --autoloop-background') = 0) then
      RegDeleteValue(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Run', 'AutoloopDesk');
  end;
end;
