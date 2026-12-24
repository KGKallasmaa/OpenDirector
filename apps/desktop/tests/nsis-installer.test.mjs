import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const desktopDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const packageJson = JSON.parse(readFileSync(join(desktopDir, 'package.json'), 'utf8'));
const includePath = 'installer/windows/installer.nsh';
const extractStageIncludePath = 'installer/windows/extract-stage.nsh';

const expectedNsisOptions = {
  differentialPackage: false,
  artifactName: 'OpenDirector-v${version}-win-${arch}-unsigned.${ext}',
  deleteAppDataOnUninstall: false,
  oneClick: false,
  perMachine: false,
  allowElevation: false,
  allowToChangeInstallationDirectory: true,
};

const bundledLanguageIds = [
  1033, 1031, 1036, 3082, 2052, 1028, 1041, 1042, 1040, 1043, 1030, 1053,
  1044, 1035, 1049, 2070, 1046, 1045, 1058, 1029, 1051, 1038, 1025, 1055,
  1054, 1066,
];

function readInclude(relativePath = includePath) {
  const path = join(desktopDir, relativePath);
  assert.ok(existsSync(path), `missing ${relativePath}`);
  return readFileSync(path, 'utf8');
}

function macroBody(source, name) {
  const match = source.match(new RegExp(`!macro\\s+${name}\\b([\\s\\S]*?)!macroend`));
  assert.ok(match, `missing macro ${name}`);
  return match[1];
}

function functionBody(source, name) {
  const match = source.match(new RegExp(`Function\\s+${name}\\b([\\s\\S]*?)FunctionEnd`));
  assert.ok(match, `missing function ${name}`);
  return match[1];
}

function assertOrdered(source, parts, label) {
  let cursor = -1;
  for (const part of parts) {
    const index = source.indexOf(part, cursor + 1);
    assert.ok(index > cursor, `${label} missing or out of order: ${part}`);
    cursor = index;
  }
}

function assertNoCommentLines(source, label) {
  assert.doesNotMatch(source, /^\s*[;#]/m, `${label} contains comment lines`);
}

function effectiveStageStrings(source) {
  const strings = new Map();
  const add = (name, langId, text) => {
    if (!strings.has(name)) strings.set(name, new Map());
    assert.ok(!strings.get(name).has(langId), `${name} has duplicate language ${langId}`);
    strings.get(name).set(langId, text);
  };

  const fallbackBody = macroBody(source, 'odLangStringNonChinese');
  const fallbackLanguageIds = [...fallbackBody.matchAll(/^\s*LangString\s+\$\{NAME\}\s+(\d+)\s+"\$\{TEXT\}"\s*$/gm)]
    .map(match => Number(match[1]));
  assert.ok(fallbackLanguageIds.length > 0, 'fallback LangString template is missing');

  for (const match of source.matchAll(/!insertmacro\s+odLangStringNonChinese\s+(\w+)\s+"([^"]*)"/g)) {
    for (const langId of fallbackLanguageIds) add(match[1], langId, match[2]);
  }
  for (const match of source.matchAll(/^\s*LangString\s+(odStage\w+)\s+(\d+)\s+"([^"]*)"\s*$/gm)) {
    add(match[1], Number(match[2]), match[3]);
  }
  return strings;
}

test('desktop NSIS build includes the stage-aware installer scripts and keeps existing options', () => {
  const nsis = packageJson.build?.nsis;
  assert.ok(nsis, 'build.nsis configuration is missing');
  assert.equal(nsis.include, includePath);
  for (const [key, value] of Object.entries(expectedNsisOptions)) {
    assert.equal(nsis[key], value, `build.nsis.${key} changed`);
  }
  assert.ok(existsSync(join(desktopDir, includePath)), `missing ${includePath}`);
  assert.ok(existsSync(join(desktopDir, extractStageIncludePath)), `missing ${extractStageIncludePath}`);
});

test('NSIS include keeps a single visible progress writer with marquee, monotonic checkpoints, and localized stages', () => {
  const source = readInclude();
  assertNoCommentLines(source, includePath);

  assert.match(source, /^!ifndef BUILD_UNINSTALLER\b/m);
  assert.ok(source.trimEnd().endsWith('!endif'));
  assert.match(source, /!addincludedir\s+"\$\{__FILEDIR__\}"/);
  assert.doesNotMatch(source, /!include\s+"[^"]*[\\/]extract-stage\.nsh"/);
  assert.doesNotMatch(source, /\$\{[^}]+\}\/extract-stage\.nsh/);
  assert.doesNotMatch(source, /OD_INCLUDE_DIR/);
  assert.match(source, /!include\s+"getProcessInfo\.nsh"/);
  assert.match(source, /Var\s+\/GLOBAL\s+pid\b/);
  for (const variable of ['odProgressHwnd', 'odProgressLast', 'odProgressMarquee', 'odExtractCallback', 'odExtractStart', 'odExtractEnd']) {
    assert.match(source, new RegExp(`Var\\s+\\/GLOBAL\\s+${variable}\\b`), `missing ${variable}`);
  }

  const checkAppRunning = macroBody(source, 'customCheckAppRunning');
  assertOrdered(checkAppRunning, [
    '!include "extract-stage.nsh"',
    '!insertmacro IS_POWERSHELL_AVAILABLE',
    '!insertmacro _CHECK_APP_RUNNING',
  ], 'customCheckAppRunning');

  assert.match(source, /!macro\s+customPageAfterChangeDir\b/);
  assert.match(source, /!define\s+MUI_PAGE_CUSTOMFUNCTION_SHOW\s+odInstFilesShow\b/);
  assert.match(source, /GetDlgItem\s+\$1\s+\$0\s+1004\b/);
  assert.doesNotMatch(source, /ShowWindow|SW_HIDE/);
  assert.doesNotMatch(source, /SendMessage[^\n]*\b1004\b/);
  assert.match(source, /GetDlgItem\s+\$1\s+\$0\s+1006\b/);
  assert.match(source, /SendMessage\s+\$1\s+\$\{WM_SETTEXT\}\s+0\s+"STR:\$\(\$\{STAGE\}\)"/);
  assert.match(source, /\$\{IfNot\}\s+\$\{Silent\}/);

  const show = macroBody(source, 'customPageAfterChangeDir');
  assertOrdered(show, [
    'StrCpy $odProgressHwnd "0"',
    'StrCpy $odProgressLast "0"',
    'StrCpy $odProgressMarquee "0"',
    'GetDlgItem $1 $0 1004',
    'SetWindowLongW(p $1, i -12, i 2004)',
    'SendMessage $1 0x406 0 10000',
    'SendMessage $1 0x402 0 0',
    'StrCpy $odProgressHwnd $1',
    '!insertmacro odProgressUseMarquee',
  ], 'odInstFilesShow progress setup');
  assert.match(show, /\$\{isUpdated\}/);
  assert.match(show, /ReadRegStr\s+\$1\s+SHELL_CONTEXT\s+"\$\{INSTALL_REGISTRY_KEY\}"\s+InstallLocation/);
  assert.match(show, /\$\{FileExists\}\s+"\$INSTDIR\\\$\{APP_EXECUTABLE_FILENAME\}"/);
  assert.match(show, /!\insertmacro\s+odSetStage\s+odStageOverwrite\b/);
  assert.match(show, /!\insertmacro\s+odSetStage\s+odStagePreparing\b/);

  const useMarquee = macroBody(source, 'odProgressUseMarquee');
  assertOrdered(useMarquee, [
    'GetWindowLongW(p $odProgressHwnd, i -16)',
    'IntOp $1 $0 | 8',
    'SetWindowLongW(p $odProgressHwnd, i -16, i $1)',
    'SendMessage $odProgressHwnd 0x40A 1 50',
    'StrCpy $odProgressMarquee "1"',
  ], 'odProgressUseMarquee');

  const useDeterminate = macroBody(source, 'odProgressUseDeterminate');
  assertOrdered(useDeterminate, [
    'SendMessage $odProgressHwnd 0x40A 0 0',
    'GetWindowLongW(p $odProgressHwnd, i -16)',
    'IntOp $1 $0 & -9',
    'SetWindowLongW(p $odProgressHwnd, i -16, i $1)',
    'StrCpy $odProgressMarquee "0"',
    'SendMessage $odProgressHwnd 0x402 $odProgressLast 0',
    'InvalidateRect(p $odProgressHwnd, p 0, i 1)',
  ], 'odProgressUseDeterminate');

  const advance = macroBody(source, 'odProgressAdvance');
  assertOrdered(advance, [
    'Push $0',
    '${If} $odProgressHwnd <> 0',
    '${AndIf} $odProgressMarquee = 0',
    '${AndIf} $odProgressLast < ${VALUE}',
    'StrCpy $odProgressLast "${VALUE}"',
    'SendMessage $odProgressHwnd 0x402 $odProgressLast 0',
    'Pop $0',
  ], 'odProgressAdvance');

  const begin = macroBody(source, 'odProgressBeginExtraction');
  assertOrdered(begin, [
    '${If} $odProgressLast > ${START}',
    'StrCpy $odExtractStart $odProgressLast',
    'StrCpy $odExtractStart "${START}"',
    '${If} $odExtractStart > ${END}',
    'StrCpy $odExtractEnd $odExtractStart',
    'StrCpy $odExtractEnd "${END}"',
    '!insertmacro odProgressUseDeterminate',
    '!insertmacro odProgressAdvance $odExtractStart',
  ], 'odProgressBeginExtraction');

  const finish = macroBody(source, 'odProgressFinishExtraction');
  assert.match(finish, /!insertmacro\s+odProgressAdvance\s+\$\{END\}/);

  const retryStage = macroBody(source, 'odSetRetryStage');
  assertOrdered(retryStage, [
    'Push $0',
    'Push $1',
    'Push $2',
    'Push $3',
    'IntOp $2 $R1 + 1',
    'SendMessage $1 ${WM_SETTEXT} 0 "STR:$(odStageRetryPrefix)$2$(odStageRetrySuffix)"',
    'IntOp $3 $R1 * 100',
    'IntOp $3 $3 + 7500',
    '!insertmacro odProgressAdvance $3',
    'Pop $3',
    'Pop $2',
    'Pop $1',
    'Pop $0',
  ], 'odSetRetryStage');
  assert.doesNotMatch(retryStage, /\b(?:StrCpy|IntOp)\s+\$R1\b/);

  const strings = effectiveStageStrings(source);
  assert.deepEqual([...strings.keys()].sort(), [
    'odStageComplete',
    'odStageCopy',
    'odStageExtract',
    'odStageFinalize',
    'odStageOverwrite',
    'odStageOverwriteFiles',
    'odStagePreparing',
    'odStageRetryLimit',
    'odStageRetryPrefix',
    'odStageRetrySuffix',
  ]);
  for (const [name, translations] of strings) {
    assert.deepEqual([...translations.keys()].sort((a, b) => a - b), [...bundledLanguageIds].sort((a, b) => a - b), `${name} language coverage`);
    for (const [langId, text] of translations) {
      assert.ok(text.trim().length > 0, `${name} ${langId} is empty`);
      assert.doesNotMatch(text, /%|percent|百分比/i, `${name} ${langId} shows a percentage: ${text}`);
    }
    if (name === 'odStageRetrySuffix') {
      assert.match(translations.get(1033), /\/5/);
    } else {
      assert.match(translations.get(1033), /[A-Za-z]/, `${name} en-US text`);
    }
    assert.match(translations.get(2052), /[\u4e00-\u9fff]/, `${name} zh-CN text`);
    assert.notEqual(translations.get(2052), translations.get(1033), `${name} zh-CN must be translated`);
  }

  for (const name of ['odStagePreparing', 'odStageOverwrite', 'odStageExtract', 'odStageCopy', 'odStageFinalize', 'odStageComplete']) {
    for (const langId of [1033, 2052]) {
      assert.doesNotMatch(strings.get(name).get(langId), /retr|重试/i, `${name} ${langId} must not contain retry wording`);
    }
  }

  assert.match(strings.get('odStageRetryPrefix').get(1033) + '2' + strings.get('odStageRetrySuffix').get(1033), /attempt 2\/5/i);
  assert.match(strings.get('odStageRetryPrefix').get(2052) + '2' + strings.get('odStageRetrySuffix').get(2052), /第 2\/5 次/);
  assert.match(strings.get('odStageRetryPrefix').get(1033), /retry/i);
  assert.match(strings.get('odStageRetryPrefix').get(2052), /重试/);
  assert.match(strings.get('odStageRetryLimit').get(1033), /could not/i);
  assert.match(strings.get('odStageRetryLimit').get(2052), /无法/);
  assert.equal(strings.get('odStageComplete').get(1033), 'Installation complete');
  assert.equal(strings.get('odStageComplete').get(2052), '安装完成');
  assert.equal(strings.get('odStageComplete').get(1028), '安裝完成');

  for (const arch of ['x64', 'arm64', 'ia32']) {
    const filesHook = macroBody(source, `customFiles_${arch}`);
    assertOrdered(filesHook, [
      '!insertmacro odSetStage odStageFinalize',
      '!insertmacro odProgressAdvance 9500',
    ], `customFiles_${arch}`);
  }
  const customInstall = macroBody(source, 'customInstall');
  assertOrdered(customInstall, [
    '!insertmacro odProgressAdvance 10000',
    '!insertmacro odSetStage odStageComplete',
  ], 'customInstall');
  assert.equal((source.match(/odProgressAdvance\s+10000\b/g) ?? []).length, 1);

  const checkpoints = [1000, 7500, 8000, 8100, 9300, 9500, 10000];
  for (let index = 0; index < checkpoints.length - 1; index += 1) {
    assert.ok(checkpoints[index] < checkpoints[index + 1]);
  }
  for (let attempt = 1; attempt < 5; attempt += 1) {
    const value = 7500 + attempt * 100;
    assert.ok(value > checkpoints[1] && value < checkpoints[2]);
  }
});

test('extraction callback maps real bytes monotonically without touching retry state or showing percentages', () => {
  const source = readInclude();
  const callback = functionBody(source, 'odProgressExtractCallback');
  assert.match(callback, /Pop\s+\$R8\s*\n\s*Pop\s+\$R9/);
  assert.match(callback, /StrCmp\s+\$odProgressHwnd\s+""\s+odExtractCallbackReturn/);
  assert.match(callback, /StrCmp\s+\$odProgressHwnd\s+"0"\s+odExtractCallbackReturn/);
  assert.match(callback, /StrCmp\s+\$R9\s+""\s+odExtractCallbackReturn/);
  assert.match(callback, /StrCmp\s+\$R9\s+"0"\s+odExtractCallbackReturn/);

  assertOrdered(callback, [
    'Push $0',
    'Push $1',
    'Push $2',
    'IntOp $0 $R9 / 1000',
    'IntOp $0 $0 + 1',
    'IntOp $1 $R8 / $0',
    'IntCmp $1 1000 odExtractClampDone odExtractClampDone odExtractClamp',
    'StrCpy $1 1000',
    'IntOp $2 $odExtractEnd - $odExtractStart',
    'IntOp $2 $2 * $1',
    'IntOp $2 $2 / 1000',
    'IntOp $2 $2 + $odExtractStart',
    'IntCmp $2 $odProgressLast odExtractSkip odExtractSkip odExtractUpdate',
    'StrCpy $odProgressLast $2',
    'SendMessage $odProgressHwnd 0x402 $odProgressLast 0',
    'Pop $2',
    'Pop $1',
    'Pop $0',
    'odExtractCallbackReturn:',
  ], 'odProgressExtractCallback');
  assert.doesNotMatch(callback, /\$R1\b/);
  assert.doesNotMatch(callback, /odProgressMarquee|0x40A/);
  assert.doesNotMatch(callback, /%|percent|百分比/i);
});

test('real extraction and copy branch overrides update stages and progress for normal, retry, limit, and fallback paths', () => {
  const override = readInclude(extractStageIncludePath);
  assertNoCommentLines(override, extractStageIncludePath);
  assert.match(override, /^!ifndef BUILD_UNINSTALLER\b/m);
  assert.ok(override.trimEnd().endsWith('!endif'));
  assert.match(override, /!macroundef\s+extractUsing7za\b/);
  assert.match(override, /!macro\s+extractUsing7za\s+FILE\b/);

  const body = macroBody(override, 'extractUsing7za');
  assertOrdered(body, [
    'Push $OUTDIR',
    'CreateDirectory "$PLUGINSDIR\\7z-out"',
    'ClearErrors',
    'SetOutPath "$PLUGINSDIR\\7z-out"',
    '!insertmacro odSetStage odStageExtract',
    '!insertmacro odProgressBeginExtraction 1000 7500',
    'GetFunctionAddress $odExtractCallback odProgressExtractCallback',
    'Nsis7z::ExtractWithCallback "${FILE}" $odExtractCallback',
    '!insertmacro odProgressFinishExtraction 7500',
    'Pop $R0',
    'SetOutPath $R0',
    '!insertmacro odSetStage odStageCopy',
    'StrCpy $R1 0',
    'LoopExtract7za:',
    'IntOp $R1 $R1 + 1',
    'CopyFiles /SILENT "$PLUGINSDIR\\7z-out\\*" $OUTDIR',
    'IfErrors 0 DoneExtract7za',
    'DetailPrint `Can\'t modify "${PRODUCT_NAME}"\'s files.`',
    '${if} $R1 < 5',
    '!insertmacro odSetRetryStage',
    'Goto RetryExtract7za',
    '${else}',
    '!insertmacro odSetStage odStageRetryLimit',
    '!insertmacro odProgressAdvance 8000',
    'MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDRETRY IDCANCEL AbortExtract7za',
    '${endIf}',
    '!insertmacro odSetStage odStageOverwriteFiles',
    '!insertmacro odProgressBeginExtraction 8100 9300',
    'RMDir /r "$PLUGINSDIR\\7z-out"',
    'Nsis7z::ExtractWithCallback "${FILE}" $odExtractCallback',
    '!insertmacro odProgressFinishExtraction 9300',
    'Goto DoneExtract7za',
    'AbortExtract7za:',
    'Quit',
    'RetryExtract7za:',
    'Sleep 1000',
    'Goto LoopExtract7za',
    'DoneExtract7za:',
  ], 'extractUsing7za');

  assert.equal(body.match(/Nsis7z::ExtractWithCallback "\$\{FILE\}"/g)?.length, 2);
  assert.doesNotMatch(body, /Nsis7z::Extract\s+"\$\{FILE\}"/);
  const loop = body.slice(body.indexOf('LoopExtract7za:'));
  assert.doesNotMatch(loop, /odStageExtract\b/);
  assert.doesNotMatch(loop, /odStageCopy\b/);
  const retrySleep = body.slice(body.indexOf('RetryExtract7za:'), body.indexOf('DoneExtract7za:'));
  assert.doesNotMatch(retrySleep, /odSetStage|odStage|odProgress/);
});

test('NSIS include covers overwrite passes, final stage hooks, and preserved uninstall error handling', () => {
  const source = readInclude();

  const uninstallCheck = macroBody(source, 'customUnInstallCheck');
  assert.ok(uninstallCheck.indexOf('odCheckUninstallResult') !== -1);
  assert.ok(uninstallCheck.indexOf('odCheckUninstallResult') < uninstallCheck.indexOf('odStageExtract'));
  assert.match(uninstallCheck, /\$\{If\}\s+\$installMode\s+!=\s+"all"/);
  assert.match(uninstallCheck, /!\insertmacro\s+odSetStage\s+odStageExtract\b/);

  const currentUserCheck = macroBody(source, 'customUnInstallCheckCurrentUser');
  assert.ok(currentUserCheck.indexOf('odCheckUninstallResult') !== -1);
  assert.ok(currentUserCheck.indexOf('odCheckUninstallResult') < currentUserCheck.indexOf('odStageExtract'));
  assert.match(currentUserCheck, /!\insertmacro\s+odSetStage\s+odStageExtract\b/);

  const uninstallResult = macroBody(source, 'odCheckUninstallResult');
  assert.match(uninstallResult, /IfErrors 0 \+3/);
  assert.match(uninstallResult, /DetailPrint `Uninstall was not successful\. Not able to launch uninstaller!`/);
  assert.match(uninstallResult, /DetailPrint `Uninstall was not successful\. Uninstaller error code: \$R0\.`/);
  assert.match(uninstallResult, /MessageBox MB_OK\|MB_ICONEXCLAMATION "\$\(uninstallFailed\): \$R0"/);
  assert.match(uninstallResult, /SetErrorLevel 2/);
  assert.match(uninstallResult, /\bQuit\b/);
});
