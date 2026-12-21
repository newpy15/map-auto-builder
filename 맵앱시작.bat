@echo off
chcp 65001 >nul
cd /d "%~dp0"
set LOG=%~dp0setup.log
echo ===== %date% %time% ===== > "%LOG%"
echo ===== 맵 자동 제작 앱 설치/실행 =====
where node >nul 2>nul
if errorlevel 1 goto nonode
if exist node_modules\electron\dist\electron.exe goto haveelectron
echo [1/3] 패키지를 설치합니다. 몇 분 걸릴 수 있으니 창을 닫지 마세요...
call npm install >> "%LOG%" 2>&1
if exist node_modules\electron\dist\electron.exe goto haveelectron
echo [2/3] Electron 본체를 직접 내려받습니다...
node node_modules\electron\install.js >> "%LOG%" 2>&1
if exist node_modules\electron\dist\electron.exe goto haveelectron
goto fail
:haveelectron
echo [3/3] 바탕화면에 바로가기를 만듭니다...
powershell -NoProfile -Command "$s=(New-Object -ComObject WScript.Shell).CreateShortcut([Environment]::GetFolderPath('Desktop')+'\Map Auto Builder.lnk');$s.TargetPath='wscript.exe';$s.Arguments='\"%~dp0MapApp.vbs\"';$s.IconLocation='%~dp0node_modules\electron\dist\electron.exe,0';$s.WorkingDirectory='%~dp0';$s.Save()" >> "%LOG%" 2>&1
echo 바탕화면에 Map Auto Builder 아이콘을 만들었습니다. 앱을 엽니다.
start "" wscript.exe "%~dp0MapApp.vbs"
echo 완료 >> "%LOG%"
timeout /t 5
exit /b 0
:nonode
echo Node.js 가 설치되어 있지 않습니다. nodejs.org 에서 LTS 를 설치한 뒤 다시 실행하세요.
echo node 없음 >> "%LOG%"
pause
exit /b 1
:fail
echo 설치 실패: electron.exe 가 없습니다. app 폴더의 setup.log 내용을 알려주세요.
echo 실패 >> "%LOG%"
pause
exit /b 1
