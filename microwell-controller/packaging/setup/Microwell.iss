; Inno Setup 6.7.3. The installer runs in x86 mode. Each computer receives
; exactly one matching native interpreter and its unmodified portable payload.
[Setup]
AppId=MicrowellFlow
AppName=Microwell Flow
AppVersion={#AppVersion}
AppVerName=Microwell Flow {#AppVersion}
VersionInfoVersion={#AppVersion}.0
VersionInfoDescription=Microwell Flow for Windows
DefaultDirName={localappdata}\Programs\Microwell Flow
DefaultGroupName=Microwell Flow
DisableProgramGroupPage=yes
DisableWelcomePage=no
PrivilegesRequired=lowest
MinVersion=10.0
SetupArchitecture=x86
ArchitecturesAllowed=x86os or x64os or arm64
AppMutex=MicrowellFlow.Controller.021
SetupMutex=MicrowellFlow.Setup
CloseApplications=no
RestartApplications=no
AllowCancelDuringInstall=no
WizardStyle=modern
Compression=lzma2/normal
SolidCompression=yes
SetupIconFile=Microwell.ico
UninstallDisplayIcon={app}\Microwell.ico
OutputBaseFilename=Microwell_Flow_v{#AppVersion}_Setup
OutputDir={#Destination}

[Languages]
Name: "zhTW"; MessagesFile: "{#Stage}\ChineseTraditional.isl"
Name: "en"; MessagesFile: "compiler:Default.isl"

[CustomMessages]
zhTW.Desktop=在桌面建立捷徑
en.Desktop=Create a desktop shortcut
zhTW.Target=將安裝的 Windows 版本
en.Target=Windows runtime to install
zhTW.CloseFirst=請先在程式內停止執行，確認設備已停止，再關閉 Microwell Flow 啟動視窗。
en.CloseFirst=Stop the run in Microwell Flow, confirm that the devices have stopped, then close the console.
zhTW.Different=這個資料夾已安裝其他架構的版本。請先解除舊版安裝。
en.Different=This folder contains another architecture. Uninstall that version before switching.
zhTW.OpenFlow=開啟 Microwell Flow
en.OpenFlow=Open Microwell Flow

[Tasks]
Name: "desktopicon"; Description: "{cm:Desktop}"

[Files]
Source: "{#Stage}\arm64\*"; DestDir: "{app}\payload"; Flags: ignoreversion recursesubdirs; Check: UseARM64
Source: "{#Stage}\x64\*"; DestDir: "{app}\payload"; Flags: ignoreversion recursesubdirs; Check: UseX64
Source: "{#Stage}\x86\*"; DestDir: "{app}\payload"; Flags: ignoreversion recursesubdirs; Check: UseX86
Source: "Microwell.ico"; DestDir: "{app}"; Flags: ignoreversion
Source: "launcher.py"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
Name: "{userprograms}\Microwell Flow"; Filename: "{app}\payload\runtime\python.exe"; Parameters: "-X utf8 -B ""{app}\launcher.py"""; WorkingDir: "{app}"; IconFilename: "{app}\Microwell.ico"
Name: "{userdesktop}\Microwell Flow"; Filename: "{app}\payload\runtime\python.exe"; Parameters: "-X utf8 -B ""{app}\launcher.py"""; WorkingDir: "{app}"; IconFilename: "{app}\Microwell.ico"; Tasks: desktopicon

[Run]
Filename: "{app}\payload\runtime\python.exe"; Parameters: "-X utf8 -B ""{app}\launcher.py"""; WorkingDir: "{app}"; Description: "{cm:OpenFlow}"; Flags: nowait postinstall skipifsilent

[Code]
function TargetArch: String;
begin
  case ProcessorArchitecture of
    paArm64: Result := 'arm64';
    paX86: Result := 'x86';
    paX64:
      begin
        { Exercise the 32-bit payload under WOW64 on a Windows x64 test host. }
        if ExpandConstant('{param:MWARCH|}') = 'x86' then
          Result := 'x86'
        else
          Result := 'x64';
      end;
  else
    Result := '';
  end;
end;

function UseARM64: Boolean;
begin
  Result := TargetArch = 'arm64';
end;

function UseX64: Boolean;
begin
  Result := TargetArch = 'x64';
end;

function UseX86: Boolean;
begin
  Result := TargetArch = 'x86';
end;

function InitializeSetup: Boolean;
begin
  Result := TargetArch <> '';
end;

function UpdateReadyMemo(Space, NewLine, MemoUserInfoInfo, MemoDirInfo,
  MemoTypeInfo, MemoComponentsInfo, MemoGroupInfo, MemoTasksInfo: String): String;
begin
  Result := CustomMessage('Target') + Space + Uppercase(TargetArch) +
            NewLine + NewLine + MemoDirInfo + NewLine + NewLine + MemoTasksInfo;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Prev: AnsiString;
  Info: String;
begin
  Result := '';
  if CheckForMutexes('MicrowellFlow.Controller.021') then
  begin
    Result := CustomMessage('CloseFirst');
    Exit;
  end;
  Info := ExpandConstant('{app}\payload\BUILD_INFO.json');
  if FileExists(Info) then
    if (not LoadStringFromFile(Info, Prev)) or
       (Pos('"architecture": "' + TargetArch + '"', String(Prev)) = 0) then
      Result := CustomMessage('Different');
end;
