; Tarjuman for Windows: one installer with the desktop app, which is Electron with Tarjuman's
; code in an archive, its audio helper and its icon. Built by "npm run package"
; (scripts/package.mjs), which packages the app and passes AppVersion, StagingDir (the app
; folder with Tarjuman.exe in it), OutputDir and ProjectUrl.

#ifndef AppVersion
  #error Build the installer with "npm run package", not by compiling this script directly.
#endif
; x64compatible below and the download page of the virtual cable need Inno Setup 6.3.
#if VER < EncodeVer(6,3,0)
  #error Inno Setup 6.3 or newer is needed.
#endif
; Windows version resources take four numbers: a pre-release suffix such as -rc.1 is left out.
#define NumericVersion Copy(AppVersion, 1, (Pos("-", AppVersion) > 0 ? Pos("-", AppVersion) - 1 : Len(AppVersion)))
; The project's address: the "origin" of the checkout (scripts/projectUrl.mjs). Without one the
; setup names no address.
#ifndef ProjectUrl
  #define ProjectUrl ""
#endif
#define GuideNote (ProjectUrl != "" ? " (" + ProjectUrl + "/blob/main/docs/INSTALL.md)" : "")

[Setup]
; Never change the AppId: Windows recognizes an update of the installed Tarjuman by it, and
; an installation of the browser version (2.0.x) is updated to the desktop app by it.
AppId={{559B88D3-E9C6-4D06-9E4C-97DC28014536}
AppName=Tarjuman
AppVersion={#AppVersion}
AppVerName=Tarjuman {#AppVersion}
AppPublisher=Tarjuman contributors
AppCopyright=Copyright (c) 2026 Tarjuman contributors. MIT License.
; Shown under "Installed apps" and in the version details of the setup file.
#if ProjectUrl != ""
AppPublisherURL={#ProjectUrl}
AppSupportURL={#ProjectUrl}/issues
AppUpdatesURL={#ProjectUrl}/releases
#endif
AppComments=Live voice interpreter for calls
VersionInfoVersion={#NumericVersion}
VersionInfoProductName=Tarjuman
VersionInfoProductVersion={#NumericVersion}
VersionInfoDescription=Tarjuman Setup
VersionInfoCompany=Tarjuman contributors
VersionInfoCopyright=Copyright (c) 2026 Tarjuman contributors
LicenseFile={#LicenseFile}
; Two setups at once would replace the same files.
SetupMutex=TarjumanSetup,Global\TarjumanSetup
; For the person who runs it, without administrator rights: {autopf} is then
; %LOCALAPPDATA%\Programs. Only the optional virtual cable asks for approval.
PrivilegesRequired=lowest
DefaultDirName={autopf}\Tarjuman
DisableProgramGroupPage=yes
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
; Windows 10 1809 or newer: what Electron needs, and tar.exe for the cable package.
MinVersion=10.0.17763
OutputDir={#OutputDir}
OutputBaseFilename=Tarjuman-Setup-{#AppVersion}
SetupIconFile={#StagingDir}\resources\tarjuman.ico
UninstallDisplayIcon={app}\Tarjuman.exe
UninstallDisplayName=Tarjuman
Compression=lzma2/ultra64
SolidCompression=yes
WizardStyle=modern
; The running app is stopped by the code below; this is the fallback when that fails.
CloseApplications=force
RestartApplications=no

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Messages]
FinishedLabel=Setup has installed [name] on your computer. Start it from the Start menu or the desktop icon.%n%nOn the first start, add your free Groq or Gemini key under Settings, then open "Use Tarjuman in a call" to connect it to your calling app.

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"
Name: "vbcable"; Description: "Download and install VB-CABLE, the virtual audio cable that carries your translated voice into the call. It is made by VB-Audio (www.vb-cable.com) and is donationware. Windows asks for administrator approval, and needs a restart afterwards."; GroupDescription: "Virtual audio cable (not found on this computer):"; Check: not CableInstalled

[InstallDelete]
; The browser version (2.0.x) kept its Node runtime and its app here; the desktop app has
; neither, and a leftover app\node_modules would only take space.
Type: filesandordirs; Name: "{app}\runtime"
Type: filesandordirs; Name: "{app}\app"

[Files]
Source: "{#StagingDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
; The id ties the taskbar button to the app's window (src/desktop/main.ts sets the same one).
Name: "{autoprograms}\Tarjuman"; Filename: "{app}\Tarjuman.exe"; AppUserModelID: "Tarjuman.Desktop"; Comment: "Live voice interpreter for calls"
Name: "{autodesktop}\Tarjuman"; Filename: "{app}\Tarjuman.exe"; AppUserModelID: "Tarjuman.Desktop"; Comment: "Live voice interpreter for calls"; Tasks: desktopicon

[Run]
Filename: "{app}\Tarjuman.exe"; Description: "Start Tarjuman"; Flags: nowait postinstall skipifsilent

[UninstallDelete]
; The log of the last start. The keys in %APPDATA%\Tarjuman stay for a later installation,
; unless the person says otherwise (see CurUninstallStepChanged).
Type: filesandordirs; Name: "{localappdata}\Tarjuman"

[Code]
const
  CableDownload = 'https://download.vb-audio.com/Download_CABLE/VBCABLE_Driver_Pack46.zip';
  { The package is run with administrator rights, so only this exact file is accepted
    (checked on 2026-12-10: 1,324,680 bytes, its VBCABLE_Setup_x64.exe signed by VB-Audio's
    author). When VB-Audio changes the package, the download stops with a hash error and the
    message below points to the manual installation. }
  CableSha256 = 'bc44e8974191a5a2427d6c979e2dab08dbb09925f3f435dfa2f0ba3e45b6eb90';
  CablePage = 'https://vb-audio.com/Cable/';

var
  DownloadPage: TDownloadWizardPage;
  CableDownloaded: Boolean;
  CableJustInstalled: Boolean;

function CableInstalled: Boolean;
begin
  Result := RegKeyExists(HKLM, 'SYSTEM\CurrentControlSet\Services\VBAudioVACMME');
end;

{ The path as a PowerShell string between single quotes. }
function PowerShellPath(const Path: String): String;
begin
  Result := Path;
  StringChangeEx(Result, '''', '''''', True);
  Result := '''' + Result + '''';
end;

{ Stops the programs of this installation: the desktop app with its engine, the Node server
  of the browser version, and the audio helper. Matched by their full path in the
  installation folder, never by name, so that another program's Node or Electron is left
  alone. The app is asked to close and given a few seconds; what still runs then is ended.
  The audio helper comes last and gets a moment of its own: when the app goes, it gives the
  calling program its volume back and ends by itself. }
procedure StopRunningTarjuman;
var
  Apps, Helper: String;
  ResultCode: Integer;
begin
  Apps := PowerShellPath(ExpandConstant('{app}\Tarjuman.exe')) + ',' +
    PowerShellPath(ExpandConstant('{app}\runtime\node.exe'));
  Helper := PowerShellPath(ExpandConstant('{app}\resources\TarjumanAudio.exe'));
  Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'),
    '-NoProfile -NonInteractive -Command "' +
    'function Ours($paths) { @(Get-Process -Name Tarjuman,TarjumanAudio,node -ErrorAction SilentlyContinue | Where-Object { $_.Path -and ($paths -contains $_.Path) }) }; ' +
    'function WaitGone($paths, $seconds) { $until = (Get-Date).AddSeconds($seconds); while ((Ours $paths).Count -gt 0 -and (Get-Date) -lt $until) { Start-Sleep -Milliseconds 250 } }; ' +
    '$apps = @(' + Apps + '); $helper = @(' + Helper + '); ' +
    'Ours $apps | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object { [void]$_.CloseMainWindow() }; ' +
    'WaitGone $apps 4; ' +
    'Ours $apps | ForEach-Object { Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue }; ' +
    'WaitGone $helper 3; ' +
    'Ours $helper | ForEach-Object { Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue }"',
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
    DownloadPage.Add(CableDownload, 'vbcable.zip', CableSha256);
    DownloadPage.Show;
    try
      try
        DownloadPage.Download;
        CableDownloaded := True;
      except
        if not DownloadPage.AbortedByUser then
          SuppressibleMsgBox('VB-CABLE could not be downloaded, or the downloaded file was not the expected one (' +
            GetExceptionMessage + ').' + #13#10#13#10 +
            'Tarjuman is installed without it. Install VB-CABLE yourself from ' + CablePage +
            ' as the installation guide describes{#GuideNote}, then restart the computer.',
            mbInformation, MB_OK, IDOK);
      end;
    finally
      DownloadPage.Hide;
    end;
  end;
end;

// The browser version (2.0.x) kept its settings in a file inside the installation: a
// proxy, another port, model names. That folder is removed by this update, and the desktop
// app reads the same names from the person's own folder, so the file moves there, unless
// there is one already. (PORT in it no longer counts: the desktop app has its own.)
procedure KeepSettingsOfBrowserVersion;
var
  Old, Kept: String;
begin
  Old := ExpandConstant('{app}\app\.env');
  Kept := ExpandConstant('{userappdata}\Tarjuman\.env');
  if FileExists(Old) and not FileExists(Kept) then
  begin
    ForceDirectories(ExtractFileDir(Kept));
    FileCopy(Old, Kept, True);
  end;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  StopRunningTarjuman;
  KeepSettingsOfBrowserVersion;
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
  { Keys and settings are the person's, not the program's: they go only on a yes. A silent
    uninstallation is not asked at all, and keeps them: nobody is there to answer. }
  if (CurUninstallStep = usPostUninstall) and not UninstallSilent then
    if SuppressibleMsgBox('Remove your keys and settings as well?' + #13#10#13#10 +
        'They are kept in ' + ExpandConstant('{userappdata}\Tarjuman') + ' and are used again if you install Tarjuman later.',
        mbConfirmation, MB_YESNO or MB_DEFBUTTON2, IDNO) = IDYES then
      DelTree(ExpandConstant('{userappdata}\Tarjuman'), True, True, True);
end;
