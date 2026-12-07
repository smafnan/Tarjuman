; Tarjuman for Windows: one installer with the app, the Node runtime it runs on and the
; launcher behind its shortcuts. Built by "npm run package" (scripts/package.mjs), which
; stages the files and passes AppVersion, StagingDir and OutputDir.

#ifndef AppVersion
  #error Build the installer with "npm run package", not by compiling this script directly.
#endif

[Setup]
; Never change the AppId: Windows recognizes an update of the installed Tarjuman by it.
AppId={{559B88D3-E9C6-4D06-9E4C-97DC28014536}
AppName=Tarjuman
AppVersion={#AppVersion}
AppVerName=Tarjuman {#AppVersion}
AppPublisher=Tarjuman
VersionInfoVersion={#AppVersion}
; For the person who runs it, without administrator rights: {autopf} is then
; %LOCALAPPDATA%\Programs. Only the optional virtual cable asks for approval.
PrivilegesRequired=lowest
DefaultDirName={autopf}\Tarjuman
DisableProgramGroupPage=yes
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
; Windows 10 1809 or newer: what the bundled Node supports, and tar.exe for the cable package.
MinVersion=10.0.17763
OutputDir={#OutputDir}
OutputBaseFilename=Tarjuman-Setup-{#AppVersion}
SetupIconFile={#StagingDir}\tarjuman.ico
UninstallDisplayIcon={app}\Tarjuman.exe
UninstallDisplayName=Tarjuman
Compression=lzma2/ultra64
SolidCompression=yes
WizardStyle=modern
; The running server is stopped by the code below; this is the fallback when that fails.
CloseApplications=force
RestartApplications=no

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Messages]
FinishedLabel=Setup has installed [name] on your computer. Start it from the Start menu or the desktop icon.%n%nOn the first start, add your free Groq or Gemini key under Settings, then open "Use Tarjuman in a call" to connect it to your calling app.

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"
Name: "vbcable"; Description: "Download and install VB-CABLE, the virtual audio cable that carries your translated voice into the call. It is made by VB-Audio (www.vb-cable.com) and is donationware. Windows asks for administrator approval, and needs a restart afterwards."; GroupDescription: "Virtual audio cable (not found on this computer):"; Check: not CableInstalled

[Files]
Source: "{#StagingDir}\*"; DestDir: "{app}"; Excludes: "\app\.env,\tarjuman.ico"; Flags: ignoreversion recursesubdirs createallsubdirs
; Settings someone changed survive an update.
Source: "{#StagingDir}\app\.env"; DestDir: "{app}\app"; Flags: onlyifdoesntexist

[Icons]
Name: "{autoprograms}\Tarjuman"; Filename: "{app}\Tarjuman.exe"; Comment: "Live voice interpreter for calls"
Name: "{autodesktop}\Tarjuman"; Filename: "{app}\Tarjuman.exe"; Comment: "Live voice interpreter for calls"; Tasks: desktopicon

[Run]
Filename: "{app}\Tarjuman.exe"; Description: "Start Tarjuman"; Flags: nowait postinstall skipifsilent

[UninstallDelete]
; The log of the last start. The keys in %APPDATA%\Tarjuman stay for a later installation.
Type: filesandordirs; Name: "{localappdata}\Tarjuman"

[Code]
const
  CableDownload = 'https://download.vb-audio.com/Download_CABLE/VBCABLE_Driver_Pack46.zip';
  CablePage = 'https://vb-audio.com/Cable/';

var
  DownloadPage: TDownloadWizardPage;
  CableDownloaded: Boolean;
  CableJustInstalled: Boolean;

function CableInstalled: Boolean;
begin
  Result := RegKeyExists(HKLM, 'SYSTEM\CurrentControlSet\Services\VBAudioVACMME');
end;

{ Stops only the server of this installation, never another program's Node. }
procedure StopRunningTarjuman;
var
  Node: String;
  ResultCode: Integer;
begin
  Node := ExpandConstant('{app}\runtime\node.exe');
  StringChangeEx(Node, '''', '''''', True);
  Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'),
    '-NoProfile -NonInteractive -Command "Get-Process -Name node -ErrorAction SilentlyContinue | ' +
    'Where-Object { $_.Path -eq ''' + Node + ''' } | Stop-Process -Force"',
    '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
end;

function OnDownloadProgress(const Url, FileName: String; const Progress, ProgressMax: Int64): Boolean;
begin
  Result := True;
end;

procedure InitializeWizard;
begin
  DownloadPage := CreateDownloadPage(SetupMessage(msgWizardPreparing), SetupMessage(msgPreparingDesc), @OnDownloadProgress);
end;

function NextButtonClick(CurPageID: Integer): Boolean;
begin
  Result := True;
  { A silent installation never installs a driver. }
  if (CurPageID = wpReady) and WizardIsTaskSelected('vbcable') and not WizardSilent then
  begin
    DownloadPage.Clear;
    DownloadPage.Add(CableDownload, 'vbcable.zip', '');
    DownloadPage.Show;
    try
      try
        DownloadPage.Download;
        CableDownloaded := True;
      except
        if not DownloadPage.AbortedByUser then
          SuppressibleMsgBox('VB-CABLE could not be downloaded (' + GetExceptionMessage + ').' + #13#10#13#10 +
            'Tarjuman is installed without it. You can install VB-CABLE later from ' + CablePage,
            mbInformation, MB_OK, IDOK);
      end;
    finally
      DownloadPage.Hide;
    end;
  end;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  StopRunningTarjuman;
  Result := '';
end;

procedure InstallCable;
var
  Folder: String;
  ResultCode: Integer;
begin
  Folder := ExpandConstant('{tmp}\vbcable');
  ForceDirectories(Folder);
  if not Exec(ExpandConstant('{sys}\tar.exe'), '-xf "' + ExpandConstant('{tmp}\vbcable.zip') + '" -C "' + Folder + '"',
      '', SW_HIDE, ewWaitUntilTerminated, ResultCode)
    or (ResultCode <> 0) or not FileExists(Folder + '\VBCABLE_Setup_x64.exe') then
  begin
    SuppressibleMsgBox('The VB-CABLE package could not be unpacked. You can install it later from ' + CablePage,
      mbInformation, MB_OK, IDOK);
    exit;
  end;
  SuppressibleMsgBox('VB-CABLE is installed next. Approve the request from Windows, then press "Install Driver" in the VB-CABLE window.',
    mbInformation, MB_OK, IDOK);
  if ShellExec('runas', Folder + '\VBCABLE_Setup_x64.exe', '', Folder, SW_SHOWNORMAL, ewWaitUntilTerminated, ResultCode) then
    CableJustInstalled := CableInstalled
  else
    SuppressibleMsgBox('VB-CABLE was not installed (' + SysErrorMessage(ResultCode) + '). You can install it later from ' + CablePage,
      mbInformation, MB_OK, IDOK);
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if (CurStep = ssPostInstall) and CableDownloaded then
    InstallCable;
end;

{ A new audio driver works only after a restart; the finish page offers it. }
function NeedRestart: Boolean;
begin
  Result := CableJustInstalled;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
begin
  if CurUninstallStep = usUninstall then
    StopRunningTarjuman;
end;
